/**
 * 批次编排。
 *
 * 设计取向：**事件驱动，不做状态机**。
 * 「跑一轮」＝ 给每个启用账号入队一个 scan；scan 上报成功后自动为其 pending 奖品派发 draw
 * （见 queue.ts 的 applyReport）。这样控制面不必维护「批次进行到第几步」的状态，
 * 崩溃重启也不会有半吊子批次。
 *
 * 合规：单账号低频。任务之间的人类速度停顿由 runner 侧保证
 * （它领完一个 draw 会等 betweenPresentsMs）。批量派发另有每账号限量，
 * 站点拦截 runner 期间一律不派发（见 lib/site-block.ts）。
 */
import { randomUUID } from "node:crypto";
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { isLoginWallFailure } from "@cosme/contract";
import { db, schema } from "@/db/index.ts";
import { isPeriodExpired, normalizePeriod } from "@cosme/core";
import { nextStamp } from "@/lib/stamp.ts";
import { isBlockPage } from "@/lib/anomaly-solve.ts";
import { drawBudget, siteBlockedAt } from "@/lib/site-block.ts";
import { isLoginNeeded } from "@/lib/session.ts";

/**
 * 可执行查询的句柄：既接受顶层 db，也接受事务对象。
 * （Drizzle 的事务类型与 db 类型不互相赋值，故取二者的交集能力做参数类型。）
 */
type DbLike = Pick<typeof db, "select" | "insert" | "update" | "delete">;

const ALL_SOURCES = ["normal", "brandFanClub", "brandFanClubViaBrand", "produceMember", "tieupCampaign"] as const;

/**
 * 入队**一个**扫描任务，返回入队结果。
 *
 * ⚠️ **扫描与账号无关**：同一个站点的同一批奖品，一个账号扫过，
 * `presents` 就是全局的，`applyReport` 也会为**所有**启用账号建立 account_presents。
 * 此前这里对每个启用账号各入队一个 scan——两个账号就把整站扫两遍，
 * 纯属白跑，还平白多一倍站点访问（合规上更不该）。
 *
 * 扫描仍然需要**某个**账号的登录态（brandfanclub 系列未登录看不到），
 * 所以只是「挑一个账号去扫」，而不是「为这个账号扫」。挑选优先级：
 * 会话被证明过的（`sessionOkAt` 非空）> 任意有凭证的——拿没登录过的账号去扫
 * 必然撞登录墙。
 *
 * `dispatchFor` 写进载荷：扫完要给哪些账号派发投递。全局跑一轮 = 所有可跑账号，
 * 单账号跑一轮 = 只有它。**这一条不能靠 `accountId` 推**——扫描账号只有一个，
 * 那样另一个账号在「跑一轮」里就永远拿不到投递任务。
 *
 * `scanOnly=true` 时批次标成 'scan'：applyReport 看到这个标记就**不会**派发投递
 * ——这就是「仅检测」与「跑一轮」的全部区别，runner 侧完全无感（跨进程契约不动）。
 */
export function startRun(
  trigger: "cron" | "manual",
  scanOnly = false,
  /** 只跑指定账号（账号矩阵的单账号按钮）；不传则全部启用账号 */
  onlyAccountId?: string,
): { accountId: string; jobId: string }[] {
  // 凭证未配置的账号跳过——runner 取不到凭证只会白跑一趟
  const runnable = db
    .select()
    .from(schema.accounts)
    .where(eq(schema.accounts.enabled, true))
    .all()
    .filter((a) => a.credentialsEnc)
    .filter((a) => !onlyAccountId || a.id === onlyAccountId);
  if (runnable.length === 0) return [];

  // 扫描用哪个账号：优先会话被证明过且没在等登录的，其次会话被证明过的，否则第一个
  const scanner =
    runnable.find((a) => a.sessionOkAt && !a.loginNeededAt) ??
    runnable.find((a) => a.sessionOkAt) ??
    runnable[0]!;

  const jobId = randomUUID();
  // 一次「跑一轮」= 一个批次。scan 与它稍后派发出的 draw 共享这个 id，
  // 界面上才能显示成「一轮（3/130）」而不是 130 个独立任务。
  const batchId = randomUUID();
  db.insert(schema.jobs)
    .values({
      id: jobId,
      kind: "scan",
      status: "queued",
      payload: JSON.stringify({
        accountId: scanner.id,
        sources: ALL_SOURCES,
        dispatchFor: runnable.map((a) => a.id),
      }),
      trigger,
      createdAt: nextStamp(),
      batchId,
      batchKind: scanOnly ? "scan" : "run",
    })
    .run();
  return [{ accountId: scanner.id, jobId }];
}

