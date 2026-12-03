import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { redactSecrets } from "../redact.js";

export interface SqlPolicy {
  timeoutMs: number;
  maxRows: number;
  maxBytes: number;
  maxCellChars: number;
  singleStatement: true;
  recursiveCteAllowed: false;
}

export const SQL_POLICY: SqlPolicy = {
  timeoutMs: 3_000,
  maxRows: 50,
  maxBytes: 16_384,
  maxCellChars: 500,
  singleStatement: true,
  recursiveCteAllowed: false,
};

const MAX_QUERY_CHARS = 8_192;
const MAX_CHILD_STDOUT_BYTES = 512 * 1024;
const REDACT_LOOKAHEAD_CHARS = 256;

export interface QuerySqlOptions {
  timeoutMs?: number;
  maxRows?: number;
  maxBytes?: number;
  maxCellChars?: number;
}

export type SqlCell = string | number | boolean | null;

export type QuerySqlResult =
  | {
      ok: true;
      columns: string[];
      rows: Record<string, SqlCell>[];
      rowCount: number;
      moreRows: boolean;
      truncated: boolean;
      cellsClipped: boolean;
      policy: SqlPolicy;
    }
  | {
      ok: false;
      error: string;
      detail: string;
      policy: SqlPolicy;
    };

/**
 * Scan SQL respecting SQLite quoting (`'...'`, `"..."`, `` `...` ``, `[...]`)
 * and comments (`-- ...`, `/* ... *\/`). Returns whether more than one
 * statement is present, plus the first non-comment statement text.
 */
export function inspectSingleStatement(sql: string): {
  empty: boolean;
  multiStatement: boolean;
  normalized: string;
} {
  const len = sql.length;
  let i = 0;
  let sawToken = false;
  let semicolonPos = -1;

  while (i < len) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      i++;
      continue;
    }
    // Line comment: -- ... \n
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i++;
      continue;
    }
    // Block comment: /* ... */
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i = Math.min(len, i + 2);
      continue;
    }

    // Any real token after an earlier semicolon means multiple statements.
    if (semicolonPos !== -1) {
      return { empty: false, multiStatement: true, normalized: sql.trim() };
    }

    if (ch === ";") {
      semicolonPos = i;
      i++;
      continue;
    }

    // Quoted literals / identifiers
    if (ch === "'" || ch === '"' || ch === "`") {
      sawToken = true;
      const quote = ch;
      i++;
      while (i < len) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "[") {
      sawToken = true;
      i++;
      while (i < len && sql[i] !== "]") i++;
      if (i < len) i++;
      continue;
    }

    sawToken = true;
    i++;
  }

  if (!sawToken) {
    return { empty: true, multiStatement: false, normalized: "" };
  }
  const normalized = (semicolonPos === -1 ? sql : sql.slice(0, semicolonPos)).trim();
  return { empty: false, multiStatement: false, normalized };
}

/**
 * Self-contained Node ESM worker executed in a SIGKILL-able child process.
 * Kept as a plain JS source string so it runs identically under vitest (TS)
 * and compiled dist/ (JS) without tsx or path-resolution drift.
 */
