"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { RecordingSummary } from "orch/src/core/recording.ts";
import { formatUsd } from "orch/src/core/money.ts";
import { get } from "@/lib/api";
import { Button, ErrorNote } from "@/components/ui";

export default function DemosPage() {
  const [demos, setDemos] = useState<RecordingSummary[]>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setError(undefined);
    get<RecordingSummary[]>("/api/demos").then((r) => { if (current) setDemos(r); }, (e: Error) => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [attempt]);
  return (
    <div className="scroll-thin h-full overflow-y-auto">
      <div className="mx-auto flex max-w-4xl flex-col gap-6 px-6 pt-12 pb-24">
        <h1 className="text-[26px] font-bold tracking-[-0.02em]">Recorded demos</h1>
        <p className="max-w-2xl text-[16px] leading-relaxed text-ink-soft">Watch a plan unfold, follow the reviews, and inspect what each step cost. No account or API key needed; replay spends nothing.</p>
        {error ? <><ErrorNote>{error}</ErrorNote><Button className="self-start" onClick={() => setAttempt((n) => n + 1)}>Try again</Button></> : !demos && <p role="status">Loading demos…</p>}
        {demos?.length === 0 && <p className="text-[15px] text-ink-soft">No recordings have been published yet. <Link href="/" className="text-blue underline">Back to orch</Link>.</p>}
        <ul className="flex flex-col">
          {demos?.map((d) => <li key={d.id}>
            <Link href={`/demos/${d.id}`} className="group flex flex-col gap-2 border-b border-rule py-5">
              <span className="text-[18px] font-semibold group-hover:underline">{d.title}</span>
              <span className="flex flex-wrap gap-x-5 gap-y-1 text-[14px] text-ink-soft">
                <span>{d.panel} panel</span><span className="tnum">{formatUsd(d.spentNanos)}</span>
                {d.gateway === "mock" && <span>Mock recording · simulated outputs and costs</span>}
                <span className="text-blue">Watch replay</span>
              </span>
            </Link>
          </li>)}
        </ul>
      </div>
    </div>
  );
}
