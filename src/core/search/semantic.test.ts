import { describe, it, expect } from "vitest";
import { openStore, type Store } from "../store/open-store.js";
import { deleteSessionRows, upsertMessage } from "../store/upsert.js";
import type { MessageRecord } from "../records.js";
import { embedPending, planSearch, runSearch, type Embedder } from "./semantic.js";

/** Synonyms share a dimension, so meaning-equal texts get equal vectors with no word overlap. */
const CONCEPTS: Record<string, number> = {
  car: 0,
  automobile: 0,
  vehicle: 0,
  weather: 1,
  rain: 1,
  frame: 2,
  khung: 2,
};

const fakeEmbedder: Embedder = {
  model: "fake-model",
  async embed(texts) {
    return texts.map((text) => {
      const vector = new Float32Array(4).fill(0.01);
      for (const word of text.toLowerCase().split(/\W+/u)) {
        const dim = CONCEPTS[word];
        if (dim !== undefined) vector[dim] = (vector[dim] ?? 0) + 1;
      }
      const norm = Math.hypot(...vector);
      return vector.map((x) => x / norm);
    });
  },
};

function msg(messageId: string, text: string, over: Partial<MessageRecord> = {}): MessageRecord {
  return {
    messageId,
    sourceFileId: "sf-1",
    sessionId: "sess-1",
    uuid: messageId,
    parentUuid: null,
    seq: 0,
    role: "user",
    timestamp: "2026-05-10T00:00:00.000Z",
    project: "/repo",
    branch: null,
    model: null,
    agent: null,
    skill: null,
    text,
    textTruncated: false,
    ...over,
  };
}

const vectorIds = (db: Store) =>
  (
    db.prepare("SELECT message_id FROM message_vectors ORDER BY message_id").all() as {
      message_id: string;
    }[]
  ).map((row) => row.message_id);

async function seeded(): Promise<Store> {
  const db = openStore(":memory:");
  upsertMessage(db, msg("m-auto", "we fixed the automobile ignition last week"));
  upsertMessage(db, msg("m-car", "the car rental keyword appears literally here"));
  upsertMessage(db, msg("m-rain", "heavy rain delayed the outdoor shoot today"));
  upsertMessage(
    db,
    msg("m-tool", "car tool output that should never be embedded", { role: "system" }),
  );
  upsertMessage(db, msg("m-short", "ok thanks"));
  upsertMessage(
    db,
    msg("m-skill", "<skill>automobile vehicle reference body for the agent</skill>"),
  );
  upsertMessage(
    db,
    msg(
      "m-review",
      "The following is the Codex agent history whose request you are assessing: automobile vehicle",
    ),
  );
  await embedPending(db, fakeEmbedder);
  return db;
}

describe("semantic search", () => {
  it("embeds only authored user/assistant content, incrementally", async () => {
    const db = await seeded();
    expect(vectorIds(db)).toEqual(["m-auto", "m-car", "m-rain"]);
    expect(await embedPending(db, fakeEmbedder)).toBe(0);
  });

  it("finds same-meaning messages keyword search misses, and fuses both in hybrid", async () => {
    const db = await seeded();
    const vectorsAvailable = () => true;

    const semantic = runSearch(
      db,
      "car",
      { role: "user" },
      await planSearch("car", "semantic", vectorsAvailable, async () => fakeEmbedder, "fake-model"),
    );
    expect(semantic.mode).toBe("semantic");
    expect(
      semantic.hits
        .slice(0, 2)
        .map((h) => h.messageId)
        .sort(),
    ).toEqual(["m-auto", "m-car"]);

    const hybrid = runSearch(
      db,
      "car",
      { role: "user" },
      await planSearch("car", undefined, vectorsAvailable, async () => fakeEmbedder, "fake-model"),
    );
    expect(hybrid.mode).toBe("hybrid");
    // Found by both rankings → first; meaning-only match still surfaces; unrelated ranks last.
    expect(hybrid.hits.map((h) => h.messageId)).toEqual(["m-car", "m-auto", "m-rain"]);
  });

  it("keeps harness boilerplate out of hybrid results while keyword mode still finds it", async () => {
    const db = await seeded();
    const plan = await planSearch(
      "automobile",
      "hybrid",
      () => true,
      async () => fakeEmbedder,
      "fake-model",
    );
    const hybridIds = runSearch(db, "automobile", {}, plan).hits.map((h) => h.messageId);
    const keywordIds = runSearch(db, "automobile", {}, { mode: "keyword" }).hits.map(
      (h) => h.messageId,
    );
    expect(keywordIds).toContain("m-skill");
    expect(hybridIds).not.toContain("m-skill");
    expect(hybridIds[0]).toBe("m-auto");
  });

  it("falls back to keyword when the store has no vectors or the model fails to load", async () => {
    const db = await seeded();
    const noVectors = await planSearch(
      "car",
      "hybrid",
      () => false,
      async () => fakeEmbedder,
    );
    expect(noVectors).toEqual({ mode: "keyword" });
    const broken = await planSearch(
      "car",
      undefined,
      () => true,
      async () => {
        throw new Error("model download failed");
      },
    );
    expect(runSearch(db, "car", { role: "user" }, broken).hits.map((h) => h.messageId)).toEqual([
      "m-car",
    ]);
  });

  it("drops vectors when their message is forgotten or its text changes, not on identical re-index", async () => {
    const db = await seeded();
    upsertMessage(db, msg("m-car", "the car rental keyword appears literally here"));
    expect(vectorIds(db)).toContain("m-car");

    upsertMessage(db, msg("m-car", "rewritten text about a vehicle"));
    expect(vectorIds(db)).not.toContain("m-car");

    deleteSessionRows(db, "sess-1");
    expect(vectorIds(db)).toEqual([]);
  });
});
