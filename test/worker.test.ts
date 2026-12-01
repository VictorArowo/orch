import pg from "pg";
import { randomBytes } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { usdToNanos } from "../src/core/money.ts";
import { Engine } from "../src/engine/engine.ts";
import type { Gateway } from "../src/gateway/gateway.ts";
import { MockGateway } from "../src/gateway/mock.ts";
import { startRunner } from "../src/server/runtime.ts";
import { openStore } from "../src/store/open.ts";
import { deferred, panel, tree } from "./helpers.ts";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanups.reverse()) await close(); cleanups.length = 0; });

async function setup() {
  let target = "memory:";
  if (process.env.ORCH_TEST_DATABASE_URL) {
    const url = new URL(process.env.ORCH_TEST_DATABASE_URL);
    const schema = `worker_test_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: url.toString() });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    cleanups.push(async () => { await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
    url.searchParams.set("options", `-c search_path=${schema}`);
    target = url.toString();
  }
  const store = await openStore(target);
  cleanups.push(() => store.close());
  // In Postgres mode the API and worker use separate connection pools.
  const workerStore = target === "memory:" ? store : await openStore(target);
  if (workerStore !== store) cleanups.push(() => workerStore.close());
  const mock = new MockGateway({ checkReviseRate: 0 });
  const gateway: Gateway = { name: "openrouter", price: (m) => mock.price(m), complete: (r, s) => mock.complete(r, s) };
  const api = new Engine({ store, gateway });
  const create = async (owner: string | undefined = "account") => api.createRun({ tree: tree({ id: "s", role: "worker" }), panel, capNanos: usdToNanos(1), concurrency: 1, owner });
  const hanging = () => {
    const started = deferred();
    const aborted = deferred();
    const slow = new MockGateway({ latency: 60_000 });
    const worker = new Engine({ store: workerStore, gateway: {
      ...gateway,
      complete: (r, signal) => {
        signal!.addEventListener("abort", () => aborted.resolve(), { once: true });
        started.resolve();
        return slow.complete(r, signal);
      },
    } });
    return { worker, started: started.promise, aborted: aborted.promise };
  };
  return { store, api, create, gateway, hanging };
}

it("finds old runnable account runs beyond the history page, but leaves manual pauses and CLI runs alone", async () => {
  const { store, api, create } = await setup();
  const old = await create();
  await api.start(old);
  const stoppedService = await create();
  await api.start(stoppedService);
  await api.pause(stoppedService, "the engine service stopped");
  const paused = await create();
  await api.start(paused);
  await api.pause(paused, "user paused");
  const cli = await create("");
  await api.start(cli);
  for (let i = 0; i < 55; i++) await create();
  expect((await store.listRuns()).map((r) => r.runId)).not.toContain(old);
  expect(await store.runnableRuns()).toEqual([old, stoppedService]);
  // A pause racing discovery must remain paused.
  await api.resume(stoppedService);
  await api.pause(stoppedService, "user paused");
  await api.recoverServicePause(stoppedService);
  expect((await api.state(stoppedService)).reason).toBe("user paused");
});

it.each(["hold", "skip"] as const)("observes remote %s during a single in-flight call", async (action) => {
  const { store, api, create, hanging } = await setup();
  const id = await create();
  await api.start(id);
  const h = hanging();
  const driving = h.worker.drive(id);
  cleanups.push(async () => { h.worker.drain(); await driving; });
  await h.started;
  if (action === "hold") await api.hold(id, "s");
  else await api.skip(id, "s");
  await h.aborted;
  await driving;
  const state = await api.state(id);
  expect(state.status).toBe(action === "hold" ? "paused" : "done");
  expect(state.reservedNanos).toBe(0);
  expect(Object.values(state.calls)[0]).toMatchObject({ status: "failed", costKnown: false });
});

it("drains without globally pausing, settles costs and hands the job straight to a replacement", async () => {
  const { store, api, create, gateway, hanging } = await setup();
  const id = await create();
  await api.start(id);
  const h = hanging();
  const runner = await startRunner(store, h.worker, 10);
  cleanups.push(() => runner.close());
  await h.started;
  const before = await api.state(id);
  const reserved = before.reservedNanos;
  await runner.close();
  expect((await api.state(id)).status).toBe("running");
  expect((await api.state(id)).spentNanos).toBe(reserved);
  expect((await api.state(id)).reservedNanos).toBe(0);
  const replacement = new Engine({ store, gateway });
  const result = await replacement.drive(id);
  expect(result.status).toBe("done");
  expect(Object.keys(result.calls)).toHaveLength(2);
  expect((await store.readEvents(id)).some((e) => e.type === "run.paused")).toBe(false);
});

it("aborts a model call when account deletion removes its job lease", async () => {
  const { store, api, create, hanging } = await setup();
  const id = await create();
  await api.start(id);
  const h = hanging();
  const runner = await startRunner(store, h.worker, 10);
  cleanups.push(() => runner.close());
  await h.started;
  await store.sql.query("DELETE FROM runs WHERE id = $1", [id]);
  await h.aborted;
  await runner.close();
  expect(await store.readEvents(id)).toEqual([]);
});
