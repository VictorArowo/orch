import { afterEach, describe, expect, it } from "vitest";
import { recordRun, parseRecording, recordingSummary } from "../src/core/recording.ts";
import { apply, emptyState } from "../src/core/state.ts";
import { replayAt, replayDelay } from "../src/view/replay.ts";
import { harness, tree, type Harness } from "./helpers.ts";

let h: Harness;
afterEach(async () => { await h?.close(); });

describe("replay", () => {
  it("matches the engine at every event, including fan-out, reviews, edits and re-runs, then seeks backward", async () => {
    h = await harness({ checkReviseRate: 1, critiqueObjects: true });
    const final = await h.run(tree({ id: "root", children: [
      { id: "list", role: "worker", output: "list", instructions: "List two options" },
      { id: "research", mode: "parallel", itemsFrom: "list", template: { role: "worker", check: "checker", maxRetries: 1 } },
      { id: "write", role: "writer", inputs: ["research"], critique: "critic" },
    ] }));
    const before = h.events.length;
    const originalState = structuredClone(final);
    await h.engine.edit(final.runId, "write", { instructions: "Summarize clearly" });
    await h.engine.rerun(final.runId, ["write"]);
    const rerun = await h.engine.drive(final.runId);
    const serialized = JSON.stringify(h.events);
    const expected = emptyState(final.runId);
    for (let i = 0; i < h.events.length; i++) {
      apply(expected, h.events[i]!);
      expect(replayAt(h.events, i + 1).state).toEqual(expected);
    }
    expect(replayAt(h.events, h.events.length).state).toEqual(rerun);
    expect(replayAt(h.events, before).state).toEqual(originalState);
    const beginning = replayAt(h.events, 1).state;
    expect(beginning.steps.research!.expanded).toBe(false);
    expect(beginning.attempts).toEqual({});
    expect(beginning.spentNanos).toBe(0);
    expect(JSON.stringify(h.events)).toBe(serialized);
  });

  it("clamps seek boundaries and uses recorded timestamps for in-flight calls", async () => {
    h = await harness();
    await h.run(tree({ id: "one", role: "worker" }));
    expect(replayAt([], 1).state.lastSeq).toBe(0);
    expect(replayAt(h.events, -5).state.lastSeq).toBe(0);
    expect(replayAt(h.events, NaN).state.lastSeq).toBe(0);
    expect(replayAt(h.events, Infinity).state.lastSeq).toBe(0);
    expect(replayAt(h.events, 1e6).state.status).toBe("done");
    const index = h.events.findIndex((e) => e.type === "call.reserved");
    const frame = replayAt(h.events, index + 1);
    expect(frame.now).toBe(Date.parse(h.events[index]!.at));
    expect(frame.started.get("one")).toBe(h.events[index]!.at);
    expect(frame.state.reservedNanos).toBeGreaterThan(0);
    expect(frame.state.spentNanos).toBe(0);
  });

  it("shortens long waits and handles equal or decreasing timestamps", async () => {
    h = await harness();
    await h.run(tree({ id: "one", role: "worker" }));
    const event = h.events[0]!;
    const at = (ms: number) => ({ ...event, at: new Date(ms).toISOString() });
    expect(replayDelay(at(0), at(60_000), 1)).toBe(2000);
    expect(replayDelay(at(0), at(1000), 2)).toBe(500);
    expect(replayDelay(at(0), at(0), 1)).toBe(150);
    expect(replayDelay(at(1000), at(0), 1)).toBe(150);
  });
});

describe("demo recordings", () => {
  it("removes owner and source run id, masks keys, preserves history and labels mocks", async () => {
    h = await harness();
    await h.run(tree({ id: "one", role: "worker", instructions: "Example sk-or-v1-abcdefghijklmnop" }));
    const first = h.events[0]!;
    if (first.type === "run.created") first.owner = "private-account";
    const original = JSON.stringify(h.events);
    const recording = recordRun(h.events, "example-run");
    const text = JSON.stringify(recording);
    expect(text).not.toContain("private-account");
    expect(text).not.toContain(first.runId);
    expect(text).not.toContain("sk-or-v1-abcdefghijklmnop");
    expect(text).toContain("[redacted]");
    expect(JSON.stringify(h.events)).toBe(original);
    expect(recordingSummary(recording)).toMatchObject({ id: "example-run", gateway: "mock", eventCount: h.events.length });
    expect(replayAt(recording.events, recording.events.length).state.status).toBe("done");
  });

  it("rejects unfinished, disordered, mixed-run, invalid-time and owner-bearing recordings", async () => {
    h = await harness();
    await h.run(tree({ id: "one", role: "worker" }));
    expect(() => recordRun(h.events.slice(0, -1), "unfinished")).toThrow(/completed/);
    expect(() => recordRun(h.events, "../private")).toThrow();
    expect(() => parseRecording(null)).toThrow();
    const r = recordRun(h.events, "example");
    for (const patch of [{ seq: 99 }, { runId: "other" }, { at: "invalid" }, { owner: "private" }, { type: "unknown" }]) {
      const bad = structuredClone(r);
      Object.assign(bad.events[1]!, patch);
      expect(() => parseRecording(bad)).toThrow();
    }
  });

  it("records a completed run even when its last event is an edit for a future attempt", async () => {
    h = await harness();
    const state = await h.run(tree({ id: "one", role: "worker" }));
    await h.engine.edit(state.runId, "one", { instructions: "For the next attempt" });
    expect(h.events.at(-1)!.type).toBe("step.edited");
    const r = recordRun(h.events, "edited");
    expect(replayAt(r.events, r.events.length).state.steps.one!.spec.instructions).toBe("For the next attempt");
  });
});
