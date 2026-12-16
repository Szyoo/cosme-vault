/**
 * 推送闸门：所有业务推送都经这里，同一件事（key）在冷却期内只推一次。
 *
 * 规则表（改推送节奏只改这里）：
 * | 事件 | key | 冷却 |
 * |---|---|---|
 * | 未知页面模式 | unknown:<异常指纹> | 7 天（同一种异常不管撞了多少奖品，一周一条） |
 * | 需要选择（规则 / AI 都处理不了） | choice:<奖品> | 24 小时 |
 * | 投递失败需人工（AI 判断交人 / AI 不可用） | failed:<账号>:<奖品> | 7 天 |
 * | 账号登录失效 | login:<账号> | 12 小时 |
 * | 登录恢复 | recovered:<账号> | 1 小时 |
 * | 站点拦截 runner，抽取暂停 | blocked:site | 12 小时 |
 * | 站点放行，抽取恢复 | unblocked:site | 1 小时 |
 *
 * 冷却期内被压下的次数会累计，下次真正推送时在正文末尾说明「期间又出现 N 次」。
 * Bark 未配置时 sendBark 静默跳过，也不记录（配好后第一条不会被冷却挡住）。
 */
import { eq, sql } from "drizzle-orm";
import { db, schema } from "@/db/index.ts";
import { sendBark } from "@/lib/bark.ts";

const H = 3600 * 1000;
export const COOLDOWN = {
  unknown: 7 * 24 * H,
  choice: 24 * H,
  failed: 7 * 24 * H,
  login: 12 * H,
  recovered: 1 * H,
  blocked: 12 * H,
  unblocked: 1 * H,
} as const;
export type PushKind = keyof typeof COOLDOWN;

type BarkOpts = Parameters<typeof sendBark>[0];

/** 按 key 限频推送；返回是否真的推出去了 */
export async function pushOnce(kind: PushKind, id: string, opts: BarkOpts): Promise<boolean> {
  const key = `${kind}:${id}`;
  const row = db.select().from(schema.pushLog).where(eq(schema.pushLog.key, key)).get();
  const now = Date.now();
  if (row && now - new Date(row.lastSentAt).getTime() < COOLDOWN[kind]) {
    db.update(schema.pushLog)
      .set({ suppressed: sql`${schema.pushLog.suppressed} + 1` })
      .where(eq(schema.pushLog.key, key))
      .run();
    return false;
  }
  const extra = row && row.suppressed > 0 ? `（上次提醒后又出现 ${row.suppressed} 次）` : "";
  const ok = await sendBark({ ...opts, body: opts.body + extra });
  if (!ok) return false;
  const at = new Date(now).toISOString();
  db.insert(schema.pushLog)
    .values({ key, lastSentAt: at, suppressed: 0 })
    .onConflictDoUpdate({ target: schema.pushLog.key, set: { lastSentAt: at, suppressed: 0 } })
    .run();
  return true;
}
