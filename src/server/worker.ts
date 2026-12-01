import { createServer } from "node:http";
import { runtime, startRunner, type RuntimeOptions } from "./runtime.ts";

export async function worker(opts: RuntimeOptions & { host: string; port: number }) {
  const { engine } = await runtime(opts);
  const runner = await startRunner(opts.store, engine);
  const health = createServer(async (req, res) => {
    if (req.method !== "GET" || req.url !== "/api/health") {
      res.writeHead(404).end();
      return;
    }
    try {
      await opts.store.sql.query("SELECT 1");
      const ok = runner.healthy();
      res.writeHead(ok ? 200 : 503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok }));
    } catch {
      res.writeHead(503).end();
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      health.once("error", reject);
      health.listen(opts.port, opts.host, resolve);
    });
  } catch (err) {
    await runner.close();
    throw err;
  }
  return {
    async close() {
      const closing = runner.close();
      health.closeAllConnections();
      await new Promise<void>((resolve) => health.close(() => resolve()));
      await closing;
    },
  };
}
