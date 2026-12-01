import type { Engine } from "../engine/engine.ts";
import type { SqlStore } from "../store/sql-store.ts";

export type PublishRun = (runId: string, idempotencyKey: string) => Promise<void>;

export async function dispatchPending(store: SqlStore, publish: PublishRun, runId?: string) {
  for (const pending of await store.pendingDispatch(runId)) {
    await publish(pending.runId, `start:${pending.runId}:${pending.seq}`);
    // If publication succeeds but this write fails, the same key is safe to
    // publish again. A newer resume must stay pending while we mark this one.
    await store.markDispatched(pending.runId, pending.seq);
  }
}

// A daily recovery sweep also covers messages that expired during a prolonged
// outage or quota pause. Duplicate deliveries are fenced by SQL job leases.
export async function recoverDispatch(store: SqlStore, publish: PublishRun, day = new Date().toISOString().slice(0, 10)) {
  await dispatchPending(store, publish);
  for (const runId of await store.runnableRuns()) await publish(runId, `recover:${day}:${runId}`);
}

export async function runSlice(
  store: SqlStore,
  engine: Engine,
  runId: string,
  opts: { yieldMs?: number; abortMs?: number } = {},
): Promise<boolean> {
  if (!(await store.ownerOf(runId))) return false;
  const state = await engine.state(runId);
  if (state.gateway !== "openrouter") return false;
  await engine.recoverServicePause(runId);
  if ((await engine.state(runId)).status !== "running") return false;
  // Finish the current call before yielding whenever possible. The hard
  // deadline leaves a minute for abort, cost reconciliation and queue handoff
  // inside Hobby's 300-second function duration.
  const yieldTimer = setTimeout(() => engine.yieldWork(), opts.yieldMs ?? 60_000);
  const abortTimer = setTimeout(() => engine.drain(), opts.abortMs ?? 240_000);
  try {
    const result = await engine.drive(runId);
    return result.status === "running";
  } catch (err) {
    if (await store.ownerOf(runId) === undefined) return false;
    throw err;
  } finally {
    clearTimeout(yieldTimer);
    clearTimeout(abortTimer);
    engine.drain();
  }
}

export async function consumeRun(
  store: SqlStore,
  engine: Engine,
  runId: string,
  messageId: string,
  publish: PublishRun,
  opts?: Parameters<typeof runSlice>[3],
) {
  if (await runSlice(store, engine, runId, opts)) {
    // The callback only acknowledges after handing off. A failed handoff
    // throws so Queues retries this message; repeated sends deduplicate.
    await publish(runId, `continue:${messageId}`);
  }
}
