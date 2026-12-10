/**
 * POST /api/diagnostics/ai-all —— 诊断页「全部交给 AI」。
 * 先用固定判定与规则立刻清掉能判的（拦截页、跳到品牌首页…），剩下的异常在后台逐个交 AI。
 * 不配 AI 也能用：固定判定与规则照样生效，只是不排 AI。鉴权由 proxy 统一把关。
 */
import { NextResponse } from "next/server";
import { sweepAnomalies } from "@/lib/anomaly-solve.ts";

export const dynamic = "force-dynamic";

export async function POST(): Promise<NextResponse> {
  return NextResponse.json(sweepAnomalies());
}
