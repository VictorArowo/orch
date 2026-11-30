import type { AttemptReason, ChatMessage, Drafted, Purpose, RunEvent, StepPatch, Usage, Vote } from "./events.ts";
import type { Nanos } from "./money.ts";
import type { Panel } from "./panel.ts";
import type { Limits, StepSpec } from "./tree.ts";

export type RunStatus = "ready" | "running" | "paused" | "done" | "stopped";
export type StepStatus = "pending" | "running" | "held" | "blocked" | "done" | "failed";

export interface CallState {
  id: string;
  stepId: string;
  attemptId: string;
  purpose: Purpose;
  role: string;
  model: string;
  messages: ChatMessage[];
  maxTokens: number;
  reservedNanos: Nanos;
  status: "open" | "finished" | "failed";
  output?: string;
  usage?: Usage;
  costNanos: Nanos;
  costKnown: boolean;
  error?: string;
  ms?: number;
}

export interface ReviewState {
  purpose: "check" | "critique";
  role: string;
  verdict: "pass" | "revise";
  notes: string[];
  votes: Vote[];
}

export interface AttemptState {
  id: string;
  stepId: string;
  n: number;
  role: string;
  model: string;
  reason: AttemptReason;
  notes: string[];
  inputVersions: Record<string, string>;
  callIds: string[];
  output?: string;
  items?: string[];
  formatError?: string;
  truncated?: boolean;
  reviews: ReviewState[];
  status: "running" | "rejected" | "accepted";
  rejected?: { reason: "check" | "critique" | "format" | "length"; notes: string[] };
}

export interface StepState {
  id: string;
  spec: StepSpec;
  parentId?: string;
  childIds: string[];
  depth: number;
  // Leaf bookkeeping. A re-run starts a new epoch: older attempts are kept for
  // comparison but no longer count towards retries.
  leafStatus: "pending" | "running" | "done" | "failed";
  attemptIds: string[];
  epochStart: number;
  acceptedAttemptId?: string;
  modelOverride?: string;
  warning?: string;
  error?: string;
  blocked?: { neededNanos: Nanos; availableNanos: Nanos };
  // Paused by the user, with everything under it.
  held?: boolean;
  // Counted as done with no output.
  skipped?: boolean;
  // How many times it has been edited mid-run.
  edits?: number;
  // For parallel steps that fan out over another step's output.
  expanded: boolean;
  expansions?: number;
  expandedFromVersion?: string;
  retiredCostNanos?: Nanos;
}

export interface RunState {
  runId: string;
  goal: string;
  status: RunStatus;
  reason?: string;
  neededNanos?: Nanos;
  cap: Nanos;
  limits: Limits;
  concurrency: number;
  panel: Panel;
  gateway: string;
  owner?: string;
  rootId: string;
  steps: Record<string, StepState>;
  order: string[];
  attempts: Record<string, AttemptState>;
  calls: Record<string, CallState>;
  spentNanos: Nanos;
  reservedNanos: Nanos;
  drafted?: Drafted;
  lastSeq: number;
  createdAt: string;
  updatedAt: string;
}

export function emptyState(runId: string): RunState {
  return {
    runId,
    goal: "",
    status: "ready",
    cap: 0,
    limits: { maxDepth: 0, maxFanOut: 0, maxSteps: 0 },
    concurrency: 1,
    panel: { name: "", roles: [] },
    gateway: "",
    rootId: "",
    steps: {},
    order: [],
    attempts: {},
    calls: {},
    spentNanos: 0,
    reservedNanos: 0,
    lastSeq: 0,
    createdAt: "",
    updatedAt: "",
  };
}

function addStep(state: RunState, spec: StepSpec, parentId: string | undefined, depth: number) {
  const step: StepState = {
    id: spec.id,
    spec,
    childIds: spec.children.map((c) => c.id),
    depth,
    leafStatus: "pending",
    attemptIds: [],
    epochStart: 0,
    expanded: !spec.itemsFrom,
  };
  if (parentId !== undefined) step.parentId = parentId;
  state.steps[spec.id] = step;
  state.order.push(spec.id);
  for (const c of spec.children) addStep(state, c, spec.id, depth + 1);
}

