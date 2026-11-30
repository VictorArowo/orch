import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRecording, type Recording } from "../core/recording.ts";

// Only operator-curated files are public. Never look up a demo in the run DB.
export function loadRecordings(root: string): Map<string, Recording> {
  const dir = join(root, "demos");
  const recordings = new Map<string, Recording>();
  if (!existsSync(dir)) return recordings;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    let recording: Recording;
    try {
      recording = parseRecording(JSON.parse(readFileSync(join(dir, file), "utf8")));
    } catch (err) {
      throw new Error(`invalid demo ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (recordings.has(recording.id)) throw new Error(`duplicate demo: ${recording.id}`);
    recordings.set(recording.id, recording);
  }
  return recordings;
}
