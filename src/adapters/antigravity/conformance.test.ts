import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAdapterConformance } from "../conformance.js";
import { antigravityAdapter } from "./adapter.js";
import { commonFolder, getAntigravityFileMetadata, parseAntigravityLine } from "./parse-line.js";

const steps = [
  {
    step_index: 0,
    type: "USER_INPUT",
    created_at: "2026-06-15T04:27:43Z",
    content:
      "<USER_REQUEST>\nfind the routing haystack\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>",
  },
  { step_index: 1, type: "CONVERSATION_HISTORY", created_at: "2026-06-15T04:27:43Z" },
  {
    step_index: 2,
    type: "PLANNER_RESPONSE",
    created_at: "2026-06-15T04:27:44Z",
    thinking: "Checking the repo first",
    tool_calls: [{ name: "run_command", args: { CommandLine: '"ls"', Cwd: '"/repo"' } }],
  },
  { step_index: 3, type: "RUN_COMMAND", created_at: "2026-06-15T04:27:45Z", content: "README.md" },
];
const [userLine, historyLine, plannerLine, outputLine] = steps.map((step) =>
  JSON.stringify(step),
) as [string, string, string, string];
const lines = [userLine, historyLine, plannerLine, outputLine];

const ctx = { sourceFileId: "f", sessionId: "s", seq: 0, source: "antigravity" };

describe("antigravity adapter", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lore-agy-conf-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("passes the universal adapter contract end to end", async () => {
    const logs = join(dir, "conv-1", ".system_generated", "logs");
    await mkdir(logs, { recursive: true });
    await writeFile(join(logs, "transcript.jsonl"), lines.join("\n") + "\n{broken\n");
    await mkdir(join(dir, "conv-without-transcript"));

    const discovered = await antigravityAdapter.discover(dir);
    expect(discovered).toEqual([
      {
        path: join(logs, "transcript.jsonl"),
        kind: "primary",
        agentFile: null,
        sessionId: "conv-1",
      },
    ]);
    const report = await checkAdapterConformance(antigravityAdapter, {
      sampleRoot: dir,
      searchQuery: "haystack",
      expectedText: "haystack",
    });
    expect(report.passed).toBe(true);
  });

  it("maps steps to roles, strips injected user metadata, and decodes tool args", () => {
    const meta = getAntigravityFileMetadata(lines);
    expect(meta.project).toBe("/repo");

    const user = parseAntigravityLine(userLine, { ...ctx, fileMetadata: meta });
    expect(user.kind === "parsed" && user.parsed.message).toMatchObject({
      role: "user",
      text: "find the routing haystack",
      project: "/repo",
      timestamp: "2026-06-15T04:27:43Z",
    });

    expect(parseAntigravityLine(historyLine, ctx)).toMatchObject({ kind: "skipped" });

    const planner = parseAntigravityLine(plannerLine, ctx);
    expect(planner.kind === "parsed" && planner.parsed.message.text).toBe(
      "Checking the repo first",
    );
    expect(planner.kind === "parsed" && planner.parsed.toolCalls[0]).toMatchObject({
      toolName: "run_command",
      input: JSON.stringify({ CommandLine: "ls", Cwd: "/repo" }),
    });

    const output = parseAntigravityLine(outputLine, ctx);
    expect(output.kind === "parsed" && output.parsed.message).toMatchObject({
      role: "system",
      text: "[RUN_COMMAND] README.md",
    });
  });
});

describe("antigravity project without Cwd", () => {
  const step = (name: string, args: Record<string, string>) =>
    JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name, args }] });

  it("uses the deepest folder shared by the files it touched, ignoring internal folders", () => {
    const lines = [
      step("read_file", { Path: '"/Users/me/.gemini/antigravity/brain/abc/task.md"' }),
      step("read_file", { Path: '"/Users/me/code/app/src/index.ts"' }),
      step("edit_file", { Path: '"/Users/me/code/app/src/lib/util.ts"' }),
      step("read_file", { Path: '"/Users/me/code/app/package.json"' }),
    ];
    expect(getAntigravityFileMetadata(lines).project).toBe("/Users/me/code/app");
  });

  it("handles Windows paths case-insensitively and refuses roots that are too broad", () => {
    expect(commonFolder(["G:\\DEV\\pulse\\src\\a.ts", "g:\\dev\\pulse\\README.md"])).toBe("G:\\DEV\\pulse");
    expect(commonFolder(["/Users/me/a.txt", "/opt/b.txt"])).toBeNull();
    expect(commonFolder(["C:\\Users\\lamvi\\a.txt", "C:\\Users\\lamvi\\b\\c.txt"])).toBeNull();
  });

  it("still prefers Cwd and stays empty with no usable paths", () => {
    expect(getAntigravityFileMetadata([step("run_command", { CommandLine: '"ls"', Cwd: '"/repo"' })]).project).toBe("/repo");
    expect(getAntigravityFileMetadata([step("read_file", { Path: '"/tmp/x/y.txt"' })])).toEqual({});
  });
});

