import { recoverQueuedRuns } from "../../../../../src/server/vercel-queue.ts";

export const runtime = "nodejs";
export const maxDuration = 60;
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) return new Response("Unauthorized", { status: 401 });
  await recoverQueuedRuns();
  return Response.json({ ok: true });
}
