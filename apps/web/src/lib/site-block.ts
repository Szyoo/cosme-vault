/**
 * 断路器：runner 被站点拦截、或投递接连异常时，停手而不是继续撞，直到确认恢复。
 *
 * 背景（2026-12-10）：站点开始拒绝 runner 后，定时批次仍每 12 小时派出几十个投递，
 * 连续多天全部被拦，没有任何提醒，还在持续给站点增加请求。
 *
 * 闭环：
 * 1. 触发：扫描的所有来源都被拦 / 都认不出来、连续 2 次投递被拦、或连续 5 个投递异常
 *    → 暂停：取消排队中的批量任务，推送一次；
 * 2. 暂停期间 `claimNextJob` 只放行登录任务和试探任务，`dispatchPendingDraws` 不派发；
 * 3. 试探（lib/probe.ts）每次只发一个任务，自动的每天最多一次，人也可以手动触发（间隔至少 1 小时）；
 * 4. 试探正常 → 解除暂停并推送；积压由之后的定时批次按限量慢慢投。
 *
 * 限量（`drawBudget`）常年生效，不只在恢复后：任何路径的批量派发都受它约束，
 * 避免「登录恢复后一次补投几百个」。人手动点的单个投递不受限，但计入用量。
 *
 * 状态存 app_settings（site.*），不另建表。
 */
