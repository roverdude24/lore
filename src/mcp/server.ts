import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Store } from "../core/store/open-store.js";
import { getSchemaVersion, SCHEMA_VERSION, StoreSchemaTooNewError } from "../core/store/migrate.js";
import {
  hasVectors,
  planSearch,
  runSearch,
  SEARCH_MODES,
  type Embedder,
} from "../core/search/semantic.js";
import { findRelevant } from "../core/search/find-relevant.js";
import { getMessage } from "../core/retrieval/get-message.js";
import { getContext } from "../core/retrieval/get-context.js";
import { getSession } from "../core/retrieval/get-session.js";
import { listSessions } from "../core/retrieval/list-sessions.js";
import { timeline } from "../core/retrieval/timeline.js";
import { elide, SEARCH_SNIPPET_CHARS } from "../core/budget.js";
import { redactSecrets } from "../core/redact.js";
import { pushRecords } from "../core/ingest/push.js";
import { readLoreStatus, type LoreStatusEnvelope, type LoreStatusOptions } from "../core/status.js";
import { describeSchema } from "../core/sql/describe-schema.js";
import { querySql } from "../core/sql/query-sql.js";
import {
  messageRecordSchema,
  sourceFileRecordSchema,
  toolCallRecordSchema,
} from "../core/records.js";

const SERVER_NAME = "lore";
const SERVER_VERSION = "0.1.0";
const MAX_RESULTS_IN_RESPONSE = 20;

export interface McpStoreAccess {
  /** File path for isolated child-process SQL queries (`query_sql`). */
  dbPath?: string;
  withReadStore<T>(read: (db: Store) => T): T;
  withWriteStore<T>(write: (db: Store) => T): T;
  readStatus?: (options: LoreStatusOptions) => LoreStatusEnvelope;
  /** Lazily loads the embedder for semantic/hybrid search; absent means keyword only. */
  getEmbedder?: () => Promise<Embedder>;
}

