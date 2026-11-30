import type { EventType, RunEvent } from "../core/events.ts";
import { apply, emptyState } from "../core/state.ts";

export const EVENT_LABELS: Record<EventType, string> = {
  "run.created": "Plan ready", "run.drafted": "Drafting cost recorded",
  "run.started": "Run started", "run.paused": "Run paused", "run.resumed": "Run resumed",
  "run.done": "Run finished", "run.stopped": "Run stopped",
  "step.expanded": "Branches opened", "step.reset": "Branches retired for rebuilding", "attempt.started": "Attempt started",
  "call.reserved": "Model call started", "call.finished": "Model replied", "call.failed": "Model call failed",
  "attempt.output": "Output recorded", "review.decided": "Review decided", "attempt.rejected": "Sent back",
  "step.done": "Step finished", "step.failed": "Step failed", "step.blocked": "Waiting on budget",
  "step.rerun": "Step queued again", "step.held": "Step paused", "step.released": "Step resumed",
  "step.edited": "Step edited", "step.skipped": "Step skipped",
};

// A fresh fold on each seek makes backward scrubbing as faithful as forward
// playback. Historical time, costs and the inspector all use the same prefix.
export function replayAt(events: readonly RunEvent[], count: number) {
  const end = Math.max(0, Math.min(events.length, Number.isFinite(count) ? Math.floor(count) : 0));
  const state = emptyState(events[0]?.runId ?? "");
  const started = new Map<string, string>();
  for (let i = 0; i < end; i++) {
    const e = events[i]!;
    apply(state, e);
    if (e.type === "attempt.started" || e.type === "call.reserved") started.set(e.stepId, e.at);
  }
  return { state, started, now: end ? Date.parse(events[end - 1]!.at) : 0 };
}

// Keep long model waits watchable while retaining the original timestamps in
// the inspector. Playback advances in recorded order even if clocks moved back.
export function replayDelay(previous: RunEvent, next: RunEvent, speed: number): number {
  return Math.max(150, Math.min(2000, Date.parse(next.at) - Date.parse(previous.at))) / Math.max(0.25, speed);
}
