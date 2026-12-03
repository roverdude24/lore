import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../store/open-store.js";
import { upsertMessage, upsertSession, upsertSourceFile, upsertToolCall } from "../store/upsert.js";
import { describeSchema } from "./describe-schema.js";
import { inspectSingleStatement, querySql, SQL_POLICY } from "./query-sql.js";

let dir: string;
let dbPath: string;

function seedFixtureStore(path: string): void {
  const db = openStore(path);
  try {
    // Add hidden tables that must never be readable through query_sql or listed by describe_schema.
    db.exec(`
      CREATE TABLE IF NOT EXISTS api_keys (id TEXT PRIMARY KEY, secret TEXT NOT NULL);
      INSERT INTO api_keys (id, secret) VALUES ('k1', 'top-secret-api-key-value');
      CREATE TABLE IF NOT EXISTS vec_extra (id TEXT PRIMARY KEY, data BLOB);
      INSERT INTO vec_extra (id, data) VALUES ('v1', X'01020304');
    `);
    db.prepare(
      "INSERT INTO message_vectors (message_id, model, embedding) VALUES ('m1', 'test-model', ?)",
    ).run(Buffer.from(new Float32Array([0.1, 0.2, 0.3, 0.4]).buffer));

    upsertSourceFile(db, {
      sourceFileId: "sf-1",
      source: "claude-code",
      sessionId: "sess-1",
      kind: "primary",
      agentFile: null,
      path: "/transcripts/sess-1.jsonl",
      byteOffset: 0,
      lineCount: 2,
      prefixSha256: null,
      mtime: null,
      indexedAt: "2026-05-10T00:00:00.000Z",
    });

    upsertMessage(db, {
      messageId: "m1",
      sourceFileId: "sf-1",
      sessionId: "sess-1",
      uuid: "u1",
      parentUuid: null,
      seq: 0,
      role: "user",
      timestamp: "2026-05-10T00:00:00.000Z",
      project: "/repo",
      branch: "main",
      model: "claude-opus-4-8",
      agent: null,
      skill: null,
      text: "Kiểm tra cấu hình hệ thống và đăng nhập trước khi phát hành phiên bản mới.",
      textTruncated: false,
    });

    // Simulate a legacy pre-redaction row containing secrets directly in messages.
    upsertMessage(db, {
      messageId: "m-secret",
      sourceFileId: "sf-1",
      sessionId: "sess-1",
      uuid: "u2",
      parentUuid: "u1",
      seq: 1,
      role: "assistant",
      timestamp: "2026-05-10T00:01:00.000Z",
      project: "/repo",
      branch: "main",
      model: "claude-opus-4-8",
      agent: null,
      skill: null,
      text: "Legacy token sk-ant-api03-abcdefgh1234567890ABCDEFGH and github_pat_11ABCDEFG0123456789_xyzABCDEF0123456789",
      textTruncated: false,
    });

    upsertToolCall(db, {
      toolCallId: "tc-1",
      sourceFileId: "sf-1",
      sessionId: "sess-1",
      messageId: "m1",
      toolUseId: "tu-1",
      toolName: "Bash",
      input: "export SECRET_TOKEN=raw_tool_input_secret_987654321",
      result: "raw_tool_result_secret_payload_123456789",
      isError: false,
      truncated: false,
    });

    upsertSession(db, {
      sessionId: "sess-1",
      source: "claude-code",
      project: "/repo",
      branch: "main",
      firstTimestamp: "2026-05-10T00:00:00.000Z",
      lastTimestamp: "2026-05-10T00:01:00.000Z",
      messageCount: 2,
    });
  } finally {
    db.close();
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lore-sql-"));
  dbPath = join(dir, "lore.db");
  seedFixtureStore(dbPath);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("describeSchema", () => {
  it("returns curated tables, counts, policy, and 3 recipes under 3 KB without hidden tables", () => {
    const db = openStore(dbPath);
    try {
      const schema = describeSchema(db);
      const serialized = JSON.stringify(schema);
      expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(3_072);
      expect(schema.tables.map((t) => t.name)).toEqual([
        "sessions",
        "source_files",
        "messages",
        "messages_fts",
        "tool_calls_meta",
      ]);
      expect(schema.recipes).toHaveLength(3);
      expect(serialized).not.toContain("api_keys");
      expect(serialized).not.toContain("message_vectors");
      expect(serialized).not.toContain("tombstones");
      const meta = schema.tables.find((t) => t.name === "tool_calls_meta");
      expect(meta?.columns).toHaveProperty("input_bytes");
      expect(meta?.columns).toHaveProperty("result_bytes");
      expect(meta?.columns).not.toHaveProperty("input");
      expect(meta?.columns).not.toHaveProperty("result");
    } finally {
      db.close();
    }
  });
});

describe("inspectSingleStatement", () => {
  it("allows trailing semicolons and semicolons inside strings/comments", () => {
    expect(inspectSingleStatement("SELECT 'a; b' AS x; -- ok")).toMatchObject({
      empty: false,
      multiStatement: false,
    });
  });

  it("detects multi-statement queries", () => {
    expect(inspectSingleStatement("SELECT 1; SELECT 2").multiStatement).toBe(true);
    expect(inspectSingleStatement("SELECT 1; DROP TABLE messages").multiStatement).toBe(true);
  });
});

describe("querySql — valid reads", () => {
  it("queries sessions, source_files, messages, and non-recursive CTEs", async () => {
    const res = await querySql(
      dbPath,
      "WITH active AS (SELECT session_id, source, message_count FROM sessions WHERE message_count > 0) SELECT * FROM active",
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.rowCount).toBe(1);
    expect(res.rows[0]).toMatchObject({
      session_id: "sess-1",
      source: "claude-code",
      message_count: 2,
    });
  });

  it("supports FTS5 MATCH with snippet(), bm25(), shadow tables, and PRAGMA data_version", async () => {
    const vn1 = await querySql(
      dbPath,
      `SELECT m.message_id, snippet(messages_fts, 0, '', '', '…', 16) AS s, -bm25(messages_fts) AS score
         FROM messages_fts
         JOIN messages m ON m.rowid = messages_fts.rowid
        WHERE messages_fts MATCH '"he" "thong"'`,
    );
    expect(vn1.ok).toBe(true);
    if (vn1.ok) {
      expect(vn1.rows.map((r) => r.message_id)).toEqual(["m1"]);
      expect(String(vn1.rows[0]?.s)).toContain("hệ thống");
    }

    const vn2 = await querySql(
      dbPath,
      `SELECT m.message_id
         FROM messages_fts
         JOIN messages m ON m.rowid = messages_fts.rowid
        WHERE messages_fts MATCH '("dang" OR "đang") AND "nhap"'`,
    );
    expect(vn2.ok).toBe(true);
    if (vn2.ok) {
      expect(vn2.rows.map((r) => r.message_id)).toEqual(["m1"]);
    }
  });

  it("exposes tool_calls_meta (name, session, timestamp, sizes) without input/result payloads", async () => {
    const res = await querySql(dbPath, "SELECT * FROM tool_calls_meta");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.rowCount).toBe(1);
    const row = res.rows[0]!;
    expect(row.tool_name).toBe("Bash");
    expect(row.session_id).toBe("sess-1");
    expect(row.timestamp).toBe("2026-05-10T00:00:00.000Z");
    expect(typeof row.input_bytes).toBe("number");
    expect(typeof row.result_bytes).toBe("number");
    expect(row).not.toHaveProperty("input");
    expect(row).not.toHaveProperty("result");
    expect(JSON.stringify(res)).not.toContain("raw_tool_input_secret");
    expect(JSON.stringify(res)).not.toContain("raw_tool_result_secret");
  });

  it("redacts legacy secrets in returned cells", async () => {
    const res = await querySql(dbPath, "SELECT text FROM messages WHERE message_id = 'm-secret'");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const text = String(res.rows[0]?.text);
    expect(text).not.toContain("sk-ant-api03");
    expect(text).not.toContain("github_pat_");
    expect(text).toContain("[REDACTED]");
  });

  it("enforces <=50 row cap, <=16 KB byte cap, and cell clipping", async () => {
    const db = openStore(dbPath);
    try {
      for (let i = 0; i < 80; i++) {
        upsertMessage(db, {
          messageId: `bulk-${i}`,
          sourceFileId: "sf-1",
          sessionId: "sess-1",
          uuid: `ub-${i}`,
          parentUuid: null,
          seq: i + 10,
          role: "user",
          timestamp: "2026-05-10T00:02:00.000Z",
          project: "/repo",
          branch: "main",
          model: null,
          agent: null,
          skill: null,
          text: `bulk row ${i} ` + "x".repeat(900),
          textTruncated: false,
        });
      }
    } finally {
      db.close();
    }

    const manyIds = await querySql(dbPath, "SELECT message_id FROM messages");
    expect(manyIds.ok).toBe(true);
    if (manyIds.ok) {
      expect(manyIds.rowCount).toBe(SQL_POLICY.maxRows);
      expect(manyIds.moreRows).toBe(true);
    }

    const heavy = await querySql(dbPath, "SELECT message_id, text FROM messages");
    expect(heavy.ok).toBe(true);
    if (heavy.ok) {
      expect(heavy.cellsClipped).toBe(true);
      expect(heavy.truncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(heavy), "utf8")).toBeLessThanOrEqual(
        SQL_POLICY.maxBytes,
      );
      for (const row of heavy.rows) {
        expect(String(row.text).length).toBeLessThanOrEqual(SQL_POLICY.maxCellChars + 1);
      }
    }
  });
});

