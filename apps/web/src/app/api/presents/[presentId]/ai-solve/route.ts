/**
 * POST /api/presents/:presentId/ai-solve —— 「交给 AI」：让 AI 处理这条需要人工的投递。
 * body: { accountId }。needsChoice → AI 选择并重投；failed → AI 判断重投 / 已应募 / 交人。
 * 手动触发不受自动次数上限限制。结果只回结构化结论，界面按当前语言出文案。
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db/index.ts";
import { aiEnabled, solveFailed, solveNeedsChoice } from "@/lib/ai-solve.ts";
import { getT } from "@/i18n/server.ts";

export const dynamic = "force-dynamic";

const Body = z.object({ accountId: z.string().min(1) });

export async function POST(
  req: Request,
  { params }: { params: Promise<{ presentId: string }> },
): Promise<NextResponse> {
  const t = await getT();
  const { presentId } = await params;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: t.api.badParams }, { status: 400 });
  if (!aiEnabled()) return NextResponse.json({ outcome: "unavailable", note: null }, { status: 503 });

  const row = db
    .select()
    .from(schema.accountPresents)
    .where(and(eq(schema.accountPresents.accountId, parsed.data.accountId), eq(schema.accountPresents.presentId, presentId)))
    .get();
  if (!row) return NextResponse.json({ error: t.api.recordNotFound }, { status: 404 });

  const result =
    row.status === "needsChoice"
      ? await solveNeedsChoice(presentId)
      : await solveFailed(parsed.data.accountId, presentId, { now: true });
  return NextResponse.json(result);
}
