"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import type { RunEvent } from "orch/src/core/events.ts";
import { formatUsd } from "orch/src/core/money.ts";
import { isLeaf, stepStatus } from "orch/src/core/state.ts";
import { EVENT_LABELS, replayAt, replayDelay } from "orch/src/view/replay.ts";
import { viewOfRun } from "orch/src/view/view.ts";
import { get } from "@/lib/api";
import { Canvas } from "./Canvas";
import { cardsFor } from "./RunView";
import { RunInspector } from "./RunInspector";
import { ResultReader } from "./ResultReader";
import { Button, ErrorNote, inputClass, Status } from "./ui";

export function ReplayLoader({ url, backHref, backLabel }: { url: string; backHref: string; backLabel: string }) {
  const [events, setEvents] = useState<RunEvent[]>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setEvents(undefined);
    setError(undefined);
    get<{ events: RunEvent[] }>(url).then((r) => {
      if (!r.events.length) throw new Error("This recording has no events.");
      replayAt(r.events, r.events.length);
      if (current) setEvents(r.events);
    }).catch((e: Error) => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [url, attempt]);
  if (!events) return (
    <div className="flex flex-col items-start gap-4 p-6">
      <Link href={backHref} className="text-[14px] text-blue hover:underline">{backLabel}</Link>
      {error ? <><ErrorNote>{error}</ErrorNote><Button onClick={() => setAttempt((n) => n + 1)}>Try again</Button></> : <p role="status">Loading the recording…</p>}
    </div>
  );
  return <ReplayView key={url} events={events} backHref={backHref} backLabel={backLabel} />;
}

export function ReplayView({ events, backHref, backLabel }: { events: RunEvent[]; backHref: string; backLabel: string }) {
  const [position, setPosition] = useState(1);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [selected, setSelected] = useState<string>();
  const [reading, setReading] = useState(false);
  const { state, started, now } = useMemo(() => replayAt(events, position), [events, position]);
  const view = useMemo(() => viewOfRun(state), [state]);
  const cards = useMemo(() => cardsFor(state, view, started, now), [state, view, started, now]);
  const active = useMemo(() => new Set(Object.values(state.steps)
    .filter((s) => isLeaf(s) && stepStatus(state, s.id) === "running").map((s) => s.id)), [state]);
  const event = events[position - 1]!;
  const seconds = Math.max(0, Math.round((now - Date.parse(events[0]!.at)) / 1000));
  const stepId = "stepId" in event ? event.stepId : "attemptId" in event ? state.attempts[event.attemptId]?.stepId
    : "callId" in event ? state.calls[event.callId]?.stepId : undefined;
  const label = EVENT_LABELS[event.type] + (stepId ? `: ${state.steps[stepId]?.spec.title ?? stepId}` : "");

  useEffect(() => {
    if (!playing) return;
    if (position >= events.length) { setPlaying(false); return; }
    const timer = setTimeout(() => setPosition((n) => n + 1), replayDelay(event, events[position]!, speed));
    return () => clearTimeout(timer);
  }, [events, event, position, playing, speed]);

  function seek(next: number) {
    setPlaying(false);
    setPosition(Math.max(1, Math.min(events.length, next)));
  }

  return (
    <div className="scroll-thin flex h-full flex-col overflow-y-auto">
      <div className="flex shrink-0 flex-col gap-3 px-5 py-4">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[14px]">
          <Link href={backHref} className="text-blue hover:underline">{backLabel}</Link>
          <span className="text-ink-soft">Recorded run · playback makes no model calls</span>
          {state.gateway === "mock" && <span className="font-semibold text-red">Mock recording · simulated outputs and costs</span>}
        </div>
        <h1 className="text-[22px] font-bold leading-snug tracking-[-0.01em]">{state.goal}</h1>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[14px] text-ink-soft">
          <Status status={state.status} />
          <span className="tnum">{formatUsd(state.spentNanos)} spent of {formatUsd(state.cap)}
            {state.reservedNanos > 0 && ` (${formatUsd(state.reservedNanos)} reserved)`}</span>
          <span>Cast from {state.panel.name}</span>
          {state.status === "done" && <Button onClick={() => { setPlaying(false); setReading(true); }}>Read the result</Button>}
        </div>
        <div role="group" aria-label="Replay controls" className="flex flex-wrap items-center gap-2">
          <Button onClick={() => seek(1)} disabled={position === 1}>Start</Button>
          <Button onClick={() => seek(position - 1)} disabled={position === 1} aria-label="Previous event">Previous</Button>
          <Button tone="primary" onClick={() => {
            if (position === events.length) setPosition(1);
            setPlaying((p) => !p);
          }}>{playing ? "Pause replay" : position === events.length ? "Play again" : "Play"}</Button>
          <Button onClick={() => seek(position + 1)} disabled={position === events.length} aria-label="Next event">Next</Button>
          <Button onClick={() => seek(events.length)} disabled={position === events.length}>End</Button>
          <label className="ml-auto flex items-center gap-2 text-[14px]">
            Speed
            <select className={inputClass} value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
              {[0.5, 1, 2, 4].map((s) => <option key={s} value={s}>{s}×</option>)}
            </select>
          </label>
        </div>
        <input type="range" min={1} max={events.length} value={position} onChange={(e) => seek(Number(e.target.value))}
          aria-label="Replay position" aria-valuetext={`Event ${position} of ${events.length}: ${label}`}
          className="h-6 w-full cursor-pointer accent-blue" />
        <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 text-[13px] text-ink-soft">
          <span>{label}</span>
          <span className="tnum">Event {position} of {events.length} · {Math.floor(seconds / 60)}m {seconds % 60}s recorded</span>
        </div>
        <p className="text-[12px] text-ink-soft">Long waits are shortened during playback. Select a step to inspect it at this point.</p>
      </div>
      <div className="flex min-h-[560px] flex-1 flex-col border-t border-rule lg:min-h-0 lg:flex-row">
        <div className="h-[360px] min-w-0 shrink-0 lg:h-auto lg:flex-1">
          <Canvas root={view} info={cards} selected={selected} onSelect={setSelected} active={playing ? active : undefined} />
        </div>
        <aside aria-label="Step at replay position" className="scroll-thin min-h-[240px] overflow-y-auto border-t border-rule bg-sheet p-5 lg:w-[400px] lg:shrink-0 lg:border-t-0 lg:border-l">
          <RunInspector state={state} selected={selected} version={position} readOnly />
        </aside>
      </div>
      {reading && state.status === "done" && <ResultReader state={state} onClose={() => setReading(false)} />}
    </div>
  );
}