const WORKER_SOURCE = `
import { DatabaseSync, constants } from "node:sqlite";

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function fail(error, detail) {
  emit({ ok: false, error, detail });
  process.exit(0);
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const req = JSON.parse(Buffer.concat(chunks).toString("utf8"));

const rawCellCap = req.maxCellChars + ${REDACT_LOOKAHEAD_CHARS};
let db;
try {
  // Open normally (no mode=ro): live WAL DBs fail with SQLITE_CANTOPEN in mode=ro.
  // Isolation is enforced via query_only=ON, trusted_schema=OFF, enableDefensive, and setAuthorizer.
  db = new DatabaseSync(req.dbPath);
  db.exec("PRAGMA busy_timeout = 2000;");

  const hasToolCalls = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tool_calls'")
    .get();
  if (hasToolCalls) {
    db.exec(\`
      CREATE TEMP VIEW tool_calls_meta AS
        SELECT tc.tool_call_id,
               tc.source_file_id,
               tc.session_id,
               tc.message_id,
               tc.tool_use_id,
               tc.tool_name,
               m.timestamp AS timestamp,
               LENGTH(tc.input) AS input_bytes,
               LENGTH(tc.result) AS result_bytes,
               tc.is_error,
               tc.truncated
          FROM main.tool_calls tc
          LEFT JOIN main.messages m ON m.message_id = tc.message_id;
    \`);
  }

  db.exec("PRAGMA query_only = ON;");
  db.exec("PRAGMA trusted_schema = OFF;");
  if (typeof db.enableDefensive === "function") {
    db.enableDefensive(true);
  }
  const qo = db.prepare("PRAGMA query_only").get();
  if (!qo || qo.query_only !== 1) {
    fail("sandbox_init_failed", "Failed to enforce PRAGMA query_only = ON.");
  }
  if (typeof db.setAuthorizer !== "function") {
    fail(
      "authorizer_unavailable",
      "DatabaseSync.setAuthorizer is unavailable; refusing to execute query.",
    );
  }

  const ALLOWED_MAIN_TABLES = new Set([
    "sessions",
    "source_files",
    "messages",
    "messages_fts",
    "messages_fts_data",
    "messages_fts_idx",
    "messages_fts_content",
    "messages_fts_docsize",
    "messages_fts_config",
  ]);
  const DENIED_FUNCTIONS = new Set([
    "load_extension",
    "zeroblob",
    "randomblob",
    "edit",
    "readfile",
    "writefile",
    "fts3_tokenizer",
  ]);

  db.setAuthorizer((action, arg1, arg2, dbName, triggerOrView) => {
    if (action === constants.SQLITE_SELECT) return constants.SQLITE_OK;
    if (action === constants.SQLITE_FUNCTION) {
      const fn = typeof arg2 === "string" ? arg2.toLowerCase() : "";
      return DENIED_FUNCTIONS.has(fn) ? constants.SQLITE_DENY : constants.SQLITE_OK;
    }
    if (action === constants.SQLITE_PRAGMA) {
      const pragma = typeof arg1 === "string" ? arg1.toLowerCase() : "";
      return pragma === "data_version" && arg2 === null
        ? constants.SQLITE_OK
        : constants.SQLITE_DENY;
    }
    if (action === constants.SQLITE_READ) {
      const table = typeof arg1 === "string" ? arg1.toLowerCase() : "";
      const schema = typeof dbName === "string" ? dbName.toLowerCase() : "";
      const view = typeof triggerOrView === "string" ? triggerOrView.toLowerCase() : "";
      if (schema === "main" && ALLOWED_MAIN_TABLES.has(table)) return constants.SQLITE_OK;
      if (schema === "temp" && table === "tool_calls_meta") return constants.SQLITE_OK;
      if (schema === "main" && table === "tool_calls" && view === "tool_calls_meta") {
        return constants.SQLITE_OK;
      }
      return constants.SQLITE_DENY;
    }
    return constants.SQLITE_DENY;
  });

  const stmt = db.prepare(req.sql);
  const rows = [];
  let columns = [];
  let moreRows = false;
  let preClipped = false;

  for (const rawRow of stmt.iterate()) {
    if (rows.length >= req.maxRows) {
      moreRows = true;
      break;
    }
    if (columns.length === 0) {
      columns = Object.keys(rawRow);
    }
    const clean = {};
    for (const col of columns) {
      const val = rawRow[col];
      if (val === null || val === undefined) {
        clean[col] = null;
      } else if (typeof val === "string") {
        if (val.length > rawCellCap) {
          clean[col] = val.slice(0, rawCellCap);
          preClipped = true;
        } else {
          clean[col] = val;
        }
      } else if (typeof val === "number" || typeof val === "boolean") {
        clean[col] = val;
      } else if (typeof val === "bigint") {
        clean[col] = Number.isSafeInteger(Number(val)) ? Number(val) : String(val);
      } else if (val instanceof Uint8Array) {
        clean[col] = \`[BLOB \${val.byteLength} bytes]\`;
      } else {
        clean[col] = String(val);
      }
    }
    rows.push(clean);
  }

  if (columns.length === 0 && typeof stmt.columns === "function") {
    columns = stmt.columns().map((c) => c.name);
  }

  emit({ ok: true, columns, rows, moreRows, preClipped });
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  fail("sql_error", msg);
} finally {
  try {
    db?.close();
  } catch {
    // ignore close errors during shutdown
  }
}
`;

interface WorkerSuccess {
  ok: true;
  columns: string[];
  rows: Record<string, SqlCell>[];
  moreRows: boolean;
  preClipped: boolean;
}

interface WorkerError {
  ok: false;
  error: string;
  detail: string;
}

type WorkerResponse = WorkerSuccess | WorkerError;

/**
 * Execute one read-only SQLite SELECT in an isolated child process with a
 * SIGKILL timeout, node:sqlite setAuthorizer allow-list, row/byte caps, cell
 * clipping, and secret redaction.
 */