describe("querySql — security suite", () => {
  it("blocks all write/DDL statements (INSERT, UPDATE, DELETE, DROP, CREATE)", async () => {
    const attacks = [
      "INSERT INTO sessions (session_id, source, message_count) VALUES ('evil', 'codex', 1)",
      "UPDATE messages SET text = 'pwned' WHERE message_id = 'm1'",
      "DELETE FROM messages",
      "DROP TABLE messages",
      "CREATE TABLE evil (x INT)",
      "CREATE TEMP TABLE evil (x INT)",
      "CREATE TEMP VIEW evil_view AS SELECT * FROM tool_calls",
    ];
    for (const sql of attacks) {
      const res = await querySql(dbPath, sql);
      expect(res.ok, `expected blocked: ${sql}`).toBe(false);
    }
  });

  it("blocks ATTACH and PRAGMA writes/inspection", async () => {
    const attacks = [
      "ATTACH DATABASE ':memory:' AS extra",
      `ATTACH DATABASE '${join(dir, "other.db")}' AS other`,
      "PRAGMA query_only = OFF",
      "PRAGMA user_version = 999",
      "PRAGMA journal_mode = DELETE",
      "PRAGMA table_info(api_keys)",
      "PRAGMA database_list",
    ];
    for (const sql of attacks) {
      const res = await querySql(dbPath, sql);
      expect(res.ok, `expected blocked: ${sql}`).toBe(false);
    }
  });

  it("blocks api_keys, vector tables, sqlite_master, and raw tool_calls", async () => {
    const attacks = [
      "SELECT * FROM api_keys",
      "SELECT secret FROM api_keys",
      "SELECT * FROM message_vectors",
      "SELECT * FROM vec_extra",
      "SELECT * FROM sqlite_master",
      "SELECT * FROM tool_calls",
      "SELECT input FROM tool_calls",
      "SELECT result FROM tool_calls",
      "SELECT SUBSTR(input, 1, 10) FROM tool_calls",
      "SELECT HEX(result) FROM tool_calls",
    ];
    for (const sql of attacks) {
      const res = await querySql(dbPath, sql);
      expect(res.ok, `expected blocked: ${sql}`).toBe(false);
    }
  });

  it("blocks multi-statement SQL", async () => {
    const res1 = await querySql(dbPath, "SELECT 1; SELECT 2");
    expect(res1.ok).toBe(false);
    if (!res1.ok) expect(res1.error).toBe("multi_statement");

    const res2 = await querySql(dbPath, "SELECT 1; DROP TABLE messages");
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.error).toBe("multi_statement");
  });

  it("blocks recursive CTE under 3.5 s via SQLITE_RECURSIVE authorizer denial", async () => {
    const start = Date.now();
    const res = await querySql(
      dbPath,
      "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT COUNT(*) FROM cnt",
    );
    const elapsed = Date.now() - start;
    expect(res.ok).toBe(false);
    expect(elapsed).toBeLessThan(3_500);
  });

  it("SIGKILLs a runaway non-recursive query under 3.5 s", async () => {
    // 10^9 cartesian product over pure SELECT UNION values (no RECURSIVE needed) pins CPU until SIGKILL.
    const ten =
      "(SELECT 0 n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 " +
      "UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)";
    const bomb = `SELECT COUNT(*) FROM ${ten} a, ${ten} b, ${ten} c, ${ten} d, ${ten} e, ${ten} f, ${ten} g, ${ten} h, ${ten} i`;

    const start = Date.now();
    const res = await querySql(dbPath, bomb);
    const elapsed = Date.now() - start;
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("timeout");
    expect(elapsed).toBeLessThan(3_500);
  }, 10_000);

  it("fails closed if setAuthorizer is unavailable on DatabaseSync", async () => {
    const preloadPath = join(dir, "strip-authorizer.mjs");
    writeFileSync(
      preloadPath,
      'import { DatabaseSync } from "node:sqlite"; delete DatabaseSync.prototype.setAuthorizer;\n',
    );
    const prevNodeOptions = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `--import ${preloadPath}`;
    try {
      const res = await querySql(dbPath, "SELECT session_id FROM sessions");
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toBe("authorizer_unavailable");
    } finally {
      if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = prevNodeOptions;
    }
  });
});
