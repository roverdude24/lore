import { computeMessageId, type MessageRecord, type ToolCallRecord } from "../../core/records.js";
import type { FileMetadata, ParseContext, ParseOutcome } from "../contract.js";

const DEFAULT_MAX_TEXT_CHARS = 100_000;

interface AntigravityToolCall {
  name?: string;
  args?: Record<string, unknown>;
  id?: string;
}

interface AntigravityStep {
  step_index?: number;
  type?: string;
  created_at?: string;
  content?: string;
  thinking?: string;
  error?: unknown;
  tool_calls?: AntigravityToolCall[];
}

function cap(value: string, max: number): { text: string; truncated: boolean } {
  if (value.length <= max) return { text: value, truncated: false };
  return { text: value.slice(0, max), truncated: true };
}

function parseStep(rawLine: string): AntigravityStep | null {
  try {
    const value: unknown = JSON.parse(rawLine);
    return value && typeof value === "object" ? (value as AntigravityStep) : null;
  } catch {
    return null;
  }
}

/** Antigravity wraps the typed prompt in `<USER_REQUEST>` beside injected metadata blocks. */
function userText(content: string): string {
  const match = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(content);
  return match?.[1] ?? content;
}

/** Tool args arrive JSON-encoded per value (`"\"/path\""`); decode when possible. */
function decodeArg(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Agent-internal locations (brain artifacts, config, scratch) say nothing about the project. */
const INTERNAL_PATH = /[\\/](\.gemini|\.t3[\\/]userdata|\.antigravity|AppData[\\/]Local[\\/]Temp)([\\/]|$)|^\/(tmp|private\/tmp|var\/folders)\//i;

/** Deepest folder that contains every path, compared per segment; null when they share no root. */
export function commonFolder(paths: string[]): string | null {
  if (paths.length === 0) return null;
  const win = /^[A-Za-z]:[\\/]/.test(paths[0]!);
  const split = (p: string) => p.split(win ? /[\\/]/ : /\//).filter((seg, i) => seg !== "" || i === 0);
  // A file path's last segment is the file, unless every path is the same folder.
  let common = split(paths[0]!).slice(0, -1);
  for (const p of paths.slice(1)) {
    const segs = split(p).slice(0, -1);
    let i = 0;
    while (i < common.length && i < segs.length && (win ? common[i]!.toLowerCase() === segs[i]!.toLowerCase() : common[i] === segs[i])) i++;
    common = common.slice(0, i);
  }
  const joined = common.join(win ? "\\" : "/");
  // A drive or top-level folder ("C:\DEV", "/opt"), or a home folder ("/Users/me", "C:\Users\me") is too broad.
  const segs = common.filter(Boolean);
  const underHome = /^(users|home)$/i.test(segs[win ? 1 : 0] ?? "");
  if (segs.length < (win ? 3 : 2) + (underHome ? 1 : 0)) return null;
  return win ? joined : joined.startsWith("/") ? joined : `/${joined}`;
}

/**
 * Antigravity transcripts carry no session cwd. The working directory the agent
 * actually ran commands in (`Cwd` on its first tool call) is the closest observed
 * value. Newer transcripts drop `Cwd`; then the deepest folder shared by every
 * file the agent read or edited (outside its own internal folders) stands in.
 * Sessions with neither keep a null project.
 */
export function getAntigravityFileMetadata(rawLines: string[]): FileMetadata {
  const files: string[] = [];
  for (const line of rawLines) {
    const step = parseStep(line);
    for (const call of step?.tool_calls ?? []) {
      const cwd = decodeArg(call?.args?.Cwd);
      if (typeof cwd === "string" && cwd.length > 0) {
        return { project: cwd, branch: null, model: null, agent: null };
      }
      for (const key of ["Path", "AbsolutePath", "TargetFile"]) {
        const value = decodeArg(call?.args?.[key]);
        if (typeof value === "string" && /^(\/|[A-Za-z]:[\\/])/.test(value) && !INTERNAL_PATH.test(value)) files.push(value);
      }
    }
  }
  const project = commonFolder(files);
  return project ? { project, branch: null, model: null, agent: null } : {};
}

/**
 * Parse one Antigravity step. USER_INPUT → user; PLANNER_RESPONSE → assistant
 * (visible reply, else its thinking, plus structured tool calls); every other
 * step with content or an error (command output, file views, MCP results) →
 * system, prefixed with its step type so it stays searchable by kind.
 */
export function parseAntigravityLine(rawLine: string, ctx: ParseContext): ParseOutcome {
  const maxChars = ctx.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS;
  const step = parseStep(rawLine);
  if (!step) return { kind: "skipped", reason: "json-parse-error" };

  const uuid = typeof step.step_index === "number" ? String(step.step_index) : "";
  const messageId = computeMessageId(ctx.sourceFileId, uuid, ctx.seq);
  const base = {
    messageId,
    sourceFileId: ctx.sourceFileId,
    sessionId: ctx.sessionId,
    uuid,
    parentUuid: null,
    seq: ctx.seq,
    timestamp: typeof step.created_at === "string" ? step.created_at : null,
    project: ctx.fileMetadata?.project ?? null,
    branch: null,
    model: null,
    agent: null,
    skill: null,
  };
  const content = typeof step.content === "string" ? step.content : "";
  const error =
    step.error == null
      ? ""
      : typeof step.error === "string"
        ? step.error
        : JSON.stringify(step.error);

  if (step.type === "USER_INPUT") {
    const capped = cap(userText(content), maxChars);
    if (!capped.text.trim()) return { kind: "skipped", reason: "empty-user-input" };
    const message: MessageRecord = {
      ...base,
      role: "user",
      text: capped.text,
      textTruncated: capped.truncated,
    };
    return { kind: "parsed", parsed: { message, toolCalls: [] } };
  }

  if (step.type === "PLANNER_RESPONSE") {
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    const names = calls.map((call) => call?.name ?? "").filter(Boolean);
    const body =
      content || (typeof step.thinking === "string" ? step.thinking : "") || names.join(" ");
    if (!body.trim()) return { kind: "skipped", reason: "empty-planner-response" };
    const capped = cap(body, maxChars);
    const message: MessageRecord = {
      ...base,
      role: "assistant",
      text: capped.text,
      textTruncated: capped.truncated,
    };
    const toolCalls: ToolCallRecord[] = calls.map((call, index) => {
      const args = Object.fromEntries(
        Object.entries(call?.args ?? {}).map(([key, value]) => [key, decodeArg(value)]),
      );
      const input = cap(JSON.stringify(args), maxChars);
      const toolUseId = typeof call?.id === "string" ? call.id : "";
      return {
        toolCallId: `${messageId}:${toolUseId || index}`,
        sourceFileId: ctx.sourceFileId,
        sessionId: ctx.sessionId,
        messageId,
        toolUseId,
        toolName: call?.name ?? "",
        input: input.text,
        result: null,
        isError: null,
        truncated: input.truncated,
      };
    });
    return { kind: "parsed", parsed: { message, toolCalls } };
  }

  const body = [content, error && `error: ${error}`].filter(Boolean).join("\n");
  if (!body) return { kind: "skipped", reason: `empty-step:${String(step.type)}` };
  const capped = cap(`[${String(step.type)}] ${body}`, maxChars);
  const message: MessageRecord = {
    ...base,
    role: "system",
    text: capped.text,
    textTruncated: capped.truncated,
  };
  return { kind: "parsed", parsed: { message, toolCalls: [] } };
}