// A copy of a spec with an edit applied; the original stays as logged.
function patched(spec: StepSpec, patch: StepPatch): StepSpec {
  const out: Record<string, unknown> = { ...spec };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined) delete out[k];
    else out[k] = v;
  }
  return out as unknown as StepSpec;
}

function mustStep(state: RunState, id: string): StepState {
  const s = state.steps[id];
  if (!s) throw new Error(`event refers to unknown step "${id}"`);
  return s;
}

function mustAttempt(state: RunState, id: string): AttemptState {
  const a = state.attempts[id];
  if (!a) throw new Error(`event refers to unknown attempt "${id}"`);
  return a;
}

function mustCall(state: RunState, id: string): CallState {
  const c = state.calls[id];
  if (!c) throw new Error(`event refers to unknown call "${id}"`);
  return c;
}

// Fold one event into the state. Mutates and returns `state`.
export function apply(state: RunState, e: RunEvent): RunState {
  if (e.seq !== state.lastSeq + 1) throw new Error(`event ${e.seq} applied after ${state.lastSeq}`);
  state.lastSeq = e.seq;
  state.updatedAt = e.at;
  switch (e.type) {
    case "run.created":
      state.goal = e.goal;
      state.panel = e.panel;
      state.cap = e.cap;
      state.limits = e.limits;
      state.concurrency = e.concurrency;
      state.gateway = e.gateway;
      if (e.owner) state.owner = e.owner;
      state.rootId = e.root.id;
      state.createdAt = e.at;
      addStep(state, e.root, undefined, 1);
      break;
    case "run.drafted":
      state.drafted = { model: e.model, costNanos: e.costNanos, attempts: e.attempts, repairs: e.repairs };
      state.spentNanos += e.costNanos;
      break;
    case "run.started":
      state.status = "running";
      break;
    case "run.paused":
      state.status = "paused";
      state.reason = e.reason;
      if (e.neededNanos !== undefined) state.neededNanos = e.neededNanos;
      break;
    case "run.resumed":
      state.status = "running";
      delete state.reason;
      delete state.neededNanos;
      if (e.cap !== undefined) state.cap = e.cap;
      for (const s of Object.values(state.steps)) delete s.blocked;
      break;
    case "run.done":
      state.status = "done";
      delete state.reason;
      break;
    case "run.stopped":
      state.status = "stopped";
      state.reason = e.reason;
      break;
    case "step.expanded": {
      const step = mustStep(state, e.stepId);
      step.expanded = true;
      step.expansions = (step.expansions ?? 0) + 1;
      if (step.spec.itemsFrom) step.expandedFromVersion = versionOf(state, step.spec.itemsFrom);
      step.childIds = e.children.map((c) => c.id);
      for (const c of e.children) addStep(state, c, step.id, step.depth + 1);
      break;
    }
    case "step.reset": {
      const step = mustStep(state, e.stepId);
      step.retiredCostNanos = stepCost(state, step.id);
      const removed = new Set<string>();
      const retire = (id: string) => {
        for (const child of mustStep(state, id).childIds) retire(child);
        removed.add(id);
        delete state.steps[id];
      };
      step.childIds.forEach(retire);
      state.order = state.order.filter((id) => !removed.has(id));
      step.childIds = [];
      step.expanded = false;
      delete step.expandedFromVersion;
      break;
    }
    case "attempt.started": {
      const step = mustStep(state, e.stepId);
      state.attempts[e.attemptId] = {
        id: e.attemptId,
        stepId: e.stepId,
        n: e.n,
        role: e.role,
        model: e.model,
        reason: e.reason,
        notes: e.notes,
        inputVersions: e.inputVersions,
        callIds: [],
        reviews: [],
        status: "running",
      };
      step.attemptIds.push(e.attemptId);
      step.leafStatus = "running";
      delete step.blocked;
      break;
    }
    case "call.reserved": {
      state.calls[e.callId] = {
        id: e.callId,
        stepId: e.stepId,
        attemptId: e.attemptId,
        purpose: e.purpose,
        role: e.role,
        model: e.model,
        messages: e.messages,
        maxTokens: e.maxTokens,
        reservedNanos: e.reservedNanos,
        status: "open",
        costNanos: 0,
        costKnown: false,
      };
      mustAttempt(state, e.attemptId).callIds.push(e.callId);
      state.reservedNanos += e.reservedNanos;
      break;
    }
    case "call.finished": {
      const call = mustCall(state, e.callId);
      call.status = "finished";
      call.output = e.output;
      call.usage = e.usage;
      call.costNanos = e.costNanos;
      call.costKnown = true;
      call.ms = e.ms;
      state.reservedNanos -= call.reservedNanos;
      state.spentNanos += e.costNanos;
      break;
    }
    case "call.failed": {
      const call = mustCall(state, e.callId);
      call.status = "failed";
      call.error = e.error;
      call.costNanos = e.costNanos;
      call.costKnown = e.costKnown;
      state.reservedNanos -= call.reservedNanos;
      state.spentNanos += e.costNanos;
      break;
    }
    case "attempt.output": {
      const a = mustAttempt(state, e.attemptId);
      a.output = e.output;
      if (e.items) a.items = e.items;
      if (e.formatError) a.formatError = e.formatError;
      if (e.truncated) a.truncated = true;
      break;
    }
    case "review.decided":
      mustAttempt(state, e.attemptId).reviews.push({
        purpose: e.purpose,
        role: e.role,
        verdict: e.verdict,
        notes: e.notes,
        votes: e.votes,
      });
      break;
    case "attempt.rejected": {
      const a = mustAttempt(state, e.attemptId);
      a.status = "rejected";
      a.rejected = { reason: e.reason, notes: e.notes };
      break;
    }
    case "step.done": {
      const step = mustStep(state, e.stepId);
      step.leafStatus = "done";
      step.acceptedAttemptId = e.attemptId;
      mustAttempt(state, e.attemptId).status = "accepted";
      if (e.warning) step.warning = e.warning;
      break;
    }
    case "step.failed": {
      const step = mustStep(state, e.stepId);
      step.leafStatus = "failed";
      step.error = e.error;
      break;
    }
    case "step.blocked":
      mustStep(state, e.stepId).blocked = { neededNanos: e.neededNanos, availableNanos: e.availableNanos };
      break;
    case "step.held":
      mustStep(state, e.stepId).held = true;
      break;
    case "step.released":
      delete mustStep(state, e.stepId).held;
      break;
    case "step.edited": {
      const step = mustStep(state, e.stepId);
      if (e.template) {
        if (!step.spec.template) throw new Error(`"${e.stepId}" has no template`);
        step.spec = { ...step.spec, template: patched(step.spec.template, e.patch) };
      } else {
        step.spec = patched(step.spec, e.patch);
      }
      step.edits = (step.edits ?? 0) + 1;
      break;
    }
    case "step.skipped": {
      const step = mustStep(state, e.stepId);
      step.leafStatus = "done";
      step.skipped = true;
      delete step.acceptedAttemptId;
      delete step.blocked;
      delete step.error;
      break;
    }
    case "step.rerun": {
      const step = mustStep(state, e.stepId);
      step.epochStart = step.attemptIds.length;
      step.leafStatus = "pending";
      delete step.skipped;
      delete step.acceptedAttemptId;
      delete step.warning;
      delete step.error;
      delete step.blocked;
      if (e.model) step.modelOverride = e.model;
      else delete step.modelOverride;
      break;
    }
  }
  return state;
}

