import { dirname, join } from "node:path";
import * as sqliteVec from "sqlite-vec";
import type { Store } from "../store/open-store.js";
import { clampLimit, MAX_RESULTS } from "../limits.js";
import { canonicalContent } from "../store/content-hash.js";
import {
  AUTHORED_SQL,
  filterClauses,
  searchMemory,
  toHit,
  type HitRow,
  type SearchHit,
  type SearchOptions,
} from "./search-memory.js";

/** Multilingual (Vietnamese + English) sentence embeddings, 384 dims, ~120 MB quantized. */
export const DEFAULT_EMBED_MODEL = process.env.LORE_EMBED_MODEL || "Xenova/multilingual-e5-small";

export type SearchMode = "keyword" | "semantic" | "hybrid";
export const SEARCH_MODES: readonly SearchMode[] = ["keyword", "semantic", "hybrid"];

export interface Embedder {
  readonly model: string;
  embed(texts: string[], kind: "query" | "passage"): Promise<Float32Array[]>;
}

/**
 * Load the local ONNX embedder (downloads once into `<store dir>/models`).
 * Imported lazily so keyword-only commands never pay the model-load cost.
 */
export async function loadEmbedder(dbPath: string, model = DEFAULT_EMBED_MODEL): Promise<Embedder> {
  const { pipeline, env } = await import("@huggingface/transformers");
  env.cacheDir = join(dirname(dbPath), "models");
  const extract = await pipeline("feature-extraction", model, { dtype: "q8" });
  return {
    model,
    async embed(texts, kind) {
      // shortcut: the `query:`/`passage:` prefix is the e5 convention; drop it if LORE_EMBED_MODEL is not an e5 model.
      const out = await extract(
        texts.map((text) => `${kind}: ${text}`),
        { pooling: "mean", normalize: true },
      );
      const data = out.data as Float32Array;
      const dims = out.dims[1] ?? data.length;
      return texts.map((_, i) => data.slice(i * dims, (i + 1) * dims));
    },
  };
}

const toBlob = (vector: Float32Array): Buffer =>
  Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);

/** True when the store has at least one vector for `model` (and the table exists). */
export function hasVectors(db: Store, model: string): boolean {
  const table = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'message_vectors'")
    .get();
  if (!table) return false;
  return !!db.prepare("SELECT 1 FROM message_vectors WHERE model = ? LIMIT 1").get(model);
}

export interface EmbedPendingOptions {
  /** Stop after this many messages (default: all pending). */
  limit?: number;
  batchSize?: number;
  /** Characters of each message sent to the model; the gist sits up front and attention cost grows with length. */
  maxChars?: number;
  onProgress?: (embedded: number) => void;
}

/** Authored user/assistant content; everything else stays reachable through keyword search. */
const EMBEDDABLE = `m.role IN ('user', 'assistant') AND ${AUTHORED_SQL}`;

/**
 * Embed every embeddable message that lacks a vector for the embedder's model,
 * newest first, so a partial run already covers recent work. The embedded text
 * is the message with injected blocks stripped. Vectors for messages that no
 * longer qualify are pruned so the criteria stay authoritative.
 */
export async function embedPending(
  db: Store,
  embedder: Embedder,
  opts: EmbedPendingOptions = {},
): Promise<number> {
  const batchSize = opts.batchSize ?? 32;
  const maxChars = opts.maxChars ?? 1200;
  const limit = opts.limit ?? Number.POSITIVE_INFINITY;
  db.prepare(
    `DELETE FROM message_vectors WHERE message_id IN (
       SELECT v.message_id FROM message_vectors v JOIN messages m ON m.message_id = v.message_id
        WHERE NOT (${EMBEDDABLE}))`,
  ).run();
  const select = db.prepare(
    `SELECT m.rowid AS rid, m.message_id, m.text
       FROM messages m
       LEFT JOIN message_vectors v ON v.message_id = m.message_id AND v.model = ?
      WHERE v.message_id IS NULL AND m.rowid < ? AND ${EMBEDDABLE}
      ORDER BY m.rowid DESC
      LIMIT ?`,
  );
  const insert = db.prepare(
    "INSERT OR REPLACE INTO message_vectors (message_id, model, embedding) VALUES (?, ?, ?)",
  );
  const write = db.transaction((rows: { message_id: string }[], vectors: Float32Array[]) => {
    rows.forEach((row, i) => insert.run(row.message_id, embedder.model, toBlob(vectors[i]!)));
  });

  let embedded = 0;
  let cursor = Number.MAX_SAFE_INTEGER;
  while (embedded < limit) {
    // Pull a window of 8 batches and embed it shortest-first: batches pad to their longest text.
    const rows = (
      select.all(embedder.model, cursor, Math.min(batchSize * 8, limit - embedded)) as {
        rid: number;
        message_id: string;
        text: string;
      }[]
    ).map((row) => ({ ...row, text: canonicalContent(row.text).slice(0, maxChars) }));
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1]!.rid;
    rows.sort((a, b) => a.text.length - b.text.length);
    for (let i = 0; i < rows.length; i += batchSize) {
      const batch = rows.slice(i, i + batchSize);
      write(
        batch,
        await embedder.embed(
          batch.map((row) => row.text),
          "passage",
        ),
      );
      embedded += batch.length;
      opts.onProgress?.(embedded);
    }
  }
  return embedded;
}

