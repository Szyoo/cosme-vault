/**
 * POST /api/diagnostics/source-ai —— 诊断页「列表来源未识别」卡上的「交给 AI」。
 * body: { source }。鉴权由 proxy 统一把关。
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { solveSource } from "@/lib/source-solve.ts";
import { getT } from "@/i18n/server.ts";

export const dynamic = "force-dynamic";
export const maxDuration = 180;

const Body = z.object({ source: z.string().min(1) });

export async function POST(req: Request): Promise<NextResponse> {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: (await getT()).api.badParams }, { status: 400 });
  return NextResponse.json(await solveSource(parsed.data.source, { manual: true }));
}
