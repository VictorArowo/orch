"use client";

import { useParams } from "next/navigation";
import { ReplayLoader } from "@/components/ReplayView";

export default function DemoPage() {
  const { id } = useParams<{ id: string }>();
  return <ReplayLoader key={id} url={`/api/demos/${id}`} backHref="/demos" backLabel="All demos" />;
}
