import type { RunEvent } from "./events.ts";
import { redact } from "../gateway/redact.ts";
import { EVENT_LABELS, replayAt } from "../view/replay.ts";

export interface Recording {
  version: 1;
  id: string;
  title: string;
  events: RunEvent[];
}

export interface RecordingSummary {
  id: string;
  title: string;
  panel: string;
  gateway: string;
  createdAt: string;
  spentNanos: number;
  eventCount: number;
}

export function parseRecording(value: unknown): Recording {
  const r = value as Recording | undefined;
  if (!r || r.version !== 1 || typeof r.id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(r.id)
    || typeof r.title !== "string" || !r.title.trim() || !Array.isArray(r.events) || !r.events.length) {
    throw new Error("not an orch recording");
  }
  for (const [i, e] of r.events.entries()) {
    if (!e || e.seq !== i + 1 || e.runId !== r.id || !Object.hasOwn(EVENT_LABELS, e.type)
      || typeof e.at !== "string" || !Number.isFinite(Date.parse(e.at)) || "owner" in e
      || (i > 0 && e.type === "run.created")) throw new Error("invalid recording event log");
  }
  if (r.events[0]!.type !== "run.created") throw new Error("recording must begin with a plan");
  const { state } = replayAt(r.events, r.events.length);
  if (state.status !== "done") throw new Error("only completed runs can be recorded");
  if (state.reservedNanos !== 0) throw new Error("recording has unfinished work");
  return { version: 1, id: r.id, title: r.title, events: r.events };
}

// Export is deliberate: these files include prompts and model outputs. Mask
// recognizable keys and drop the owner; human review still precedes publication.
export function recordRun(events: readonly RunEvent[], id: string): Recording {
  if (!events.length) throw new Error("no events found for this run");
  const clean = JSON.parse(redact(JSON.stringify(events))) as RunEvent[];
  for (const e of clean) {
    e.runId = id;
    if (e.type === "run.created") delete e.owner;
  }
  const first = clean[0];
  return parseRecording({ version: 1, id, title: first?.type === "run.created" ? first.goal : "", events: clean });
}

export function recordingSummary(r: Recording): RecordingSummary {
  const { state } = replayAt(r.events, r.events.length);
  return { id: r.id, title: r.title, panel: state.panel.name, gateway: state.gateway, createdAt: state.createdAt,
    spentNanos: state.spentNanos, eventCount: r.events.length };
}
