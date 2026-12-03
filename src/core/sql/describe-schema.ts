import type { Store } from "../store/open-store.js";
import { getSchemaVersion } from "../store/migrate.js";
import { SQL_POLICY, type SqlPolicy } from "./query-sql.js";

export interface TableDescription {
  name: string;
  kind: "table" | "fts5" | "view";
  columns: Record<string, string>;
  indexes?: string[];
  rowCount: number | null;
  note?: string;
}

export interface SchemaRecipe {
  purpose: string;
  sql: string;
}

export interface SchemaDescription {
  schemaVersion: number;
  tables: TableDescription[];
  policy: SqlPolicy;
  recipes: SchemaRecipe[];
}

function safeCount(db: Store, table: string): number | null {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number } | undefined;
    return row?.n ?? 0;
  } catch {
    return null;
  }
}

/**
 * Curated, read-only schema inventory for `query_sql`. Exposes only the
 * allow-listed surfaces (sessions, source_files, messages, messages_fts, and
 * tool_calls_meta); deliberately hides raw tool_calls input/result, api_keys,
 * tombstones, and vector tables. Kept compact (<=3 KB JSON).
 */
export function describeSchema(db: Store): SchemaDescription {
  return {
    schemaVersion: getSchemaVersion(db),
    tables: [
      {
        name: "sessions",
        kind: "table",
        columns: {
          session_id: "TEXT PK",
          source: "TEXT",
          project: "TEXT NULL",
          branch: "TEXT NULL",
          first_timestamp: "TEXT NULL",
          last_timestamp: "TEXT NULL",
          message_count: "INTEGER",
        },
        rowCount: safeCount(db, "sessions"),
        note: "Session rollups; filter message_count > 0.",
      },
      {
        name: "source_files",
        kind: "table",
        columns: {
          source_file_id: "TEXT PK",
          source: "TEXT",
          session_id: "TEXT",
          kind: "TEXT",
          agent_file: "TEXT NULL",
          path: "TEXT",
          line_count: "INTEGER",
          mtime: "TEXT NULL",
          indexed_at: "TEXT",
        },
        rowCount: safeCount(db, "source_files"),
      },
      {
        name: "messages",
        kind: "table",
        columns: {
          message_id: "TEXT UNIQUE",
          source_file_id: "TEXT",
          session_id: "TEXT",
          uuid: "TEXT",
          parent_uuid: "TEXT NULL",
          seq: "INTEGER",
          role: "TEXT",
          timestamp: "TEXT NULL",
          project: "TEXT NULL",
          branch: "TEXT NULL",
          model: "TEXT NULL",
          agent: "TEXT NULL",
          skill: "TEXT NULL",
          text: "TEXT",
          text_truncated: "INTEGER",
          content_hash: "TEXT NULL",
        },
        indexes: [
          "(session_id, seq)",
          "(source_file_id, seq)",
          "(timestamp)",
          "(project)",
          "(agent)",
          "(skill)",
          "(content_hash)",
        ],
        rowCount: safeCount(db, "messages"),
        note: "Authored filter: content_hash IS NOT NULL AND role != 'system'. Use messages_fts instead of text LIKE.",
      },
      {
        name: "messages_fts",
        kind: "fts5",
        columns: { text: "FTS5 (unicode61 remove_diacritics 2 tokenchars '_-.')" },
        rowCount: null,
        note: "Join messages m ON m.rowid=messages_fts.rowid; snippet(messages_fts,0,'','','…',32), -bm25(messages_fts). VN d/đ: (\"dang\" OR \"đang\").",
      },
      {
        name: "tool_calls_meta",
        kind: "view",
        columns: {
          tool_call_id: "TEXT",
          source_file_id: "TEXT",
          session_id: "TEXT",
          message_id: "TEXT",
          tool_use_id: "TEXT NULL",
          tool_name: "TEXT NULL",
          timestamp: "TEXT NULL",
          input_bytes: "INTEGER NULL",
          result_bytes: "INTEGER NULL",
          is_error: "INTEGER NULL",
          truncated: "INTEGER",
        },
        rowCount: safeCount(db, "tool_calls"),
        note: "Metadata only; raw tool_calls input/result are blocked. Scope by session_id or message_id.",
      },
    ],
    policy: { ...SQL_POLICY },
    recipes: [
      {
        purpose: "FTS5 keyword search over authored messages with snippets",
        sql: "SELECT m.message_id, m.session_id, m.timestamp, m.project, snippet(messages_fts, 0, '', '', '…', 32) AS snippet FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid WHERE messages_fts MATCH '\"hindsight\"' AND m.content_hash IS NOT NULL AND m.role != 'system' ORDER BY -bm25(messages_fts) DESC LIMIT 15",
      },
      {
        purpose: "Recent sessions for a project",
        sql: "SELECT session_id, source, branch, last_timestamp, message_count FROM sessions WHERE message_count > 0 AND project LIKE '%/lore' ORDER BY last_timestamp DESC LIMIT 20",
      },
      {
        purpose: "Tool calls inside one session (metadata only)",
        sql: "SELECT tool_name, COUNT(*) AS calls, SUM(COALESCE(input_bytes, 0)) AS total_in_bytes FROM tool_calls_meta WHERE session_id = 'SESSION_ID' GROUP BY tool_name ORDER BY calls DESC LIMIT 20",
      },
    ],
  };
}