export function fold(runId: string, events: RunEvent[]): RunState {
  const state = emptyState(runId);
  for (const e of events) apply(state, e);
  return state;
}

// ---- Derived views ----

export function isLeaf(step: StepState): boolean {
  return step.spec.mode === "leaf";
}

export function children(state: RunState, id: string): StepState[] {
  return state.steps[id]!.childIds.map((c) => state.steps[c]!);
}

export function epochAttempts(state: RunState, step: StepState): AttemptState[] {
  return step.attemptIds.slice(step.epochStart).map((a) => state.attempts[a]!);
}

// Held by the user, directly or through a box it sits in.
export function isHeld(state: RunState, id: string): boolean {
  for (let cur: StepState | undefined = state.steps[id]; cur; cur = cur.parentId !== undefined ? state.steps[cur.parentId] : undefined) {
    if (cur.held) return true;
  }
  return false;
}

export function stepStatus(state: RunState, id: string): StepStatus {
  const step = state.steps[id]!;
  if (isLeaf(step)) {
    if (step.leafStatus === "pending" || step.leafStatus === "running") {
      if (isHeld(state, id)) return "held";
      if (step.blocked) return "blocked";
    }
    return step.leafStatus;
  }
  if (!step.expanded) return isHeld(state, id) ? "held" : "pending";
  const kids = step.childIds.map((c) => stepStatus(state, c));
  if (kids.every((k) => k === "done")) return "done";
  if (kids.some((k) => k === "failed")) return "failed";
  if (kids.some((k) => k === "running")) return "running";
  if (kids.some((k) => k === "held")) return "held";
  if (kids.some((k) => k === "done")) return "running";
  if (kids.some((k) => k === "blocked")) return "blocked";
  return "pending";
}

