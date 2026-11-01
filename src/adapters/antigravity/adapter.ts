import type { SourceAdapter } from "../contract.js";
import { lineIngest } from "../../core/indexer/line-ingest.js";
import { discoverAntigravityTranscripts } from "./discover.js";
import { getAntigravityFileMetadata, parseAntigravityLine } from "./parse-line.js";

/**
 * The Antigravity adapter: ingests `~/.gemini/antigravity/brain` conversation
 * transcripts into the `antigravity` namespace. A line-oriented JSONL source.
 */
export const antigravityAdapter: SourceAdapter = {
  source: "antigravity",
  discover: discoverAntigravityTranscripts,
  ingest: lineIngest({
    source: "antigravity",
    getFileMetadata: getAntigravityFileMetadata,
    parseLine: parseAntigravityLine,
  }),
};