/**
 * 「仅抽取」：不扫描，直接给每个启用账号派发现有的待投递奖品。
 * 每账号受限量约束，投不完的留给下一轮；单个之间的停顿由 runner 保证。
 */
export function startDrawOnly(
  trigger: "cron" | "manual",
  /** 只跑指定账号（账号矩阵的单账号按钮）；不传则全部启用账号 */
  onlyAccountId?: string,
): { accountId: string; dispatched: number; paused?: boolean; capped?: boolean }[] {
  const accounts = db
    .select()
    .from(schema.accounts)
    .where(eq(schema.accounts.enabled, true))
    .all()
    .filter((a) => !onlyAccountId || a.id === onlyAccountId);
  const out: { accountId: string; dispatched: number; paused?: boolean; capped?: boolean }[] = [];
  for (const a of accounts) {
    if (!a.credentialsEnc) continue;
    // 登录失效的账号不派发（派了也只会逐个撞登录墙失败），由调用方说明原因
    if (a.loginNeededAt) {
      out.push({ accountId: a.id, dispatched: 0, paused: true });
      continue;
    }
    const capped = drawBudget(a.id) === 0;
    const n = dispatchPendingDraws(a.id, trigger, db, { id: randomUUID(), kind: "draw" }).length;
    out.push({ accountId: a.id, dispatched: n, capped });
  }
  return out;
}

/** 离截止还有几天，用于排先后：快截止的先投；期间未知的按一周算 */
function daysLeft(period: string | null): number {
  const m = normalizePeriod(period)?.match(/～(\d{1,2})\/(\d{1,2})$/);
  if (!m) return 7;
  const now = new Date();
  const month = Number(m[1]);
  const year = now.getFullYear() + (month < now.getMonth() + 1 - 6 ? 1 : 0);
  return (new Date(year, month - 1, Number(m[2]) + 1).getTime() - now.getTime()) / 86_400_000;
}

/** 同一单自动投递异常这么多次就不再试，交人工 */
const ORDER_MAX_TROUBLES = 3;
/** 同一单两次自动尝试的最短间隔（略小于一天，配合定时批次） */
const ORDER_RETRY_MS = 23 * 3600 * 1000;

/**
 * 近两周里，各奖品**因自身原因**异常的次数与最近一次时间。
 * 被站点拦截、撞登录墙不是这一单的问题，不计入——恢复后照常投。
 */
function orderTroubles(accountId: string, tx: DbLike): Map<string, { n: number; last: string }> {
  const rows = tx
    .select({
      presentId: sql<string | null>`json_extract(${schema.jobs.payload}, '$.presentId')`,
      startedAt: schema.jobs.startedAt,
      error: schema.jobs.error,
      status: sql<string | null>`json_extract(${schema.jobs.result}, '$.outcome.status')`,
      reason: sql<string | null>`json_extract(${schema.jobs.result}, '$.outcome.reason')`,
      title: sql<string | null>`json_extract(${schema.jobs.result}, '$.outcome.diagnostics.title')`,
    })
    .from(schema.jobs)
    .where(
      and(
        eq(schema.jobs.kind, "draw"),
        inArray(schema.jobs.status, ["done", "failed"]),
        gte(schema.jobs.startedAt, new Date(Date.now() - 14 * 86_400_000).toISOString()),
        sql`json_extract(${schema.jobs.payload}, '$.accountId') = ${accountId}`,
      ),
    )
    .all();
  const out = new Map<string, { n: number; last: string }>();
  for (const r of rows) {
    if (!r.presentId || !r.startedAt) continue;
    if (r.status && r.status !== "failed" && r.status !== "unknownPattern") continue;
    if (r.title && isBlockPage(r.title)) continue;
    const outcome = r.status ? { kind: "draw", status: r.status, reason: r.reason } : null;
    if (isLoginWallFailure({ ok: false, error: r.error, outcome })) continue;
    const prev = out.get(r.presentId);
    out.set(r.presentId, { n: (prev?.n ?? 0) + 1, last: prev && prev.last > r.startedAt ? prev.last : r.startedAt });
  }
  return out;
}

