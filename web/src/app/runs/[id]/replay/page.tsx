"use client";

import { useParams } from "next/navigation";
import { ReplayLoader } from "@/components/ReplayView";
import { useMe } from "@/lib/session";

export default function ReplayPage() {
  const me = useMe();
  const { id } = useParams<{ id: string }>();
  if (!me) return null;
  return <ReplayLoader key={id} url={`/api/runs/${id}/recording`} backHref={`/runs/${id}`} backLabel="Back to run" />;
}
