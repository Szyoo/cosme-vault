/**
 * 把一份选择应用到某奖品上所有挂起（needsChoice）的账号，并重新派发 draw。
 * 网页提交（/api/choices POST）与「交给 AI」共用。
 *
 * ⚠️ 一次选择解析全部挂起的账号（2026-09-09）：同一奖品的问卷对所有账号是同一份，
 * 选择结果与账号无关，凡是这个奖品上处于 needsChoice 的账号一律套用同一份答案。
 * pendingChoices 刻意保留：它是题目与选项文本的唯一快照，历史里回看自己选了什么要靠它。
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db/index.ts";
import { dispatchResolvedDraw } from "@/lib/dispatch.ts";

/** 返回派出的 draw 任务 id（空 = 没有挂起账号或奖品不存在） */
export function applyChoices(
  presentId: string,
  selections: Record<string, string>,
  note?: string,
): string[] {
  const pending = db
    .select()
    .from(schema.accountPresents)
    .where(
      and(
        eq(schema.accountPresents.presentId, presentId),
        eq(schema.accountPresents.status, "needsChoice"),
      ),
    )
    .all();
  if (pending.length === 0) return [];

  const now = new Date().toISOString();
  for (const r of pending) {
    db.update(schema.accountPresents)
      .set({
        resolvedChoices: JSON.stringify(selections),
        status: "pending",
        ...(note ? { aiNote: note } : {}),
        updatedAt: now,
      })
      .where(eq(schema.accountPresents.id, r.id))
      .run();
  }

  // 一次选择派出的几个 draw 共享一个批次，队列上是一条「单独重跑 · <奖品名>」
  const batchId = randomUUID();
  return pending
    .map((r) => dispatchResolvedDraw(r.accountId, presentId, selections, { batchId }))
    .filter((id): id is string => id !== null);
}
