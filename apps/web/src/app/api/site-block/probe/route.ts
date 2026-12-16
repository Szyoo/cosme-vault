/** POST /api/site-block/probe —— 横幅上的「现在试一次」：派一个只打开列表页的试探。鉴权由 proxy 统一把关。 */
import { NextResponse } from "next/server";
import { startProbe } from "@/lib/site-block.ts";
import { publish } from "@/lib/events.ts";

export const dynamic = "force-dynamic";

export async function POST(): Promise<NextResponse> {
  const result = startProbe("manual");
  if (result === "queued") publish("queue");
  return NextResponse.json({ result });
}