/** Nearest messages to `vector` by cosine similarity, honoring every search filter. */
export function semanticSearch(
  db: Store,
  vector: Float32Array,
  model: string,
  opts: SearchOptions,
  limit: number,
): SearchHit[] {
  sqliteVec.load(db);
  const filters = filterClauses(opts);
  const where = ["v.model = ?", ...filters.where];
  const rows = db
    .prepare(
      `SELECT m.message_id, m.session_id, m.source_file_id, m.role, m.timestamp,
              sf.source AS source, m.project, m.branch, m.model, m.agent, m.text, m.text_truncated,
              1 - vec_distance_cosine(v.embedding, ?) AS score
         FROM message_vectors v
         JOIN messages m ON m.message_id = v.message_id
         LEFT JOIN source_files sf ON sf.source_file_id = m.source_file_id
        WHERE ${where.join(" AND ")}
        ORDER BY score DESC
        LIMIT ?`,
    )
    .all(toBlob(vector), model, ...filters.params, limit) as HitRow[];
  return rows.map(toHit);
}

const RRF_K = 60;

/**
 * Reciprocal-rank fusion of keyword and semantic rankings: exact-term hits and
 * same-meaning hits both surface, and a message found by both ranks highest.
 * `score` is the fused RRF score (higher is better).
 */
export function fuseRankings(rankings: SearchHit[][], limit: number): SearchHit[] {
  const fused = new Map<string, { hit: SearchHit; score: number }>();
  for (const ranking of rankings) {
    ranking.forEach((hit, rank) => {
      const entry = fused.get(hit.messageId) ?? { hit, score: 0 };
      entry.score += 1 / (RRF_K + rank + 1);
      fused.set(hit.messageId, entry);
    });
  }
  return [...fused.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ hit, score }) => ({ ...hit, score }));
}

export interface SearchResult {
  /** The mode actually used; falls back to keyword when the store has no vectors. */
  mode: SearchMode;
  hits: SearchHit[];
}

/** A resolved search: the mode to run plus the query vector when it needs one. */
export interface SearchPlan {
  mode: SearchMode;
  vector?: Float32Array;
  model?: string;
}

const DEFAULT_LIMIT = 20;

/**
 * Resolve the mode and embed the query (the only async step, kept outside any
 * store handle so callers can open/close the store around the sync `runSearch`).
 * With no mode, hybrid is used whenever the store holds vectors for the model,
 * otherwise keyword. Semantic/hybrid requests fall back to keyword when vectors
 * or the model are unavailable, so search never fails just because embeddings
 * are missing; the fallback is reported in the result's `mode`.
 */
export async function planSearch(
  query: string,
  mode: SearchMode | undefined,
  vectorsAvailable: (model: string) => boolean,
  getEmbedder: () => Promise<Embedder>,
  model = DEFAULT_EMBED_MODEL,
): Promise<SearchPlan> {
  if (mode === "keyword" || !vectorsAvailable(model)) return { mode: "keyword" };
  let embedder: Embedder;
  try {
    embedder = await getEmbedder();
  } catch {
    return { mode: "keyword" };
  }
  const [vector] = await embedder.embed([query], "query");
  return { mode: mode ?? "hybrid", vector, model: embedder.model };
}

export function runSearch(
  db: Store,
  query: string,
  opts: SearchOptions,
  plan: SearchPlan,
): SearchResult {
  if (plan.mode === "keyword" || !plan.vector || !plan.model) {
    return { mode: "keyword", hits: searchMemory(db, query, opts) };
  }
  const limit = clampLimit(opts.limit, DEFAULT_LIMIT, MAX_RESULTS);
  if (plan.mode === "semantic") {
    return { mode: "semantic", hits: semanticSearch(db, plan.vector, plan.model, opts, limit) };
  }
  const pool = Math.min(Math.max(limit * 3, 50), MAX_RESULTS);
  // Hybrid is recall-oriented: skill bodies and reminders match every query on keywords alone.
  const keyword = searchMemory(db, query, {
    ...opts,
    limit: pool,
    authoredOnly: opts.authoredOnly ?? true,
  });
  const semantic = semanticSearch(db, plan.vector, plan.model, opts, pool);
  return { mode: "hybrid", hits: fuseRankings([keyword, semantic], limit) };
}
