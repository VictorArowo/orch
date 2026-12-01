import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { hostname } from "node:os";
import { decide, worstCase } from "../core/budget.ts";
import { checkTree } from "../core/check-tree.ts";
import type { ChatMessage, Drafted, EventBody, Purpose, RunEvent, StepPatch, Vote } from "../core/events.ts";
import { costOf, type Nanos } from "../core/money.ts";
import { findRole, modelsOf, type Job as RoleJob, type Panel, type Role } from "../core/panel.ts";
import { checkMessages, critiqueMessages, doMessages, parseList, parseObjections, parseVerdict, tally } from "../core/prompt.ts";
import {
  blockers,
  dependentsOf,
  emptyState,
  isHeld,
  apply,
  epochAttempts,
  inputIds,
  isLeaf,
  needsExpansion,
  outputOf,
  stepStatus,
  versionOf,
  type AttemptState,
  type RunState,
} from "../core/state.ts";
import { INTERRUPTED, nextAction, STOPPED } from "../core/step-machine.ts";
import { DEFAULT_LIMITS, expandTemplate, walk, type Limits, type Tree } from "../core/tree.ts";
import { GatewayError, type Gateway } from "../gateway/gateway.ts";
import { redact } from "../gateway/redact.ts";
import { LostLeaseError, type Job, type LockedContext, type LockedWrite, type Store } from "../store/store.ts";

export interface EngineOptions {
  store: Store;
  // One gateway for every run, or one per account (so each user's runs use
  // their own key).
  gateway: Gateway | ((owner: string | undefined) => Gateway);
  workerId?: string;
  leaseMs?: number;
  pollMs?: number;
  // Delay before retrying a failed model call, multiplied by the error count.
  retryBackoffMs?: number;
  // Decides whether another worker's id belongs to a process that has died.
  isWorkerDead?: (workerId: string) => boolean;
}

export interface CreateRunOptions {
  tree: Tree;
  panel: Panel;
  capNanos: Nanos;
  limits?: Partial<Limits>;
  concurrency?: number;
  // Set when the tree came from the planner in the same command.
  drafted?: Drafted;
  // The account starting the run, when it comes from the web app.
  owner?: string;
}

class Killed extends Error {}

interface PlannedCall {
  purpose: Purpose;
  role: Role;
  model: string;
  messages: ChatMessage[];
  maxTokens: number;
}

const DEFAULT_DO_TOKENS = 1024;
// Why a run waits when the only work left is on steps the user paused.
export const HELD_REASON = "waiting on steps you paused";
const EDITABLE = ["title", "instructions", "role", "model", "check", "critique", "maxRetries", "maxTokens"] as const;
const DEFAULT_REVIEW_TOKENS = 512;

export function newWorkerId(): string {
  return `${hostname()}:${process.pid}:${randomBytes(3).toString("hex")}`;
}