// Steps that read changed output, including fan-out boxes that read a list.
// Boxes must be included even when their old list made no branches.
export function dependentsOf(state: RunState, ids: string[]): string[] {
  const changed = new Set<string>();
  const addSubtree = (id: string) => {
    changed.add(id);
    for (const c of state.steps[id]?.childIds ?? []) addSubtree(c);
  };
  for (const id of ids) addSubtree(id);
  // Boxes count as changed when anything inside them did.
  const markAncestors = () => {
    for (const id of [...changed]) {
      for (let p = state.steps[id]?.parentId; p !== undefined; p = state.steps[p]?.parentId) changed.add(p);
    }
  };
  markAncestors();
  const out: string[] = [];
  const fanouts = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const id of state.order) {
      const step = state.steps[id]!;
      if (step.spec.itemsFrom && changed.has(step.spec.itemsFrom) && !fanouts.has(id)) {
        fanouts.add(id);
        out.push(id);
        const collect = (child: string) => {
          if (isLeaf(state.steps[child]!) && !changed.has(child)) out.push(child);
          state.steps[child]!.childIds.forEach(collect);
        };
        step.childIds.forEach(collect);
        addSubtree(id);
        markAncestors();
        grew = true;
      }
      if (!isLeaf(step) || changed.has(id)) continue;
      if (inputIds(state, id).some((i) => changed.has(i))) {
        changed.add(id);
        out.push(id);
        markAncestors();
        grew = true;
      }
    }
  }
  return out;
}

// Steps whose output this step reads.
export function inputIds(state: RunState, id: string): string[] {
  const step = state.steps[id]!;
  if (step.spec.inputs) return step.spec.inputs;
  if (step.parentId === undefined) return [];
  const parent = state.steps[step.parentId]!;
  const idx = parent.childIds.indexOf(id);
  if (parent.spec.mode === "sequence" && idx > 0) return [parent.childIds[idx - 1]!];
  return inputIds(state, parent.id);
}

// Steps that must be done before this one can start: its inputs, and for it
// and each ancestor sitting in a sequence, the previous sibling.
export function blockers(state: RunState, id: string): string[] {
  const out = new Set<string>(inputIds(state, id));
  let cur: StepState | undefined = state.steps[id];
  while (cur && cur.parentId !== undefined) {
    const parent: StepState = state.steps[cur.parentId]!;
    for (const i of cur.spec.inputs ?? []) out.add(i);
    const idx = parent.childIds.indexOf(cur.id);
    if (parent.spec.mode === "sequence" && idx > 0) out.add(parent.childIds[idx - 1]!);
    if (parent.spec.itemsFrom) out.add(parent.spec.itemsFrom);
    cur = parent;
  }
  return [...out];
}

function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

// A version names the exact output a step currently provides: the accepted
// attempt for a leaf, and a hash of its children's versions for a composite.
export function versionOf(state: RunState, id: string): string {
  const step = state.steps[id];
  if (!step) return "";
  if (isLeaf(step)) return step.acceptedAttemptId ?? "";
  // Preserve the version format of existing logs for their first expansion.
  const generation = (step.expansions ?? 0) > 1 ? `generation=${step.expansions};` : "";
  return "v" + fnv1a(generation + step.childIds.map((c) => `${c}=${versionOf(state, c)}`).join(";"));
}

