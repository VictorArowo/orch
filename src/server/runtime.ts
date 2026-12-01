import { Engine } from "../engine/engine.ts";
import { GatewayError, type Gateway } from "../gateway/gateway.ts";
import { OpenRouterGateway } from "../gateway/openrouter.ts";
import { redact } from "../gateway/redact.ts";
import type { SqlStore } from "../store/sql-store.ts";
import { AccountStore } from "./accounts.ts";
import type { MasterKeys } from "./crypto.ts";

export interface RuntimeOptions {
  store: SqlStore;
  master: MasterKeys;
  openRouter?: (key: () => Promise<string>) => Gateway;
}

export async function runtime(opts: RuntimeOptions) {
  const accounts = new AccountStore(opts.store.sql, opts.master);
  await accounts.init();
  const makeGateway = opts.openRouter ?? ((key: () => Promise<string>) => new OpenRouterGateway(key));
  const gatewayFor = (owner: string | undefined): Gateway => makeGateway(async () => {
    const key = owner ? await accounts.useKey(owner, "openrouter") : undefined;
    if (!key) throw new GatewayError("no OpenRouter key is connected to this account; add one in Settings", false);
    return key;
  });
  return { accounts, gatewayFor, engine: new Engine({ store: opts.store, gateway: gatewayFor }) };
}

// Discover durable work continuously. Multiple daemons can discover the same
// run: SQL job leases and run locks decide which worker does each step.
export async function startRunner(store: SqlStore, engine: Engine, pollMs = 1_000) {
  const driving = new Map<string, Promise<void>>();
  let stopped = false;
  let lastScan = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scanning: Promise<void>;
  const scan = async () => {
    try {
      for (const runId of await store.runnableRuns()) {
        if (stopped) break;
        if (driving.has(runId)) continue;
        const work = (async () => {
          await engine.recoverServicePause(runId);
          await engine.drive(runId);
        })().catch(async (err) => {
          // Account deletion removes the run and fences its jobs.
          if (await store.ownerOf(runId) !== undefined) console.error(`run ${runId}: ${redact(String(err))}`);
        }).catch((err) => console.error(redact(String(err))))
          .finally(() => driving.delete(runId));
        driving.set(runId, work);
      }
      lastScan = Date.now();
    } catch (err) {
      console.error(`worker scan: ${redact(String(err))}`);
    } finally {
      if (!stopped) timer = setTimeout(() => { scanning = scan(); }, pollMs);
    }
  };
  scanning = scan();
  await scanning;
  return {
    healthy: () => !stopped && Date.now() - lastScan < 30_000,
    async close() {
      stopped = true;
      clearTimeout(timer);
      engine.drain();
      await scanning;
      await Promise.allSettled(driving.values());
    },
  };
}
