/**
 * POST /api/ai-solve-all —— 把所有「需要人工确认」的失败投递一次性交给 AI（首页提醒卡的批量按钮）。
 * 逐条处理（AI 一次回一条），返回各结论的计数。
 */
import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db, schema } from "@/db/index.ts";
import { aiEnabled, solveFailed } from "@/lib/ai-solve.ts";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(): Promise<NextResponse> {
  if (!aiEnabled()) return NextResponse.json({ error: "unavailable" }, { status: 503 });
  const rows = db
    .select({ accountId: schema.accountPresents.accountId, presentId: schema.accountPresents.presentId })
    .from(schema.accountPresents)
    .where(eq(schema.accountPresents.status, "failed"))
    .all();
  const counts: Record<string, number> = {};
  for (const r of rows) {
    const res = await solveFailed(r.accountId, r.presentId);
    counts[res.outcome] = (counts[res.outcome] ?? 0) + 1;
  }
  return NextResponse.json({ total: rows.length, counts });
}
