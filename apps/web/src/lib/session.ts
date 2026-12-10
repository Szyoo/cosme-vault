/**
 * 账号登录失效（会话过期 / 撞登录墙）的处理。
 *
 * 背景（2026-12-09 发现）：会话过期后，每个定时批次仍给账号派发全部待抽奖品，
 * 每个都因「账号未登录」失败——5 周 17000+ 条失败任务，还没有任何提醒。
 *
 * 现在的闭环：
 * 1. 撞墙（draw 因登录墙失败）→ `markLoginNeeded` 记下起始时刻，并推送一次 Bark；
 * 2. 之后 `dispatchPendingDraws` 对这个账号直接不派发（见 dispatch.ts），不再产生失败任务；
 * 3. 定时批次里 `remindLoginNeeded` 限频重推（默认 12 小时一次），首页与设置页常驻横幅；
 * 4. 登录成功 / 投递成功的证明到来 → `clearLoginNeeded` 清除，applyReport 自动恢复派发。
 *
 * 登录本身必须人在常驻 Mac 前完成（reCAPTCHA，密码不会被代填），这里只负责暂停、提醒与恢复。
 */
import { and, eq, isNotNull, isNull, like, or } from "drizzle-orm";
import { db, schema } from "@/db/index.ts";
import { sendBark } from "@/lib/bark.ts";

/** 同一账号的「登录失效」提醒最短间隔 */
const REMIND_EVERY_MS = 12 * 3600 * 1000;

type DbLike = Pick<typeof db, "select" | "update">;

/** 账号是否在等人重新登录 */
export function isLoginNeeded(accountId: string, tx: DbLike = db): boolean {
  const row = tx
    .select({ at: schema.accounts.loginNeededAt })
    .from(schema.accounts)
    .where(eq(schema.accounts.id, accountId))
    .get();
  return !!row?.at;
}

/** 标记登录失效；返回是否**刚刚**从正常变成失效（调用方据此决定要不要推送） */
export function markLoginNeeded(accountId: string, tx: DbLike = db): boolean {
  const res = tx
    .update(schema.accounts)
    .set({ loginNeededAt: new Date().toISOString() })
    .where(and(eq(schema.accounts.id, accountId), isNull(schema.accounts.loginNeededAt)))
    .run();
  return res.changes > 0;
}

/**
 * 登录恢复后，把因登录墙而失败（被弹到授权服务器 / 登录墙文案）的记录放回待抽，随后一并补派。
 * 这类失败与奖品本身无关，不必人工确认；重投也安全（已应募的 runner 会识别并跳过）。
 */
export function requeueLoginWallFailures(accountId: string, tx: DbLike = db): void {
  tx.update(schema.accountPresents)
    .set({ status: "pending", error: null, updatedAt: new Date().toISOString() })
    .where(
      and(
        eq(schema.accountPresents.accountId, accountId),
        eq(schema.accountPresents.status, "failed"),
        or(
          like(schema.accountPresents.error, "%授权服务器%"),
          like(schema.accountPresents.error, "%登录墙文案%"),
          like(schema.accountPresents.error, "账号未登录%"),
        ),
      ),
    )
    .run();
}

/** 清除登录失效；返回是否真的清掉了一个（调用方据此决定要不要恢复派发） */
export function clearLoginNeeded(accountId: string, tx: DbLike = db): boolean {
  const res = tx
    .update(schema.accounts)
    .set({ loginNeededAt: null, loginRemindedAt: null })
    .where(and(eq(schema.accounts.id, accountId), isNotNull(schema.accounts.loginNeededAt)))
    .run();
  return res.changes > 0;
}

function baseUrl(): string {
  return (process.env.PUBLIC_BASE_URL ?? "").replace(/\/$/, "");
}

/** 「登录失效」推送：点开落在首页顶部横幅，那里有一键激活登录 */
export async function notifyLoginNeeded(accountId: string): Promise<void> {
  const acc = db.select().from(schema.accounts).where(eq(schema.accounts.id, accountId)).get();
  if (!acc) return;
  const ok = await sendBark({
    title: "登录失效，抽取已暂停",
    subtitle: acc.label,
    body: "点此打开控制台，一键激活登录；然后到常驻 Mac 前完成登录",
    url: `${baseUrl()}/`,
    group: acc.label,
    level: "timeSensitive",
  });
  if (ok) {
    db.update(schema.accounts)
      .set({ loginRemindedAt: new Date().toISOString() })
      .where(eq(schema.accounts.id, accountId))
      .run();
  }
}

/** 登录恢复后的通知（带回自动补派的数量） */
export async function notifyLoginRecovered(accountId: string, dispatched: number): Promise<void> {
  const acc = db.select().from(schema.accounts).where(eq(schema.accounts.id, accountId)).get();
  if (!acc) return;
  await sendBark({
    title: "登录已恢复",
    subtitle: acc.label,
    body: dispatched > 0 ? `已自动恢复抽取，补派 ${dispatched} 个待抽奖品` : "已自动恢复抽取",
    url: `${baseUrl()}/`,
    group: acc.label,
    level: "active",
  });
}

/**
 * 对仍在等登录、且距上次提醒超过间隔的账号再推一次（定时批次里调用，fire-and-forget）。
 * 从未提醒过（loginRemindedAt 为空，如迁移回填的）也会推。
 */
export function remindLoginNeeded(): void {
  const rows = db.select().from(schema.accounts).where(isNotNull(schema.accounts.loginNeededAt)).all();
  const now = Date.now();
  for (const a of rows) {
    const last = a.loginRemindedAt ? new Date(a.loginRemindedAt).getTime() : 0;
    if (now - last < REMIND_EVERY_MS) continue;
    void notifyLoginNeeded(a.id);
  }
}
