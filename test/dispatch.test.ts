import { afterEach, expect, it } from "vitest";
import { Engine } from "../src/engine/engine.ts";
import { usdToNanos } from "../src/core/money.ts";
import { MockGateway } from "../src/gateway/mock.ts";
import { consumeRun, dispatchPending, recoverDispatch, runSlice } from "../src/server/dispatch.ts";
import { openStore } from "../src/store/open.ts";
import { panel, tree } from "./helpers.ts";

const stores: Awaited<ReturnType<typeof openStore>>[] = [];
afterEach(async () => { for (const s of stores.splice(0)) await s.close(); });

async function setup(latency = 0) {
  const store = await openStore("memory:");
  stores.push(store);
  const mock = new MockGateway({ latency, checkReviseRate: 0 });
  let aborted = false;
  const engine = () => new Engine({ store, gateway: {
    name: "openrouter",
    price: (m) => mock.price(m),
    complete: (req, signal) => {
      signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
      return mock.complete(req, signal);
    },
  } });
  const api = engine();
  const id = await api.createRun({ tree: tree({ id: "s", role: "worker" }), panel, capNanos: usdToNanos(1), owner: "owner", concurrency: 1 });
  return { store, id, api, engine, mock, aborted: () => aborted };
}

it("commits the wakeup with the run transition, rolling both back on failure", async () => {
  const { store, id, api } = await setup();
  await expect(store.withRunLock(id, 0, () => ({
    write: { events: [{ type: "run.started" }], enqueue: [null as unknown as string] }, result: null,
  }))).rejects.toThrow();
  expect(await store.pendingDispatch()).toEqual([]);
  expect((await api.state(id)).status).toBe("ready");
  await api.start(id);
  expect(await store.pendingDispatch()).toEqual([{ runId: id, seq: 2 }]);
});

it("retries failed publication with the same key and preserves a newer resume", async () => {
  const { store, id, api } = await setup();
  await api.start(id);
  const keys: string[] = [];
  await expect(dispatchPending(store, async (_id, key) => { keys.push(key); throw new Error("offline"); })).rejects.toThrow("offline");
  expect(await store.pendingDispatch()).toHaveLength(1);
  await dispatchPending(store, async (_id, key) => {
    keys.push(key);
    // Another request resumes while this send is awaiting the queue service.
    await api.pause(id, "user paused");
    await api.resume(id);
  });
  expect(keys[1]).toBe(keys[0]);
  expect(await store.pendingDispatch()).toHaveLength(1);
  await dispatchPending(store, async (_id, key) => { keys.push(key); });
  expect(keys[2]).not.toBe(keys[0]);
  expect(await store.pendingDispatch()).toEqual([]);
});

it("yields after the current call without aborting it, then completes in the next slice", async () => {
  const h = await setup(100);
  await h.api.start(h.id);
  expect(await runSlice(h.store, h.engine(), h.id, { yieldMs: 40, abortMs: 1_000 })).toBe(true);
  expect(h.aborted()).toBe(false);
  expect((await h.api.state(h.id)).reservedNanos).toBe(0);
  expect(await runSlice(h.store, h.engine(), h.id)).toBe(false);
  expect((await h.api.state(h.id)).status).toBe("done");
  expect(h.mock.callCount).toBe(1);
});

it("aborts at the hard deadline and retains uncertain spend before handoff", async () => {
  const h = await setup(60_000);
  await h.api.start(h.id);
  const published: string[] = [];
  await consumeRun(h.store, h.engine(), h.id, "message-1", async (_id, key) => { published.push(key); }, { yieldMs: 40, abortMs: 80 });
  expect(published).toEqual(["continue:message-1"]);
  expect(h.aborted()).toBe(true);
  const state = await h.api.state(h.id);
  expect(state.status).toBe("running");
  expect(state.spentNanos).toBeGreaterThan(0);
  expect(state.reservedNanos).toBe(0);
});

it("fails the callback if continuation publication fails, so the message is retried", async () => {
  const h = await setup(100);
  await h.api.start(h.id);
  await expect(consumeRun(h.store, h.engine(), h.id, "m", async () => { throw new Error("queue unavailable"); }, { yieldMs: 40 })).rejects.toThrow("queue unavailable");
  await consumeRun(h.store, h.engine(), h.id, "m", async () => { throw new Error("should finish without a send"); });
  expect((await h.api.state(h.id)).status).toBe("done");
  expect(h.mock.callCount).toBe(1);
});

it("recovers expired messages for running work without waking manual pauses", async () => {
  const h = await setup();
  await h.api.start(h.id);
  await dispatchPending(h.store, async () => {});
  const keys: string[] = [];
  await recoverDispatch(h.store, async (_id, key) => { keys.push(key); }, "2026-12-01");
  expect(keys).toEqual([`recover:2026-12-01:${h.id}`]);
  await h.api.pause(h.id, "user paused");
  keys.length = 0;
  await recoverDispatch(h.store, async (_id, key) => { keys.push(key); });
  expect(keys).toEqual([]);
  expect(await runSlice(h.store, h.engine(), h.id)).toBe(false);
});

it("ignores deliveries after account deletion", async () => {
  const h = await setup();
  await h.api.start(h.id);
  await h.store.sql.query("DELETE FROM runs WHERE id = $1", [h.id]);
  expect(await h.store.pendingDispatch()).toEqual([]);
  expect(await runSlice(h.store, h.engine(), h.id)).toBe(false);
  expect(h.mock.callCount).toBe(0);
});