export function newRunId(): string {
  return `run_${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
}

// A worker on this machine whose process no longer exists is dead.
export function localWorkerIsDead(workerId: string): boolean {
  const [host, pidText] = workerId.split(":");
  const pid = Number(pidText);
  if (host !== hostname() || !Number.isInteger(pid) || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

// The engine owns the scheduler and the per-step loop. Any number of engines
// (in one process or several) can work on the same run: decisions are made
// under the run's lock in the store, and work is handed out as queued jobs.
export class Engine extends EventEmitter<{ event: [RunEvent] }> {
  readonly workerId: string;
  private readonly store: Store;
  private readonly gatewayFor: (owner: string | undefined) => Gateway;
  private readonly leaseMs: number;
  private readonly pollMs: number;
  private readonly retryBackoffMs: number;
  private readonly isWorkerDead: (id: string) => boolean;
  private readonly cache = new Map<string, RunState>();
  private killed = false;
  private draining = false;
  private wake: (() => void)[] = [];
  // The call each of this engine's jobs has under way, so pausing or skipping
  // its step can stop it.
  private inFlight = new Map<number, { runId: string; stepId: string; controller: AbortController }>();

  constructor(opts: EngineOptions) {
    super();
    this.store = opts.store;
    const g = opts.gateway;
    this.gatewayFor = typeof g === "function" ? g : () => g;
    this.workerId = opts.workerId ?? newWorkerId();
    this.leaseMs = opts.leaseMs ?? 30_000;
    this.pollMs = opts.pollMs ?? 100;
    this.retryBackoffMs = opts.retryBackoffMs ?? 1_000;
    this.isWorkerDead = opts.isWorkerDead ?? localWorkerIsDead;
  }

  // ---- Commands ----

  async createRun(opts: CreateRunOptions): Promise<string> {
    const limits = { ...DEFAULT_LIMITS, ...opts.limits };
    const { models } = checkTree(opts.tree, opts.panel, limits);
    // Every model must have a known price before anything runs, or the cap
    // can't be enforced. This also catches typos in model ids.
    const gateway = this.gatewayFor(opts.owner);
    for (const m of models) await gateway.price(m);
    if (opts.drafted && opts.drafted.costNanos > opts.capNanos) throw new Error("planning already spent more than the cap");
    const created: EventBody = {
      type: "run.created",
      goal: opts.tree.goal,
      root: opts.tree.root,
      panel: opts.panel,
      cap: opts.capNanos,
      limits,
      concurrency: Math.max(1, opts.concurrency ?? 4),
      gateway: gateway.name,
    };
    if (opts.owner) created.owner = opts.owner;
    const runId = newRunId();
    this.guard();
    const first = await this.store.createRun(runId, created);
    this.ingest(runId, [first]);
    // Planning happened before the run existed; its cost still counts against the cap.
    if (opts.drafted) {
      const drafted = opts.drafted;
      await this.locked(runId, () => ({ events: [{ type: "run.drafted", ...drafted }] }));
    }
    return runId;
  }

  async start(runId: string): Promise<void> {
    await this.locked(runId, (s) => ({ events: s.status === "ready" ? [{ type: "run.started" }] : [] }));
    await this.tick(runId);
  }

  async pause(runId: string, reason: string): Promise<void> {
    await this.locked(runId, (s) =>
      s.status === "running" ? { events: [{ type: "run.paused", reason }], cancelQueued: true } : { events: [] },
    );
    this.notify();
  }

  // Pick a paused or stopped run back up, optionally with a new cap. Jobs held
  // by workers that have died are handed back straight away.
  async resume(runId: string, opts: { capNanos?: Nanos } = {}): Promise<void> {
    const state = await this.refresh(runId);
    if (state.status === "ready") return this.start(runId);
    this.guard();
    await this.store.reclaimJobs(runId, this.isWorkerDead);
    await this.locked(runId, (s) => {
      if (s.status === "done" && opts.capNanos === undefined) return { events: [] };
      const resumed: EventBody = { type: "run.resumed" };
      if (opts.capNanos !== undefined) resumed.cap = opts.capNanos;
      return { events: [resumed] };
    });
    await this.tick(runId);
  }

  // Re-run steps, optionally on another model. A box re-runs every finished
  // step inside it. With `cascade`, steps that read their output re-run too;
  // otherwise those are left alone and show as stale.
  async rerun(runId: string, stepIds: string[], opts: { model?: string; cascade?: boolean } = {}): Promise<string[]> {
    const before = await this.refresh(runId);
    if (opts.model) await this.gatewayFor(before.owner).price(opts.model);
    const { result } = await this.locked<string[]>(runId, (s, ctx) => {
      const targets: string[] = [];
      const rebuild = new Set<string>();
      const boxes = new Set<string>();
      const finished = (id: string) => ["done", "failed"].includes(s.steps[id]!.leafStatus);
      const collect = (id: string): void => {
        const step = s.steps[id]!;
        if (!isLeaf(step)) boxes.add(id);
        if (needsExpansion(s, id) || (step.spec.itemsFrom && step.expanded && stepIds.includes(step.spec.itemsFrom))) rebuild.add(id);
        else if (isLeaf(step)) { if (finished(id)) targets.push(id); }
        else step.childIds.forEach(collect);
      };
      for (const id of stepIds) {
        const step = s.steps[id];
        if (!step) throw new Error(`no step "${id}" in run ${runId}`);
        if (isLeaf(step) && !finished(id)) throw new Error(`"${id}" hasn't finished yet`);
        for (let parent = step.parentId; parent; parent = s.steps[parent]?.parentId) {
          if (needsExpansion(s, parent) && !stepIds.includes(parent) && !stepIds.includes(s.steps[parent]!.spec.itemsFrom!)) {
            throw new Error(`the list for "${parent}" has changed; re-run that fan-out to rebuild its branches`);
          }
        }
        const size = targets.length + rebuild.size;
        collect(id);
        if (size === targets.length + rebuild.size && !rebuild.has(id)) throw new Error(`nothing in "${id}" has finished yet`);
      }
      // Rerunning a whole box explicitly selects both the list producer and
      // its fan-outs, even when the caller did not ask for a wider cascade.
      for (const id of boxes) {
        const step = s.steps[id]!;
        if (step.spec.itemsFrom && step.expanded && targets.includes(step.spec.itemsFrom)) rebuild.add(id);
      }
      if (opts.cascade) for (const d of dependentsOf(s, [...targets, ...rebuild])) {
        if (s.steps[d]!.spec.itemsFrom && s.steps[d]!.expanded) rebuild.add(d);
        else if (isLeaf(s.steps[d]!) && finished(d)) targets.push(d);
      }
      const insideRebuild = (id: string): boolean => {
        for (let parent = s.steps[id]?.parentId; parent; parent = s.steps[parent]?.parentId) if (rebuild.has(parent)) return true;
        return false;
      };
      const roots = [...rebuild].filter((id) => !insideRebuild(id));
      // Structural changes cannot retire a worker's current step. Check under
      // the same run lock as the reset, so queueing cannot race this decision.
      for (const id of ctx.activeStepIds) if (insideRebuild(id)) {
        throw new Error("pause the run and wait for branch work to settle before rebuilding its fan-out");
      }
      for (const call of Object.values(s.calls)) if (call.status === "open" && insideRebuild(call.stepId)) {
        throw new Error("resume interrupted branch work before rebuilding its fan-out");
      }
      const unique = [...new Set(targets)].filter((id) => !insideRebuild(id));
      const events: EventBody[] = roots.map((stepId) => ({ type: "step.reset", stepId }));
      events.push(...unique.map((id): EventBody => {
        const e: EventBody = { type: "step.rerun", stepId: id };
        // A new model applies to the steps asked for, not to their dependents.
        if (opts.model && stepIds.includes(id)) e.model = opts.model;
        return e;
      }));
      if (s.status !== "running") events.push({ type: "run.resumed" });
      return { events, result: [...unique, ...roots] };
    });
    await this.tick(runId);
    return result!;
  }

  // Pause one step or a whole branch. Work it has under way stops now; a call
  // cut short may still be billed, so it counts at its worst case.
  async hold(runId: string, stepId: string): Promise<void> {
    await this.locked(runId, (s) => {
      const step = s.steps[stepId];
      if (!step) throw new Error(`no step "${stepId}" in run ${runId}`);
      if (step.held) return { events: [] };
      if (stepStatus(s, stepId) === "done") throw new Error(`"${stepId}" has already finished`);
      return { events: [{ type: "step.held", stepId }] };
    });
  }

  async release(runId: string, stepId: string): Promise<void> {
    await this.locked(runId, (s) => {
      const step = s.steps[stepId];
      if (!step) throw new Error(`no step "${stepId}" in run ${runId}`);
      if (!step.held) return { events: [] };
      const events: EventBody[] = [{ type: "step.released", stepId }];
      if (s.status === "paused" && s.reason === HELD_REASON) events.push({ type: "run.resumed" });
      return { events };
    });
    await this.tick(runId);
  }

  // Count a step as done with no output, so the steps after it can go ahead.
  // A run that stopped because this step failed carries on.
  async skip(runId: string, stepId: string): Promise<void> {
    await this.locked(runId, (s) => {
      const step = s.steps[stepId];
      if (!step) throw new Error(`no step "${stepId}" in run ${runId}`);
      if (!isLeaf(step)) throw new Error(`"${stepId}" is a box; skip the steps inside it instead`);
      if (step.leafStatus === "done") throw new Error(`"${stepId}" has already finished`);
      const events: EventBody[] = [{ type: "step.skipped", stepId }];
      if (step.held) events.unshift({ type: "step.released", stepId });
      if (s.status === "stopped" || (s.status === "paused" && s.reason === HELD_REASON)) events.push({ type: "run.resumed" });
      return { events };
    });
    await this.tick(runId);
  }

  // Change a step from its next attempt: its instructions, role, model or
  // reviewers. `<fan-out>.template` edits a fan-out's template before it
  // makes its branches.
  async edit(runId: string, stepId: string, patch: StepPatch): Promise<void> {
    const state = await this.refresh(runId);
    const template = stepId.endsWith(".template") && !state.steps[stepId];
    const id = template ? stepId.slice(0, -".template".length) : stepId;
    const step = state.steps[id];
    if (!step) throw new Error(`no step "${stepId}" in run ${runId}`);
    if (template && (step.expanded || !step.spec.template)) throw new Error(`"${id}" has already made its branches; edit them instead`);
    const allowed = isLeaf(step) || template ? EDITABLE : (["title"] as const);
    for (const k of Object.keys(patch)) {
      if (!(allowed as readonly string[]).includes(k)) throw new Error(`"${k}" can't be changed ${isLeaf(step) || template ? "once a run has started" : "on a box"}`);
    }
    const roleOf = (name: string, job: RoleJob) => {
      const role = findRole(state.panel, name);
      if (!role) throw new Error(`there's no role "${name}" in the ${state.panel.name} panel`);
      if (role.job !== job) throw new Error(`"${name}" is a ${role.job} role, not a ${job} role`);
      return role;
    };
    const gateway = this.gatewayFor(state.owner);
    if (patch.role) roleOf(patch.role, "do");
    if (patch.check) for (const m of modelsOf(roleOf(patch.check, "check").models)) await gateway.price(m);
    if (patch.critique) for (const m of modelsOf(roleOf(patch.critique, "critique").models)) await gateway.price(m);
    if (patch.model) await gateway.price(patch.model);
    if (patch.title !== undefined && !patch.title.trim()) throw new Error("a step needs a title");
    if (patch.maxRetries != null && (!Number.isInteger(patch.maxRetries) || patch.maxRetries < 0 || patch.maxRetries > 5)) throw new Error("send-backs must be 0 to 5");
    if (patch.maxTokens != null && (!Number.isInteger(patch.maxTokens) || patch.maxTokens < 1 || patch.maxTokens > 64_000)) throw new Error("the token limit must be 1 to 64,000");
    await this.locked(runId, () => {
      const e: EventBody = { type: "step.edited", stepId: id, patch };
      if (template) e.template = true;
      return { events: [e] };
    });
  }

  // Work on a run until it is done, paused or stopped. By default this engine
  // runs as many worker loops as the run's concurrency allows; other engines
  // can work on the same run at the same time.
  async drive(runId: string, opts: { workers?: number } = {}): Promise<RunState> {
    const state = await this.refresh(runId);
    const loops = Array.from({ length: opts.workers ?? state.concurrency }, () => this.workerLoop(runId).catch((err) => {
      this.drain();
      throw err;
    }));
    const settled = await Promise.allSettled(loops);
    const failed = settled.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    return this.refresh(runId);
  }

  // Stop taking work and interrupt calls, but leave the durable run running.
  // Await the outstanding drive() promises before closing the database.
  yieldWork(): void {
    this.draining = true;
    this.notify();
  }

  drain(): void {
    this.yieldWork();
    for (const f of this.inFlight.values()) f.controller.abort();
    this.notify();
  }

  // Resume only pauses made by the old combined server on shutdown. Checking
  // under the run lock prevents a concurrent user pause from being undone.
  async recoverServicePause(runId: string): Promise<void> {
    await this.locked(runId, (s) => ({
      events: s.status === "paused" && s.reason === "the engine service stopped" ? [{ type: "run.resumed" }] : [],
    }));
  }

  // Simulate a crash: stop touching the store at once, without cleaning up.
  kill(): void {
    this.killed = true;
    this.notify();
  }

  async state(runId: string): Promise<RunState> {
    return this.refresh(runId);
  }

  // ---- State cache ----

  private ingest(runId: string, events: RunEvent[]): RunState {
    let state = this.cache.get(runId);
    if (!state) {
      state = emptyState(runId);
      this.cache.set(runId, state);
    }
    for (const e of events) {
      if (e.seq <= state.lastSeq) continue;
      apply(state, e);
      this.emit("event", e);
      if (e.type === "step.held" || e.type === "step.skipped") {
        for (const f of this.inFlight.values()) {
          if (f.runId === runId && (isHeld(state, f.stepId) || state.steps[f.stepId]?.leafStatus === "done")) f.controller.abort();
        }
      }
    }
    return state;
  }

  private async refresh(runId: string): Promise<RunState> {
    this.guard();
    const lastSeq = this.cache.get(runId)?.lastSeq ?? 0;
    const events = await this.store.readEvents(runId, lastSeq);
    const state = this.ingest(runId, events);
    if (state.lastSeq === 0) throw new Error(`no run "${runId}"`);
    return state;
  }

  private guard() {
    if (this.killed) throw new Killed("engine was killed");
  }

  private async locked<T = undefined>(
    runId: string,
    fn: (state: RunState, ctx: LockedContext) => LockedWrite & { result?: T },
    fence?: Job,
  ): Promise<{ appended: RunEvent[]; result: T | undefined }> {
    this.guard();
    const afterSeq = this.cache.get(runId)?.lastSeq ?? 0;
    const out = await this.store.withRunLock<T | undefined>(
      runId,
      afterSeq,
      (ctx) => {
        this.guard();
        const state = this.ingest(runId, ctx.newEvents);
        const { result, ...write } = fn(state, ctx);
        return { write, result };
      },
      fence ? { jobId: fence.id, workerId: this.workerId } : undefined,
    );
    this.ingest(runId, out.appended);
    if (out.appended.length) this.notify();
    return out;
  }

  // ---- Scheduler ----

  // Expand fan-outs whose lists are ready, queue ready leaves up to the
  // concurrency limit, and settle the run when nothing is left to do.
  async tick(runId: string): Promise<void> {
    for (let i = 0; i < 10; i++) {
      const { appended } = await this.locked(runId, (s, ctx) => this.plan(s, ctx));
      if (!appended.some((e) => e.type === "step.expanded")) return;
    }
  }

  private plan(s: RunState, ctx: LockedContext): LockedWrite {
    if (s.status !== "running") return { events: [] };

    const expansions: EventBody[] = [];
    let stepCount = s.order.length;
    for (const id of s.order) {
      const step = s.steps[id]!;
      const from = step.spec.itemsFrom;
      if (step.expanded || !from || stepStatus(s, from) !== "done") continue;
      const source = s.steps[from]!;
      const items = source.acceptedAttemptId ? (s.attempts[source.acceptedAttemptId]?.items ?? []) : [];
      let size = 0;
      walk(step.spec.template!, () => size++);
      const room = Math.max(0, Math.floor((s.limits.maxSteps - stepCount) / Math.max(1, size)));
      const kept = items.slice(0, Math.min(s.limits.maxFanOut, room));
      const generation = step.expansions ?? 0;
      const children = expandTemplate(generation ? { ...step.spec, id: `${id}.g${generation + 1}` } : step.spec, kept);
      stepCount += kept.length * size;
      expansions.push({ type: "step.expanded", stepId: id, children, requested: items.length });
    }
    if (expansions.length) return { events: expansions };

    const ready: string[] = [];
    for (const id of s.order) {
      const step = s.steps[id]!;
      if (!isLeaf(step) || step.blocked || ctx.activeStepIds.has(id) || isHeld(s, id)) continue;
      if (step.leafStatus !== "pending" && step.leafStatus !== "running") continue;
      if (blockers(s, id).every((b) => stepStatus(s, b) === "done")) ready.push(id);
    }
    const slots = Math.max(0, s.concurrency - ctx.activeJobs);
    const enqueue = ready.slice(0, slots);
    if (enqueue.length || ctx.activeJobs > 0) return { events: [], enqueue };

    if (stepStatus(s, s.rootId) === "done") return { events: [{ type: "run.done" }] };
    const blocked = Object.values(s.steps).filter((x) => x.blocked);
    if (blocked.length) {
      const needed = Math.max(...blocked.map((b) => b.blocked!.neededNanos));
      return {
        events: [{ type: "run.paused", reason: "budget: the next call doesn't fit under the cap", neededNanos: needed }],
      };
    }
    const held = Object.values(s.steps).filter((x) => x.held && stepStatus(s, x.id) === "held");
    if (held.length) return { events: [{ type: "run.paused", reason: HELD_REASON }] };
    const failed = Object.values(s.steps).filter((x) => isLeaf(x) && x.leafStatus === "failed");
    const reason = failed.length
      ? `${failed.length} step${failed.length > 1 ? "s" : ""} failed: ${failed.map((f) => `${f.id} (${f.error})`).join("; ")}`
      : "no step can run";
    return { events: [{ type: "run.stopped", reason }] };
  }

  // ---- Workers ----

  private async workerLoop(runId: string): Promise<void> {
    let lastTick = 0;
    try {
      while (!this.killed && !this.draining) {
        const job = await this.store.claimJob(runId, this.workerId, this.leaseMs);
        this.guard();
        if (job) {
          await this.runJob(job);
          continue;
        }
        const state = await this.refresh(runId);
        if (state.status !== "running") return;
        if (Date.now() - lastTick > 500) {
          lastTick = Date.now();
          await this.tick(runId);
        }
        await this.idle();
      }
    } catch (err) {
      if (err instanceof Killed) return;
      throw err;
    }
  }

  private idle(): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(done, this.pollMs);
      const self = this;
      function done() {
        clearTimeout(t);
        self.wake = self.wake.filter((w) => w !== done);
        resolve();
      }
      this.wake.push(done);
    });
  }

  private notify() {
    const w = this.wake;
    this.wake = [];
    for (const f of w) f();
  }

  private async runJob(job: Job): Promise<void> {
    let lost = false;
    let checking: Promise<void> | undefined;
    const beat = setInterval(() => {
      if (this.killed || checking) return;
      checking = (async () => {
        try {
          if (!(await this.store.heartbeat(job.id, this.workerId, this.leaseMs))) lost = true;
          if (!lost) await this.refresh(job.runId);
        } catch {
          // Do not keep spending when we cannot establish ownership.
          lost = true;
        }
        if (lost) this.inFlight.get(job.id)?.controller.abort();
      })().finally(() => { checking = undefined; });
    }, Math.max(50, Math.min(250, this.leaseMs / 3)));
    try {
      for (;;) {
        if (lost) throw new LostLeaseError(job.id);
        if (this.draining) {
          await this.store.releaseJob(job.id, this.workerId, 0);
          return;
        }
        const state = await this.refresh(job.runId);
        if (state.status !== "running") {
          await this.store.finishJob(job.id, this.workerId, "cancelled");
          return;
        }
        if (isHeld(state, job.stepId) || state.steps[job.stepId]!.leafStatus === "done") {
          await this.store.finishJob(job.id, this.workerId, "cancelled");
          await this.tick(job.runId);
          return;
        }
        const outcome = await this.step(job, state);
        if (outcome === "continue") continue;
        this.guard();
        if (outcome === "wait") {
          await this.store.releaseJob(job.id, this.workerId, 200);
        } else {
          await this.store.finishJob(job.id, this.workerId, outcome === "blocked" ? "cancelled" : "done");
          await this.tick(job.runId);
        }
        return;
      }
    } catch (err) {
      if (err instanceof LostLeaseError || err instanceof Killed) return;
      throw err;
    } finally {
      clearInterval(beat);
      await checking;
    }
  }

  // Take one action for a leaf. Returns whether the job should keep going.
  private async step(job: Job, state: RunState): Promise<"continue" | "finished" | "wait" | "blocked"> {
    const stepId = job.stepId;
    const action = nextAction(state, stepId);
    const spec = state.steps[stepId]!.spec;

    switch (action.kind) {
      case "none":
        return "finished";

      case "settle-interrupted":
        // We can't know whether an interrupted call was billed, so its whole
        // worst-case reservation counts as spent.
        await this.locked(
          job.runId,
          (s) => ({
            events: action.callIds.map((callId) => ({
              type: "call.failed" as const,
              callId,
              error: INTERRUPTED,
              costNanos: s.calls[callId]!.reservedNanos,
              costKnown: false,
            })),
          }),
          job,
        );
        return "continue";

      case "start-attempt": {
        const versions: Record<string, string> = {};
        for (const input of inputIds(state, stepId)) versions[input] = versionOf(state, input);
        await this.locked(
          job.runId,
          () => ({
            events: [
              {
                type: "attempt.started",
                stepId,
                attemptId: `${stepId}#${action.n}`,
                n: action.n,
                role: action.role.name,
                model: action.model,
                reason: action.reason,
                notes: action.notes,
                inputVersions: versions,
              },
            ],
          }),
          job,
        );
        return "continue";
      }

      case "do": {
        const a = action.attempt;
        const step = state.steps[stepId]!;
        const previous = epochAttempts(state, step).filter((x) => x.id !== a.id).pop();
        // A skipped step has nothing to pass on.
        const inputs = Object.keys(a.inputVersions).filter((id) => !state.steps[id]!.skipped).map((id) => ({
          stepId: id,
          title: state.steps[id]!.spec.title,
          output: outputOf(state, id),
        }));
        const msgOpts: Parameters<typeof doMessages>[0] = { role: action.role, goal: state.goal, step: spec, inputs, notes: a.notes };
        // A review's notes refer to the previous draft, so show it. After a
        // cut-off or malformed reply, start clean instead.
        if (a.notes.length && previous?.output && (a.reason === "check" || a.reason === "critique")) msgOpts.previousOutput = previous.output;
        // Each time a reply ran out of room, double the room.
        const lengthRetries = epochAttempts(state, step).filter((x) => x.rejected?.reason === "length").length;
        const baseTokens = spec.maxTokens ?? action.role.settings.maxTokens ?? DEFAULT_DO_TOKENS;
        const call: PlannedCall = {
          purpose: "do",
          role: action.role,
          model: a.model,
          messages: doMessages(msgOpts),
          maxTokens: Math.min(64_000, baseTokens * 2 ** lengthRetries),
        };
        const result = await this.callModels(job, a, [call]);
        if (result.kind !== "done") return result.kind;
        const r = result.results[0]!;
        if (!r.ok) {
          if (!r.retryable) {
            await this.locked(job.runId, () => ({ events: [{ type: "step.failed", stepId, error: r.error }] }), job);
            return "finished";
          }
          if (!r.stopped) await sleep(this.retryBackoffMs * a.callIds.length);
          return "continue";
        }
        const out: EventBody = { type: "attempt.output", attemptId: a.id, output: r.text };
        if (r.truncated) out.truncated = true;
        if (!r.text.trim() && !r.truncated) out.formatError = "the model replied with nothing";
        else if (spec.output === "list") {
          try {
            out.items = parseList(r.text);
          } catch (err) {
            out.formatError = `expected a JSON list of strings: ${(err as Error).message}`;
          }
        }
        await this.locked(job.runId, () => ({ events: [out] }), job);
        return "continue";
      }

      case "review": {
        const a = action.attempt;
        const output = a.output ?? "";
        const build = action.purpose === "check" ? checkMessages : critiqueMessages;
        const messages = build({ role: action.role, goal: state.goal, step: spec, output });
        const calls: PlannedCall[] = modelsOf(action.role.models).map((model) => ({
          purpose: action.purpose,
          role: action.role,
          model,
          messages,
          maxTokens: action.role.settings.maxTokens ?? DEFAULT_REVIEW_TOKENS,
        }));
        const result = await this.callModels(job, a, calls);
        if (result.kind !== "done") return result.kind;
        // A review cut short by a pause isn't a verdict; it runs again on resume.
        if (result.results.some((r) => !r.ok && r.stopped)) return "continue";
        const votes: Vote[] = result.results.map((r, i) => {
          const model = calls[i]!.model;
          if (!r.ok) return { model, verdict: "abstain", notes: [`call failed: ${r.error}`] };
          return action.purpose === "check" ? parseVerdict(model, r.text) : parseObjections(model, r.text);
        });
        const { verdict, notes } = tally(votes);
        await this.locked(
          job.runId,
          () => ({
            events: [{ type: "review.decided", attemptId: a.id, purpose: action.purpose, role: action.role.name, verdict, notes, votes }],
          }),
          job,
        );
        return "continue";
      }

      case "reject":
        await this.locked(
          job.runId,
          () => ({ events: [{ type: "attempt.rejected", attemptId: action.attempt.id, reason: action.reason, notes: action.notes }] }),
          job,
        );
        return "continue";

      case "accept": {
        const done: EventBody = { type: "step.done", stepId, attemptId: action.attempt.id };
        if (action.warning) done.warning = action.warning;
        await this.locked(job.runId, () => ({ events: [done] }), job);
        return "finished";
      }

      case "fail":
        await this.locked(job.runId, () => ({ events: [{ type: "step.failed", stepId, error: action.error }] }), job);
        return "finished";
    }
  }

  // Reserve the worst case for every call under the cap, make the calls in
  // parallel, then reconcile each reservation to what the call really cost.
  private async callModels(
    job: Job,
    attempt: AttemptState,
    calls: PlannedCall[],
  ): Promise<
    | { kind: "wait" | "blocked" }
    | { kind: "done"; results: ({ ok: true; text: string; truncated: boolean } | { ok: false; error: string; retryable: boolean; stopped?: boolean })[] }
  > {
    const gateway = this.gatewayFor(this.cache.get(job.runId)!.owner);
    const prices = await Promise.all(calls.map((c) => gateway.price(c.model)));
    if (this.draining) return { kind: "wait" };
    const amounts = calls.map((c, i) => worstCase(prices[i]!, c.messages, c.maxTokens));
    const total = amounts.reduce((a, b) => a + b, 0);
    const base = attempt.callIds.length;
    const callIds = calls.map((c, i) => `${attempt.id}/${c.purpose}${base + i + 1}`);

    const { result: decision } = await this.locked<"ok" | "wait" | "blocked">(
      job.runId,
      (s) => {
        if (this.draining || s.status !== "running" || isHeld(s, job.stepId) || s.steps[job.stepId]?.leafStatus === "done") {
          return { events: [], result: "wait" };
        }
        const d = decide({ cap: s.cap, spentNanos: s.spentNanos, reservedNanos: s.reservedNanos }, total);
        if (d.kind === "wait") return { events: [], result: "wait" };
        if (d.kind === "blocked") {
          return {
            events: [{ type: "step.blocked", stepId: job.stepId, neededNanos: total, availableNanos: d.availableNanos }],
            result: "blocked",
          };
        }
        return {
          events: calls.map((c, i) => ({
            type: "call.reserved" as const,
            callId: callIds[i]!,
            stepId: job.stepId,
            attemptId: attempt.id,
            purpose: c.purpose,
            role: c.role.name,
            model: c.model,
            messages: c.messages,
            maxTokens: c.maxTokens,
            reservedNanos: amounts[i]!,
          })),
          result: "ok",
        };
      },
      job,
    );
    if (decision !== "ok") return { kind: decision! };

    const controller = new AbortController();
    this.inFlight.set(job.id, { runId: job.runId, stepId: job.stepId, controller });
    const current = this.cache.get(job.runId)!;
    if (this.draining || isHeld(current, job.stepId) || current.steps[job.stepId]?.leafStatus === "done") controller.abort();
    const settled = await Promise.all(
      calls.map(async (c, i) => {
        const started = Date.now();
        try {
          controller.signal.throwIfAborted();
          const res = await gateway.complete(
            {
            model: c.model,
            messages: c.messages,
            maxTokens: c.maxTokens,
            settings: c.role.settings,
            meta: { purpose: c.purpose, stepId: job.stepId, output: this.cache.get(job.runId)!.steps[job.stepId]!.spec.output },
            },
            controller.signal,
          );
          const event: EventBody = {
            type: "call.finished",
            callId: callIds[i]!,
            output: res.text,
            usage: res.usage,
            costNanos: res.costNanos ?? costOf(prices[i]!, res.usage.promptTokens, res.usage.completionTokens),
            costSource: res.costNanos !== undefined ? "gateway" : "computed",
            ms: Date.now() - started,
          };
          return { event, result: { ok: true as const, text: res.text, truncated: res.truncated === true } };
        } catch (err) {
          if (err instanceof Killed) throw err;
          // Stopped because the step was paused or skipped. It may still
          // have been billed, so it counts at its worst case.
          if (controller.signal.aborted) {
            const event: EventBody = { type: "call.failed", callId: callIds[i]!, error: STOPPED, costNanos: amounts[i]!, costKnown: false };
            return { event, result: { ok: false as const, error: STOPPED, retryable: true, stopped: true } };
          }
          const error = redact(err instanceof Error ? err.message : String(err));
          const retryable = err instanceof GatewayError ? err.retryable : true;
          const event: EventBody = { type: "call.failed", callId: callIds[i]!, error, costNanos: 0, costKnown: true };
          return { event, result: { ok: false as const, error, retryable } };
        }
      }),
    );
    this.inFlight.delete(job.id);
    await this.locked(job.runId, () => ({ events: settled.map((x) => x.event) }), job);
    return { kind: "done", results: settled.map((x) => x.result) };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
