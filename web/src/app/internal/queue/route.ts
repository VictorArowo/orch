import { queuedRunHandler } from "../../../../../src/server/vercel-queue.ts";

export const runtime = "nodejs";
export const maxDuration = 300;
export const POST = queuedRunHandler;
