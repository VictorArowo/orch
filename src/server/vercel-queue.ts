import { QueueClient } from "@vercel/queue";
import { openStore } from "../store/open.ts";
import { loadMasterKeys } from "./crypto.ts";
import { consumeRun, recoverDispatch, type PublishRun } from "./dispatch.ts";
import { runtime } from "./runtime.ts";

const queue = new QueueClient({ region: "iad1" });

export const publishRun: PublishRun = async (runId, idempotencyKey) => {
  await queue.send("orch-runs", { runId }, { retentionSeconds: 604_800, idempotencyKey });
};

function databaseUrl() {
  const url = process.env.DATABASE_URL;
  if (!url || !/^postgres(ql)?:\/\//.test(url)) throw new Error("set DATABASE_URL for queued execution");
  return url;
}

export const queuedRunHandler = queue.handleCallback<{ runId: string }>(async (message, metadata) => {
  if (!message || typeof message.runId !== "string" || !/^[\w-]+$/.test(message.runId)) throw new Error("invalid run message");
  if (!process.env.ORCH_MASTER_KEY && !process.env.ORCH_MASTER_KEYS) throw new Error("set the production master key");
  const master = loadMasterKeys(process.env, "");
  const store = await openStore(databaseUrl());
  try {
    const { engine } = await runtime({ store, master });
    await consumeRun(store, engine, message.runId, metadata.messageId, publishRun);
    console.log(`queue processed ${message.runId}`);
  } finally {
    await store.close();
  }
}, { retry: (_err, metadata) => ({ afterSeconds: Math.min(300, 5 * 2 ** Math.min(metadata.deliveryCount, 6)) }) });

export async function recoverQueuedRuns() {
  const store = await openStore(databaseUrl());
  try {
    await recoverDispatch(store, publishRun);
  } finally {
    await store.close();
  }
}