export async function querySql(
  dbPath: string,
  sql: string,
  opts: QuerySqlOptions = {},
): Promise<QuerySqlResult> {
  const policy: SqlPolicy = {
    timeoutMs: Math.min(
      Math.max(100, opts.timeoutMs ?? SQL_POLICY.timeoutMs),
      SQL_POLICY.timeoutMs,
    ),
    maxRows: Math.min(Math.max(1, opts.maxRows ?? SQL_POLICY.maxRows), SQL_POLICY.maxRows),
    maxBytes: Math.min(Math.max(512, opts.maxBytes ?? SQL_POLICY.maxBytes), SQL_POLICY.maxBytes),
    maxCellChars: Math.min(
      Math.max(32, opts.maxCellChars ?? SQL_POLICY.maxCellChars),
      SQL_POLICY.maxCellChars,
    ),
    singleStatement: true,
    recursiveCteAllowed: false,
  };

  if (!dbPath || dbPath === ":memory:") {
    return {
      ok: false,
      error: "file_store_required",
      detail: "query_sql requires a file-backed SQLite store.",
      policy,
    };
  }
  if (!existsSync(dbPath)) {
    return {
      ok: false,
      error: "missing_store",
      detail: `Lore store not found at ${dbPath}.`,
      policy,
    };
  }
  if (sql.length > MAX_QUERY_CHARS) {
    return {
      ok: false,
      error: "query_too_long",
      detail: `SQL query exceeds ${MAX_QUERY_CHARS} characters.`,
      policy,
    };
  }

  const inspected = inspectSingleStatement(sql);
  if (inspected.empty) {
    return { ok: false, error: "empty_query", detail: "SQL query is empty.", policy };
  }
  if (inspected.multiStatement) {
    return {
      ok: false,
      error: "multi_statement",
      detail: "Only a single read-only SQL statement is allowed.",
      policy,
    };
  }

  const workerResult = await runWorker(dbPath, inspected.normalized, policy);
  if (!workerResult.ok) {
    return { ok: false, error: workerResult.error, detail: workerResult.detail, policy };
  }

  let cellsClipped = workerResult.preClipped;
  const redactedRows: Record<string, SqlCell>[] = workerResult.rows.map((row) => {
    const out: Record<string, SqlCell> = {};
    for (const [key, val] of Object.entries(row)) {
      if (typeof val === "string") {
        const clean = redactSecrets(val).text;
        if (clean.length > policy.maxCellChars) {
          out[key] = clean.slice(0, policy.maxCellChars) + "…";
          cellsClipped = true;
        } else {
          out[key] = clean;
        }
      } else {
        out[key] = val;
      }
    }
    return out;
  });

  // Pack rows while guaranteeing the serialized JSON payload stays <= policy.maxBytes.
  const keptRows: Record<string, SqlCell>[] = [];
  let truncated = false;
  let moreRows = workerResult.moreRows;

  for (const row of redactedRows) {
    const candidate: QuerySqlResult = {
      ok: true,
      columns: workerResult.columns,
      rows: [...keptRows, row],
      rowCount: keptRows.length + 1,
      moreRows: true,
      truncated: true,
      cellsClipped,
      policy,
    };
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") > policy.maxBytes) {
      truncated = true;
      moreRows = true;
      break;
    }
    keptRows.push(row);
  }

  return {
    ok: true,
    columns: workerResult.columns,
    rows: keptRows,
    rowCount: keptRows.length,
    moreRows,
    truncated,
    cellsClipped,
    policy,
  };
}

function runWorker(dbPath: string, sql: string, policy: SqlPolicy): Promise<WorkerResponse> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--no-warnings", "--input-type=module", "-e", WORKER_SOURCE],
      {
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let overflowed = false;
    let timedOut = false;
    let settled = false;

    const finish = (res: WorkerResponse): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, policy.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_CHILD_STDOUT_BYTES) {
        overflowed = true;
        child.kill("SIGKILL");
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrChunks.length < 8) stderrChunks.push(chunk);
    });

    child.on("error", (err) => {
      finish({ ok: false, error: "worker_spawn_failed", detail: String(err) });
    });

    child.on("close", (_code, signal) => {
      if (timedOut) {
        finish({
          ok: false,
          error: "timeout",
          detail: `Query exceeded ${policy.timeoutMs}ms limit and was killed (SIGKILL).`,
        });
        return;
      }
      if (overflowed) {
        finish({
          ok: false,
          error: "output_limit",
          detail: "Query worker output exceeded IPC byte limit.",
        });
        return;
      }
      const raw = Buffer.concat(stdoutChunks).toString("utf8").trim();
      if (!raw) {
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        finish({
          ok: false,
          error: "worker_failed",
          detail: stderr || `Query worker exited without output (signal=${signal ?? "none"}).`,
        });
        return;
      }
      try {
        finish(JSON.parse(raw) as WorkerResponse);
      } catch (err) {
        finish({ ok: false, error: "worker_parse_failed", detail: String(err) });
      }
    });

    child.stdin.end(
      JSON.stringify({
        dbPath,
        sql,
        maxRows: policy.maxRows,
        maxCellChars: policy.maxCellChars,
      }),
    );
  });
}