/**
 * 这个账号现在可以自动投的待抽奖品，快截止的在前。顺带按情况处置不该再投的：
 * - 应募期间已过 → 直接记为已结束，不去打开页面；
 * - 已异常 3 次 → 记为失败交人工，不再自动试；
 * - 一天内刚异常过 → 这轮跳过，保持待抽。
 */
export function eligiblePending(accountId: string, tx: DbLike = db): string[] {
  const rows = tx
    .select({
      id: schema.accountPresents.id,
      presentId: schema.accountPresents.presentId,
      error: schema.accountPresents.error,
      period: schema.presents.period,
    })
    .from(schema.accountPresents)
    .leftJoin(schema.presents, eq(schema.presents.id, schema.accountPresents.presentId))
    .where(and(eq(schema.accountPresents.accountId, accountId), eq(schema.accountPresents.status, "pending")))
    .all();
  if (rows.length === 0) return [];
  const troubles = orderTroubles(accountId, tx);
  const settle = (id: string, status: "expired" | "failed", error: string) =>
    tx
      .update(schema.accountPresents)
      .set({ status, error, updatedAt: new Date().toISOString() })
      .where(eq(schema.accountPresents.id, id))
      .run();
  return rows
    .filter((r) => {
      if (isPeriodExpired(r.period)) {
        settle(r.id, "expired", `应募期间已过（${r.period}），未投递`);
        return false;
      }
      const tr = troubles.get(r.presentId);
      if (!tr) return true;
      if (tr.n >= ORDER_MAX_TROUBLES) {
        settle(r.id, "failed", `已自动试过 ${tr.n} 次都异常，不再自动重试，请人工确认${r.error ? `（${r.error}）` : ""}`);
        return false;
      }
      return Date.now() - new Date(tr.last).getTime() >= ORDER_RETRY_MS;
    })
    .sort((a, b) => daysLeft(a.period) - daysLeft(b.period))
    .map((r) => r.presentId);
}

/**
 * 为某账号派发待抽奖品的 draw 任务。
 *
 * 幂等要点：
 * - 只取 status='pending' 的记录（drawn/needsChoice/expired/gone 一律不动）
 * - 已有 queued/running 的 draw 任务的奖品要跳过，避免同一奖品被派两次
 *
 * 一次最多派 `drawBudget` 个，快截止的优先；剩下的保持 pending，下一轮继续。
 */
/**
 * 跨账号复用选择结果：同一个奖品的问卷对所有账号都是同一份，
 * A 账号选过的色号/套装，给 B 账号派单时直接带上——不用每个账号都再选一遍。
 * 自己账号已有的选择优先；否则借用任意其他账号的。
 */
export function inheritedChoices(tx: DbLike, presentId: string, accountId: string): Record<string, string> {
  const rows = tx
    .select({
      accountId: schema.accountPresents.accountId,
      resolvedChoices: schema.accountPresents.resolvedChoices,
    })
    .from(schema.accountPresents)
    .where(eq(schema.accountPresents.presentId, presentId))
    .all()
    .filter((r) => r.resolvedChoices);
  const own = rows.find((r) => r.accountId === accountId);
  const donor = own ?? rows[0];
  if (!donor?.resolvedChoices) return {};
  try {
    return JSON.parse(donor.resolvedChoices) as Record<string, string>;
  } catch {
    return {};
  }
}

