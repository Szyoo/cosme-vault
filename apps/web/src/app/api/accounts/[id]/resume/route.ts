/**
 * POST /api/accounts/:id/resume —— 「我已登录，重试抽取」。
 *
 * 清掉账号的「登录失效」标记并补派被暂停的待抽奖品。不需要证明：若其实还没登录，
 * 第一个 draw 会再次撞墙，账号马上回到「登录失效」并暂停，最多浪费一次尝试。
 * 返回补派的数量（runner 在线与否都不影响入队）。
 */
import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, schema } from "@/db/index.ts";
import { dispatchPendingDraws } from "@/lib/dispatch.ts";
import { clearLoginNeeded, requeueLoginWallFailures } from "@/lib/session.ts";
import { publish } from "@/lib/events.ts";

export const dynamic = "force-dynamic";

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await params;
  const acc = db.select().from(schema.accounts).where(eq(schema.accounts.id, id)).get();
  if (!acc) return NextResponse.json({ error: "账号不存在" }, { status: 404 });

  clearLoginNeeded(id);
  requeueLoginWallFailures(id);
  const dispatched = dispatchPendingDraws(id, "manual", db, { id: randomUUID(), kind: "draw" }).length;
  publish("queue");
  return NextResponse.json({ ok: true, dispatched });
}