export function needsExpansion(state: RunState, id: string): boolean {
  const step = state.steps[id]!;
  return !!step.spec.itemsFrom && step.expanded && step.expandedFromVersion !== versionOf(state, step.spec.itemsFrom);
}

// A done step is stale when an input it read has since changed, or is stale itself.
export function isStale(state: RunState, id: string, memo = new Map<string, boolean>()): boolean {
  const cached = memo.get(id);
  if (cached !== undefined) return cached;
  memo.set(id, false);
  const step = state.steps[id];
  if (!step) { memo.set(id, true); return true; }
  let stale = false;
  // A branch still belongs to its original list even when its explicit
  // inputs don't include that list. Empty fan-outs can be stale too.
  for (let cur: StepState | undefined = step; cur; cur = cur.parentId ? state.steps[cur.parentId] : undefined) {
    if (cur.spec.itemsFrom && cur.expanded && (needsExpansion(state, cur.id) || isStale(state, cur.spec.itemsFrom, memo))) {
      stale = true;
      break;
    }
  }
  if (isLeaf(step)) {
    const accepted = step.acceptedAttemptId ? state.attempts[step.acceptedAttemptId] : undefined;
    if (accepted) {
      for (const [input, version] of Object.entries(accepted.inputVersions)) {
        if (versionOf(state, input) !== version || isStale(state, input, memo)) {
          stale = true;
          break;
        }
      }
    }
  } else {
    stale ||= step.childIds.some((c) => isStale(state, c, memo));
  }
  memo.set(id, stale);
  return stale;
}

// Rebuild a stale list's box once, rather than asking to rerun its retired
// leaves individually. This also exposes a stale fan-out with zero children.
export function staleRerunTargets(state: RunState): string[] {
  const targets: string[] = [];
  const visit = (id: string) => {
    const step = state.steps[id]!;
    if (needsExpansion(state, id)) { targets.push(id); return; }
    if (isLeaf(step) && stepStatus(state, id) === "done" && isStale(state, id)) targets.push(id);
    step.childIds.forEach(visit);
  };
  if (state.rootId) visit(state.rootId);
  return targets;
}

export function outputOf(state: RunState, id: string): string {
  const step = state.steps[id]!;
  if (isLeaf(step)) return step.acceptedAttemptId ? (state.attempts[step.acceptedAttemptId]!.output ?? "") : "";
  if (step.spec.mode === "sequence") {
    const last = step.childIds[step.childIds.length - 1];
    return last ? outputOf(state, last) : "";
  }
  return step.childIds.map((c) => `### ${state.steps[c]!.spec.title}\n\n${outputOf(state, c)}`).join("\n\n");
}

export function stepCost(state: RunState, id: string): Nanos {
  const step = state.steps[id]!;
  if (!isLeaf(step)) return step.childIds.reduce((sum, c) => sum + stepCost(state, c), step.retiredCostNanos ?? 0);
  let total = 0;
  for (const a of step.attemptIds) for (const c of state.attempts[a]!.callIds) total += state.calls[c]!.costNanos;
  return total;
}

// Step ids in tree order (depth first), including fan-out children.
export function treeOrder(state: RunState): string[] {
  const out: string[] = [];
  const visit = (id: string) => {
    out.push(id);
    for (const c of state.steps[id]!.childIds) visit(c);
  };
  if (state.rootId) visit(state.rootId);
  return out;
}

// Find a dependency cycle (a step that would wait on itself), if any.
export function findCycle(state: RunState): string[] | null {
  const waitsFor = (id: string): string[] => {
    const step = state.steps[id]!;
    if (isLeaf(step)) return blockers(state, id);
    return [...step.childIds, ...(step.spec.itemsFrom ? [step.spec.itemsFrom] : [])];
  };
  const color = new Map<string, 1 | 2>();
  const path: string[] = [];
  const visit = (id: string): string[] | null => {
    if (color.get(id) === 2) return null;
    if (color.get(id) === 1) return [...path.slice(path.indexOf(id)), id];
    color.set(id, 1);
    path.push(id);
    for (const next of waitsFor(id)) {
      const found = visit(next);
      if (found) return found;
    }
    path.pop();
    color.set(id, 2);
    return null;
  };
  for (const id of state.order) {
    const found = visit(id);
    if (found) return found;
  }
  return null;
}