function jsonContent(payload: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function compactJsonContent(payload: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function storeFilePath(db: Store): string | undefined {
  const name = (db as Store & { name?: unknown }).name;
  return typeof name === "string" && name.length > 0 && name !== ":memory:" ? name : undefined;
}

function accessFromStore(db: Store): McpStoreAccess {
  return {
    dbPath: storeFilePath(db),
    withReadStore: (read) => read(db),
    withWriteStore: (write) => {
      const current = getSchemaVersion(db);
      if (current > SCHEMA_VERSION) {
        throw new StoreSchemaTooNewError(current, SCHEMA_VERSION);
      }
      return write(db);
    },
  };
}

function writeError(err: unknown): { error: string; detail?: string } {
  if (err instanceof StoreSchemaTooNewError) {
    return { error: "newer_store", detail: "Update Lore before running this write command." };
  }
  return { error: "invalid_batch", detail: String(err) };
}

/**
 * Build the lore MCP server over an open store. Kept transport-agnostic so it
 * can be wired to stdio in production and to an in-memory transport in tests.
 */
export function createLoreServer(
  access: Store | McpStoreAccess,
  getEmbedder?: () => Promise<Embedder>,
): McpServer {
  const stores = "withReadStore" in access ? access : accessFromStore(access);
  const embedder = getEmbedder ?? stores.getEmbedder;
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    "status",
    {
      description:
        "Read-only Lore store health/status for agents before retrieval. Reports schema readiness, counts, sources, and scoped filters.",
      inputSchema: {
        source: z.string().optional().describe("Filter to a harness namespace."),
        project: z.string().optional().describe("Filter to a project path (cwd)."),
        since: z.string().optional().describe("Inclusive ISO-8601 lower bound on timestamp."),
        until: z.string().optional().describe("Inclusive ISO-8601 upper bound on timestamp."),
      },
    },
    async ({ source, project, since, until }) => {
      const options = { source, project, since, until };
      return jsonContent(
        stores.readStatus?.(options) ?? stores.withReadStore((db) => readLoreStatus(db, options)),
      );
    },
  );

  server.registerTool(
    "search_memory",
    {
      description:
        "Search across all indexed agent session transcripts. Default mode is hybrid: keyword (bm25) " +
        "plus meaning (multilingual embeddings) fused, so paraphrases and Vietnamese/English " +
        "cross-language matches surface; falls back to keyword when no vectors exist. " +
        "Skips system and harness-boilerplate rows by default (authoredOnly=true). " +
        "Returns FTS5 snippet windows with full provenance (message_id, session_id, timestamp, project, branch, model); " +
        "fetch the full message with get_message(full=true).",
      inputSchema: {
        query: z.string().describe("Keyword or phrase to search for."),
        project: z.string().optional().describe("Filter to a project path (cwd)."),
        branch: z.string().optional().describe("Filter to a git branch."),
        session: z
          .string()
          .optional()
          .describe("Filter to a single logical session id (one conversation)."),
        source: z
          .string()
          .optional()
          .describe("Filter to a harness namespace (e.g. claude-code, codex)."),
        agent: z.string().optional().describe("Filter to a subagent id."),
        skill: z.string().optional().describe("Filter to messages that invoked a named skill."),
        tool: z.string().optional().describe("Filter to messages that called a named tool."),
        role: z.string().optional().describe("Filter by role (user, assistant, system)."),
        model: z.string().optional().describe("Filter by model id."),
        since: z.string().optional().describe("Inclusive ISO-8601 lower bound on timestamp."),
        until: z.string().optional().describe("Inclusive ISO-8601 upper bound on timestamp."),
        limit: z.number().int().positive().optional().describe("Max results (default 20)."),
        authoredOnly: z
          .boolean()
          .optional()
          .describe(
            "Skip system and harness-boilerplate rows (default true). Pass false to include them.",
          ),
        mode: z
          .enum(SEARCH_MODES as [string, ...string[]])
          .optional()
          .describe(
            "keyword (exact terms), semantic (meaning only), or hybrid (both, default when vectors exist).",
          ),
      },
    },
    async ({
      query,
      project,
      branch,
      session,
      source,
      agent,
      skill,
      tool,
      role,
      model,
      since,
      until,
      limit,
      authoredOnly,
      mode,
    }) => {
      const opts = {
        project,
        branch,
        session,
        source,
        agent,
        skill,
        tool,
        role,
        model,
        since,
        until,
        limit: limit ?? MAX_RESULTS_IN_RESPONSE,
        authoredOnly: authoredOnly ?? true,
      };
      const requested = mode as (typeof SEARCH_MODES)[number] | undefined;
      const plan = await planSearch(
        query,
        embedder ? requested : "keyword",
        (model) => stores.withReadStore((db) => hasVectors(db, model)),
        () => embedder!(),
      );
      const result = stores.withReadStore((db) => runSearch(db, query, opts, plan));
      const hits = result.hits.map((hit) => ({
        ...hit,
        text: elide(redactSecrets(hit.text).text, hit.messageId, SEARCH_SNIPPET_CHARS),
      }));
      return jsonContent({ count: hits.length, mode: result.mode, hits });
    },
  );

  server.registerTool(
    "get_message",
    {
      description:
        "Fetch a single message by message_id. Use full=true to retrieve the complete stored text " +
        "for content that was elided in a search_memory result.",
      inputSchema: {
        message_id: z.string().describe("The message_id from a search result."),
        full: z.boolean().optional().describe("Return the complete stored text (default false)."),
      },
    },
    async ({ message_id, full }) => {
      const detail = stores.withReadStore((db) =>
        getMessage(db, message_id, { full: full ?? false }),
      );
      if (!detail) return jsonContent({ error: "not_found", message_id });
      return jsonContent(detail);
    },
  );

  server.registerTool(
    "get_context",
    {
      description:
        "Return the neighbor messages around an anchor message_id, in order, with the anchor " +
        "flagged. The window never crosses the anchor's file or session boundary. Text is elided.",
      inputSchema: {
        message_id: z.string().describe("The anchor message_id to center the window on."),
        before: z.number().int().nonnegative().optional().describe("Neighbors before (default 5)."),
        after: z.number().int().nonnegative().optional().describe("Neighbors after (default 5)."),
      },
    },
    async ({ message_id, before, after }) => {
      const ctx = stores.withReadStore((db) => getContext(db, message_id, { before, after }));
      if (!ctx) return jsonContent({ error: "not_found", message_id });
      return jsonContent(ctx);
    },
  );

  server.registerTool(
    "get_session",
    {
      description:
        "Return one logical session as a single chronological timeline, folding the primary thread " +
        "and all subagent files together. Paginated by an opaque cursor — a session can run to " +
        "thousands of messages, so this pages, it never dumps. Page through with the cursor. Text is elided.",
      inputSchema: {
        session_id: z.string().describe("The session_id to fetch."),
        cursor: z.string().optional().describe("Opaque cursor from a prior page."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Max messages per page (default 30, hard-capped at 40). Page with the cursor."),
      },
    },
    async ({ session_id, cursor, limit }) =>
      jsonContent(stores.withReadStore((db) => getSession(db, session_id, { cursor, limit }))),
  );

  server.registerTool(
    "list_sessions",
    {
      description:
        "List sessions as rollups (message count, first/last activity, project), most-recent first. " +
        "Filterable by project, source namespace, and a time window on last activity.",
      inputSchema: {
        project: z.string().optional().describe("Filter to a project path (cwd)."),
        source: z.string().optional().describe("Filter to a harness namespace."),
        since: z.string().optional().describe("Inclusive ISO-8601 lower bound on last activity."),
        until: z.string().optional().describe("Inclusive ISO-8601 upper bound on last activity."),
        limit: z.number().int().positive().optional().describe("Max sessions (default 50)."),
      },
    },
    async ({ project, source, since, until, limit }) => {
      const sessions = stores.withReadStore((db) =>
        listSessions(db, { project, source, since, until, limit }),
      );
      return jsonContent({ count: sessions.length, sessions });
    },
  );

  server.registerTool(
    "timeline",
    {
      description:
        "Bucketed message activity over time (by day or hour), in chronological order. Filterable " +
        "by project, source namespace, and a time window.",
      inputSchema: {
        project: z.string().optional().describe("Filter to a project path (cwd)."),
        source: z.string().optional().describe("Filter to a harness namespace."),
        since: z.string().optional().describe("Inclusive ISO-8601 lower bound on timestamp."),
        until: z.string().optional().describe("Inclusive ISO-8601 upper bound on timestamp."),
        bucket: z.enum(["day", "hour"]).optional().describe("Bucket granularity (default day)."),
      },
    },
    async ({ project, source, since, until, bucket }) => {
      const buckets = stores.withReadStore((db) =>
        timeline(db, { project, source, since, until, bucket }),
      );
      return jsonContent({ buckets });
    },
  );

  server.registerTool(
    "find_relevant",
    {
      description:
        "Like search_memory, but ranked by relevance blended with recency (a fresh memory outranks " +
        "an equally-relevant stale one). Use when 'what's most useful now' matters more than pure " +
        "keyword strength. Supports the same dimension filters. Text is elided.",
      inputSchema: {
        query: z.string().describe("Keyword or phrase to search for."),
        project: z.string().optional().describe("Filter to a project path (cwd)."),
        branch: z.string().optional().describe("Filter to a git branch."),
        session: z
          .string()
          .optional()
          .describe("Filter to a single logical session id (one conversation)."),
        source: z.string().optional().describe("Filter to a harness namespace."),
        agent: z.string().optional().describe("Filter to a subagent id."),
        skill: z.string().optional().describe("Filter to messages that invoked a named skill."),
        tool: z.string().optional().describe("Filter to messages that called a named tool."),
        role: z.string().optional().describe("Filter by role (user, assistant, system)."),
        model: z.string().optional().describe("Filter by model id."),
        since: z.string().optional().describe("Inclusive ISO-8601 lower bound on timestamp."),
        until: z.string().optional().describe("Inclusive ISO-8601 upper bound on timestamp."),
        limit: z.number().int().positive().optional().describe("Max results (default 20)."),
        authoredOnly: z
          .boolean()
          .optional()
          .describe(
            "Skip system and harness-boilerplate rows (default true). Pass false to include them.",
          ),
      },
    },
    async ({
      query,
      project,
      branch,
      session,
      source,
      agent,
      skill,
      tool,
      role,
      model,
      since,
      until,
      limit,
      authoredOnly,
    }) => {
      const hits = stores
        .withReadStore((db) =>
          findRelevant(db, query, {
            project,
            branch,
            session,
            source,
            agent,
            skill,
            tool,
            role,
            model,
            since,
            until,
            limit: limit ?? MAX_RESULTS_IN_RESPONSE,
            authoredOnly: authoredOnly ?? true,
          }),
        )
        .map((hit) => ({
          ...hit,
          text: elide(redactSecrets(hit.text).text, hit.messageId, SEARCH_SNIPPET_CHARS),
        }));
      return jsonContent({ count: hits.length, hits });
    },
  );

  server.registerTool(
    "describe_schema",
    {
      description:
        "Discover the curated read-only SQLite tables, columns, indexes, row counts, and SQL recipes " +
        "available to query_sql. Call describe_schema before constructing a query_sql query so table " +
        "names, column names, indexed filters, and FTS5 syntax match the store. Exposes sessions, " +
        "source_files, messages, messages_fts, and tool_calls_meta (metadata only); raw tool_calls " +
        "input/result, api_keys, and vector tables are hidden.",
      inputSchema: {},
    },
    async () => compactJsonContent(stores.withReadStore((db) => describeSchema(db))),
  );

  server.registerTool(
    "query_sql",
    {
      description:
        "Execute one read-only SQLite SELECT over the Lore transcript store. Call describe_schema " +
        "first to discover allowed tables, columns, indexes, and SQL recipes before writing predicates. " +
        "Runs in an isolated child process with query_only=ON, trusted_schema=OFF, an allow-list " +
        "authorizer (sessions, source_files, messages, messages_fts, and tool_calls_meta only; raw " +
        "tool_calls, api_keys, and vector tables are blocked), single-statement enforcement, no " +
        "recursive CTEs, and a 3 s SIGKILL timeout. Results are capped at 50 rows and 16 KB with " +
        "cells clipped and secrets redacted, reporting explicit moreRows, truncated, and cellsClipped flags.",
      inputSchema: {
        sql: z
          .string()
          .min(1)
          .describe(
            "Single read-only SQLite SELECT (or non-recursive WITH ... SELECT) statement. Call describe_schema first.",
          ),
      },
    },
    async ({ sql }) => {
      const targetPath = stores.dbPath ?? stores.withReadStore((db) => storeFilePath(db)) ?? "";
      const result = await querySql(targetPath, sql);
      return compactJsonContent(result);
    },
  );

  server.registerTool(
    "push",
    {
      description:
        "Ingest a batch of already-normalized records directly into the store — the universal " +
        "live-write path for any harness that produces records itself instead of being read off " +
        "disk. Provide one source_file plus its messages (and optional tool_calls). Idempotent: " +
        "re-pushing the same ids updates in place. Records are validated; a malformed batch is " +
        "rejected whole.",
      inputSchema: {
        sourceFile: sourceFileRecordSchema.describe(
          "The physical transcript file this batch belongs to.",
        ),
        messages: z.array(messageRecordSchema).describe("Normalized messages in the batch."),
        toolCalls: z
          .array(toolCallRecordSchema)
          .optional()
          .describe("Normalized tool calls referenced by the messages."),
      },
    },
    async ({ sourceFile, messages, toolCalls }) => {
      try {
        const result = stores.withWriteStore((db) =>
          pushRecords(db, { sourceFile, messages, toolCalls: toolCalls ?? [] }),
        );
        return jsonContent(result);
      } catch (err) {
        return jsonContent(writeError(err));
      }
    },
  );

  return server;
}
