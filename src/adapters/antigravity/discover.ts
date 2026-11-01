import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { DiscoveredFile } from "../contract.js";

/**
 * Antigravity keeps one transcript per conversation at
 * `<root>/<conversation-id>/.system_generated/logs/transcript.jsonl`, where
 * `<root>` is `~/.gemini/antigravity/brain`. The conversation id is the
 * directory name, so discovery supplies it structurally (the filename is always
 * `transcript.jsonl` and cannot name the session).
 */
export async function discoverAntigravityTranscripts(root: string): Promise<DiscoveredFile[]> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: DiscoveredFile[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name, ".system_generated", "logs", "transcript.jsonl");
    try {
      if (!(await stat(path)).isFile()) continue;
    } catch {
      continue;
    }
    found.push({ path, kind: "primary", agentFile: null, sessionId: entry.name });
  }
  return found;
}