import { and, eq, gte, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { isLoginWallFailure, type JobReport } from "@cosme/contract";
import { db, schema } from "@/db/index.ts";
import { deleteSetting, getSetting, setSetting } from "@/lib/settings.ts";
import { isBlockPage, verdictAtReport } from "@/lib/anomaly-solve.ts";
import { pushOnce } from "@/lib/notify.ts";

const H = 3600 * 1000;
/** 连续多少次投递被拦才算站点在拦 runner */
const TRIP_HITS = 2;
/** 连续多少个投递异常（失败 / 未知页面 / 任务出错）就停下来，不管原因 */
const TRIP_TROUBLES = 5;
/** 自动试探间隔：略小于 24 小时，免得定时批次差几秒就又拖半天 */
export const AUTO_PROBE_MS = 23 * H;
export const MANUAL_PROBE_MS = 1 * H;

/** 限量窗口：略小于定时批次的 12 小时间隔 */
const BUDGET_WINDOW_MS = 11 * H;
const BUDGET_NORMAL = 20;
/** 刚恢复的几天更慢 */
const BUDGET_RAMP = 8;
const RAMP_MS = 3 * 24 * H;

const K = {
  blockedAt: "site.blockedAt",
  reason: "site.pauseReason",
  hits: "site.blockHits",
  troubles: "site.troubles",
  probeAt: "site.probeAt",
  probeJobId: "site.probeJobId",
  recoveredAt: "site.recoveredAt",
} as const;

export function siteBlockedAt(): string | null {
  return getSetting(K.blockedAt);
}

export type PauseReason = "blocked" | "failing";
/** 暂停原因：被站点拦截，或投递接连异常 */
export function pauseReason(): PauseReason {
  return getSetting(K.reason) === "failing" ? "failing" : "blocked";
}

/** 距离上次试探（或触发暂停）多久 */
export function sinceProbe(): number {
  return since(K.probeAt);
}

export function recordProbe(jobId: string): void {
  setSetting(K.probeJobId, jobId);
  setSetting(K.probeAt, new Date().toISOString());
}

function since(key: string): number {
  const at = getSetting(key);
  return at ? Date.now() - new Date(at).getTime() : Infinity;
}

/** 暂停期间仍放行的试探任务 id */
export function probeJobId(): string | null {
  return getSetting(K.probeJobId);
}

/** 试探任务是否还没跑完 */
export function probeActive(): boolean {
  const id = probeJobId();
  if (!id) return false;
  const job = db.select({ status: schema.jobs.status }).from(schema.jobs).where(eq(schema.jobs.id, id)).get();
  return job?.status === "queued" || job?.status === "running";
}

type Signal = "blocked" | "allBlocked" | "trouble" | "allTrouble" | "ok" | null;

/** 从一次上报看当前是否正常；与此无关的（登录墙有自己的暂停、登录任务等）返回 null */
function signalOf(report: JobReport): Signal {
  if (isLoginWallFailure(report)) return null;
  const o = report.outcome;
  if (!o) return report.ok ? null : "trouble";
  if (o.kind === "draw") {
    if (o.diagnostics && isBlockPage(o.diagnostics.title)) return "blocked";
    // 能认出是已结束 / 已撤下的页面也算正常读到，不算异常
    if (o.status === "unknownPattern" && o.diagnostics) {
      const v = verdictAtReport({ url: o.diagnostics.url, title: o.diagnostics.title });
      if (v?.action === "gone" || v?.action === "expired") return "ok";
    }
    // 已投 / 已应募 / 等选择 / 已结束 / 已下架都说明页面正常读到了
    return o.status === "failed" || o.status === "unknownPattern" ? "trouble" : "ok";
  }
  if (o.kind === "scan") {
    if (o.sourceReports.length === 0) return null;
    const blocked = o.sourceReports.filter((r) => !!r.diagnostics && isBlockPage(r.diagnostics.title)).length;
    if (blocked === o.sourceReports.length) return "allBlocked";
    if (blocked > 0) return "blocked";
    return o.sourceReports.some((r) => r.recognized) ? "ok" : "allTrouble";
  }
  return null;
}

/** 处理一次上报；返回刚刚发生的状态变化（调用方据此推送）。在 applyReport 的事务里调用 */
export function trackSiteBlock(report: JobReport): "tripped" | "recovered" | null {
  const signal = signalOf(report);
  if (!signal) return null;
  const now = new Date().toISOString();

  if (siteBlockedAt()) {
    // 只有试探任务能解除：暂停前就在跑的投递不作数
    if (signal !== "ok" || report.jobId !== probeJobId()) return null;
    for (const k of [K.blockedAt, K.reason, K.hits, K.troubles, K.probeAt, K.probeJobId]) deleteSetting(k);
    setSetting(K.recoveredAt, now);
    return "recovered";
  }

  if (signal === "ok") {
    deleteSetting(K.hits);
    deleteSetting(K.troubles);
    return null;
  }
  const blocked = signal === "blocked" || signal === "allBlocked";
  const counter = blocked ? K.hits : K.troubles;
  const n = Number(getSetting(counter) ?? "0") + 1;
  const atOnce = signal === "allBlocked" || signal === "allTrouble";
  if (!atOnce && n < (blocked ? TRIP_HITS : TRIP_TROUBLES)) {
    setSetting(counter, String(n));
    return null;
  }
  deleteSetting(K.hits);
  deleteSetting(K.troubles);
  setSetting(K.blockedAt, now);
  setSetting(K.reason, (blocked ? "blocked" : "failing") satisfies PauseReason);
  setSetting(K.probeAt, now); // 刚被拦过，等满一个间隔再试
  // 批量任务直接取消（奖品仍是 pending，恢复后照常派发）；人手动点的单个任务留在队列里等恢复
  db.update(schema.jobs)
    .set({ status: "failed", error: "抽取已暂停，本批取消", finishedAt: now })
    .where(
      and(
        eq(schema.jobs.status, "queued"),
        ne(schema.jobs.kind, "login"),
        or(isNull(schema.jobs.batchKind), ne(schema.jobs.batchKind, "single")),
      ),
    )
    .run();
  return "tripped";
}

/** 这个账号当前还能批量派发几个投递（含已排队的） */
export function drawBudget(accountId: string): number {
  const cap = since(K.recoveredAt) < RAMP_MS ? BUDGET_RAMP : BUDGET_NORMAL;
  const from = new Date(Date.now() - BUDGET_WINDOW_MS).toISOString();
  const used = db
    .select({ payload: schema.jobs.payload })
    .from(schema.jobs)
    .where(
      and(
        eq(schema.jobs.kind, "draw"),
        // 排队中的，或窗口内真正开跑过的；没开跑就取消的不算
        or(
          inArray(schema.jobs.status, ["queued", "running"]),
          and(isNotNull(schema.jobs.startedAt), gte(schema.jobs.startedAt, from)),
        ),
      ),
    )
    .all()
    .filter((j) => (JSON.parse(j.payload) as { accountId?: string }).accountId === accountId).length;
  return Math.max(0, cap - used);
}

function baseUrl(): string {
  return (process.env.PUBLIC_BASE_URL ?? "").replace(/\/$/, "");
}

export async function notifySiteBlock(change: "tripped" | "recovered"): Promise<void> {
  if (change === "tripped") {
    await pushOnce("blocked", "site", {
      title: pauseReason() === "blocked" ? "被站点拦截，抽取已暂停" : "投递接连异常，抽取已暂停",
      body:
        pauseReason() === "blocked"
          ? "@COSME 拒绝了 runner 的访问。已停止投递，之后每天试一次，放行后自动恢复"
          : "已停止投递，免得一直失败。之后每天只试一单，正常了自动恢复；可点开看看原因",
      url: `${baseUrl()}/`,
      level: "timeSensitive",
    });
    return;
  }
  await pushOnce("unblocked", "site", {
    title: "已恢复正常，抽取继续",
    body: "积压的奖品会在之后的定时批次里分几天投完",
    url: `${baseUrl()}/`,
    level: "active",
  });
}
