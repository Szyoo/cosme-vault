/**
 * POST /api/diagnostics/:fingerprint/ai —— 诊断页「交给 AI」：判断这种异常页面是什么并处置受影响的奖品。
 * 手动触发：不受自动次数上限限制，已处理的也重新判断。鉴权由 proxy 统一把关。
 */
import { NextResponse } from "next/server";
import { solveAnomaly } from "@/lib/anomaly-solve.ts";
import { aiEnabled } from "@/lib/ai-solve.ts";

export const dynamic = "force-dynamic";
export const maxDuration = 180;

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ fingerprint: string }> },
): Promise<NextResponse> {
  if (!aiEnabled()) return NextResponse.json({ outcome: "unavailable", affected: 0, note: null }, { status: 503 });
  const { fingerprint } = await params;
  const res = await solveAnomaly(fingerprint, { manual: true });
  return NextResponse.json(res);
}