export function dispatchPendingDraws(
  accountId: string,
  trigger: "cron" | "manual",
  tx: DbLike = db,
  /** 继承触发它的 scan 的批次，这样一轮里的 draw 会归到同一条队列项下 */
  batch?: { id: string; kind: "run" | "scan" | "draw" | "single" },
): string[] {
  // 登录失效期间一律不派发：派出去的 draw 只会逐个撞登录墙失败，既浪费又刷屏。
  // 登录成功后 applyReport 会清掉标记并补派（见 queue.ts）。
  if (isLoginNeeded(accountId, tx)) return [];
  if (siteBlockedAt()) return [];
  const budget = drawBudget(accountId);
  if (budget === 0) return [];
  const pending = eligiblePending(accountId, tx).map((presentId) => ({ presentId }));
  if (pending.length === 0) return [];

  // 已在队列里/正在跑的 draw 任务覆盖了哪些奖品
  const activeJobs = tx
    .select({ payload: schema.jobs.payload })
    .from(schema.jobs)
    .where(and(eq(schema.jobs.kind, "draw"), inArray(schema.jobs.status, ["queued", "running"])))
    .all();
  const busy = new Set(
    activeJobs
      .map((j) => JSON.parse(j.payload) as { accountId?: string; presentId?: string })
      .filter((p) => p.accountId === accountId)
      .map((p) => p.presentId),
  );

  const created: string[] = [];
  for (const row of pending) {
    if (created.length >= budget) break;
    if (busy.has(row.presentId)) continue;

    const present = tx
      .select({ link: schema.presents.link })
      .from(schema.presents)
      .where(eq(schema.presents.id, row.presentId))
      .get();
    if (!present) continue;

    const jobId = randomUUID();
    tx.insert(schema.jobs)
      .values({
        id: jobId,
        kind: "draw",
        status: "queued",
        payload: JSON.stringify({
          accountId,
          presentId: row.presentId,
          presentLink: present.link,
          // 跨账号复用：别的账号选过的直接带上，B 账号不会再被挂起等选择
          resolvedChoices: inheritedChoices(tx, row.presentId, accountId),
        }),
        // createdAt 是队列排序键，必须毫秒唯一（见 lib/stamp.ts）
        createdAt: nextStamp(),
        batchId: batch?.id ?? null,
        batchKind: batch?.kind ?? null,
        trigger,
      })
      .run();
    created.push(jobId);
  }
  return created;
}

/**
 * 用户在选择页选完后，以 resolvedChoices 重新派发该奖品的 draw。
 * 状态回到 pending 由调用方负责（见 /api/choices 路由）。
 */
export function dispatchResolvedDraw(
  accountId: string,
  presentId: string,
  resolvedChoices: Record<string, string>,
  opts: {
    /** 多个账号共用同一次选择时传入，队列上合成一条而不是每账号一条 */
    batchId?: string;
    /** 继承所在批次的类型；不传则自成「单独重跑」 */
    batchKind?: "run" | "scan" | "draw" | "single";
    /** 在 applyReport 的事务里调用时传入事务句柄 */
    tx?: DbLike;
  } = {},
): string | null {
  const tx = opts.tx ?? db;
  // 手动针对单个奖品的操作自成一批（batchKind='single'），
  // 队列上显示成「单独重跑 · <奖品名>」，与「一轮」区分开
  const present = tx
    .select({ link: schema.presents.link })
    .from(schema.presents)
    .where(eq(schema.presents.id, presentId))
    .get();
  if (!present) return null;

  const jobId = randomUUID();
  tx.insert(schema.jobs)
    .values({
      id: jobId,
      kind: "draw",
      status: "queued",
      payload: JSON.stringify({ accountId, presentId, presentLink: present.link, resolvedChoices }),
      trigger: "manual",
      createdAt: nextStamp(),
      batchId: opts.batchId ?? randomUUID(),
      batchKind: opts.batchKind ?? "single",
    })
    .run();
  return jobId;
}
