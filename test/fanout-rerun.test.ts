import { afterEach, describe, expect, it } from "vitest";
import { fold, isStale, outputOf, staleRerunTargets, stepCost, versionOf } from "../src/core/state.ts";
import { Engine } from "../src/engine/engine.ts";
import { replayAt } from "../src/view/replay.ts";
import { deferred, harness, panel, tree, type Harness } from "./helpers.ts";

let h: Harness;
afterEach(async () => { await h?.close(); });

const example = () => tree({ id: "root", children: [
  { id: "pick", output: "list" },
  // Explicit inputs deliberately exclude pick: itemsFrom is still a dependency.
  { id: "fan", itemsFrom: "pick", template: { title: "Research {{item}}", inputs: [] } },
  { id: "write", inputs: ["fan"] },
] });

describe("rebuilding dynamic fan-outs", () => {
  it("uses the new list on cascade, retires old branches, retains costs and replays both generations", async () => {
    let items = ["a", "b"];
    h = await harness({ respond: (req) => req.meta.stepId === "pick" ? JSON.stringify(items) : undefined });
    const first = await h.run(example());
    const runId = first.runId;
    const prefix = h.events.length;
    const oldCost = stepCost(first, "fan");
    const oldCalls = Object.keys(first.calls);
    items = ["c", "d", "e"];
    expect(await h.engine.rerun(runId, ["pick"], { cascade: true })).toEqual(["pick", "write", "fan"]);
    const final = await h.engine.drive(runId);
    expect(final.status).toBe("done");
    expect(final.steps.fan!.childIds).toEqual(["fan.g2.1", "fan.g2.2", "fan.g2.3"]);
    expect(final.steps["fan.g2.1"]!.spec.item).toBe("c");
    expect(final.steps["fan.1"]).toBeUndefined();
    expect(final.steps.fan!.retiredCostNanos).toBe(oldCost);
    expect(stepCost(final, "root")).toBe(final.spentNanos);
    expect(oldCalls.every((id) => final.calls[id])).toBe(true);
    expect(final.order.some((id) => isStale(final, id))).toBe(false);
    const prompt = final.calls["write#2/do1"]!.messages[1]!.content;
    expect(prompt).toContain("Research c");
    expect(prompt).not.toContain("Research a");
    expect(replayAt(h.events, prefix).state.steps.fan!.childIds).toEqual(["fan.1", "fan.2"]);
    expect(replayAt(h.events, h.events.length).state).toEqual(final);
    expect(fold(runId, await h.store.readEvents(runId))).toEqual(final);
  });

  it("leaves old branches stale without cascade and rebuilds them when their box is rerun", async () => {
    let items = ["a"];
    h = await harness({ respond: (req) => req.meta.stepId === "pick" ? JSON.stringify(items) : undefined });
    const { runId } = await h.run(example());
    items = ["b"];
    await h.engine.rerun(runId, ["pick"]);
    let state = await h.engine.drive(runId);
    expect(state.steps.fan!.childIds).toEqual(["fan.1"]);
    expect(isStale(state, "fan.1")).toBe(true);
    expect(isStale(state, "fan")).toBe(true);
    expect(isStale(state, "write")).toBe(true);
    expect(staleRerunTargets(state)).toEqual(["fan", "write"]);
    await expect(h.engine.rerun(runId, ["fan.1"])).rejects.toThrow(/re-run that fan-out/);
    await h.engine.rerun(runId, ["fan"], { cascade: true });
    state = await h.engine.drive(runId);
    expect(state.steps["fan.g2.1"]!.spec.item).toBe("b");
    expect(isStale(state, "root")).toBe(false);
  });

  it("handles shrinking, empty and growing lists without reusing attempt IDs or exhausting the step limit", async () => {
    let items = ["a", "b", "c"];
    h = await harness({ respond: (req) => req.meta.stepId === "pick" ? JSON.stringify(items) : undefined });
    const { runId } = await h.run(example(), { limits: { maxSteps: 7 } });
    const attemptIds = new Set(Object.keys((await h.engine.state(runId)).attempts));
    let lastVersion = "";
    for (const list of [["b"], [], [], ["z", "y", "x"]]) {
      items = list;
      await h.engine.rerun(runId, ["pick"], { cascade: true });
      const state = await h.engine.drive(runId);
      expect(state.status).toBe("done");
      expect(state.steps.fan!.childIds).toHaveLength(items.length);
      expect(state.order).toHaveLength(4 + items.length);
      expect(stepCost(state, "root")).toBe(state.spentNanos);
      expect(isStale(state, "root")).toBe(false);
      expect(versionOf(state, "fan")).not.toBe(lastVersion);
      lastVersion = versionOf(state, "fan");
      for (const id of attemptIds) expect(state.attempts[id]).toBeDefined();
      Object.keys(state.attempts).forEach((id) => attemptIds.add(id));
    }
    expect((await h.engine.state(runId)).steps.fan!.childIds).toEqual(["fan.g5.1", "fan.g5.2", "fan.g5.3"]);
  });

  it("marks an empty old fan-out stale and permits explicitly rebuilding it", async () => {
    let items: string[] = [];
    h = await harness({ respond: (req) => req.meta.stepId === "pick" ? JSON.stringify(items) : undefined });
    const { runId } = await h.run(example());
    items = ["now present"];
    await h.engine.rerun(runId, ["pick"]);
    const stale = await h.engine.drive(runId);
    expect(isStale(stale, "fan")).toBe(true);
    expect(staleRerunTargets(stale)).toEqual(["fan", "write"]);
    await h.engine.rerun(runId, ["fan"], { cascade: true });
    const final = await h.engine.drive(runId);
    expect(final.steps["fan.g2.1"]!.spec.item).toBe("now present");
    expect(isStale(final, "root")).toBe(false);
  });

  it("refuses structural changes while a branch job is active, without partially rerunning the source", async () => {
    const started = deferred();
    const release = deferred();
    h = await harness({ async respond(req) {
      if (req.meta.stepId === "pick") return '["a"]';
      if (req.meta.stepId === "fan.1") { started.resolve(); await release.promise; }
      return "output";
    } });
    const runId = await h.engine.createRun({ tree: example(), panel, capNanos: 1e9 });
    await h.engine.start(runId);
    const driving = h.engine.drive(runId);
    await started.promise;
    try {
      await expect(h.engine.rerun(runId, ["pick"], { cascade: true })).rejects.toThrow(/pause the run/);
      expect(h.events.some((e) => e.type === "step.reset" || e.type === "step.rerun")).toBe(false);
    } finally { release.resolve(); await driving; }
    await h.engine.rerun(runId, ["pick"], { cascade: true });
    expect((await h.engine.drive(runId)).status).toBe("done");
  });

  it("survives a restart after retiring the old branches", async () => {
    let items = ["a"];
    h = await harness({ respond: (req) => req.meta.stepId === "pick" ? JSON.stringify(items) : undefined });
    const { runId } = await h.run(example());
    items = ["b", "c"];
    await h.engine.rerun(runId, ["pick"], { cascade: true });
    h.engine.kill();
    const restarted = new Engine({ store: h.store, gateway: h.gateway, pollMs: 5 });
    const state = await restarted.drive(runId);
    expect(state.status).toBe("done");
    expect(state.steps.fan!.childIds).toEqual(["fan.g2.1", "fan.g2.2"]);
    expect(isStale(state, "root")).toBe(false);
  });

  it("treats a skipped list source as an empty list", async () => {
    h = await harness({ respond(req) { if (req.meta.stepId === "pick") throw new Error("unavailable"); return "ok"; } });
    const state = await h.run(example());
    expect(state.status).toBe("stopped");
    await h.engine.skip(state.runId, "pick");
    const final = await h.engine.drive(state.runId);
    expect(final.status).toBe("done");
    expect(final.steps.fan!.childIds).toEqual([]);
    expect(outputOf(final, "fan")).toBe("");
  });

  it("rebuilds nested fan-outs once and retains their earlier costs", async () => {
    let items = ["a", "b"];
    h = await harness({ respond: (req) => req.meta.stepId === "pick" ? JSON.stringify(items) : undefined });
    const nested = tree({ children: [
      { id: "pick", output: "list" },
      { id: "outer", itemsFrom: "pick", template: { mode: "sequence", children: [
        { title: "Inside {{item}}", itemsFrom: "pick", template: { inputs: [] } },
      ] } },
      { id: "write", inputs: ["outer"] },
    ] });
    const { runId } = await h.run(nested, { limits: { maxDepth: 6 } });
    const before = h.events.length;
    items = ["c"];
    await h.engine.rerun(runId, ["pick"], { cascade: true });
    const final = await h.engine.drive(runId);
    expect(final.status).toBe("done");
    expect(h.events.slice(before).filter((e) => e.type === "step.reset")).toMatchObject([{ stepId: "outer" }]);
    expect(final.steps.outer!.childIds).toEqual(["outer.g2.1"]);
    expect(final.steps["outer.g2.1.1"]!.childIds).toEqual(["outer.g2.1.1.1"]);
    expect(stepCost(final, "root")).toBe(final.spentNanos);
    expect(isStale(final, "root")).toBe(false);
  });

  it("rebuilds a fan-out when its source and box are explicitly rerun together without a cascade", async () => {
    let items = ["a"];
    h = await harness({ respond: (req) => req.meta.stepId === "pick" ? JSON.stringify(items) : undefined });
    const { runId } = await h.run(example());
    items = [];
    await h.engine.rerun(runId, ["root"]);
    let state = await h.engine.drive(runId);
    expect(state.steps.fan!.childIds).toEqual([]);
    expect(isStale(state, "root")).toBe(false);
    items = ["b"];
    await h.engine.rerun(runId, ["pick", "fan", "write"]);
    state = await h.engine.drive(runId);
    expect(state.steps["fan.g3.1"]!.spec.item).toBe("b");
    expect(isStale(state, "root")).toBe(false);
  });
});
