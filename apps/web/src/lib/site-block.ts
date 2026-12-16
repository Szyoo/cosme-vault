/**
 * 站点拦截断路器：runner 被 @COSME 的 Cloudflare 拒绝访问时，停手而不是继续撞。
 *
 * 背景（2026-12-10）：站点开始拒绝 runner 后，定时批次仍每 12 小时派出几十个投递，
 * 连续多天全部被拦，没有任何提醒，还在持续给站点增加请求。
 *
 * 闭环：
 * 1. 一次扫描全部来源被拦，或连续 2 次投递被拦 → 暂停：取消排队中的批量任务，推送一次；
 * 2. 暂停期间 `claimNextJob` 只放行登录任务和试探任务，`dispatchPendingDraws` 不派发；
 * 3. 试探 = 只打开一个列表页，定时批次里每天最多一次，人也可以手动触发（间隔至少 1 小时）；
 * 4. 试探打开了真页面 → 解除暂停并推送；积压由之后的定时批次按限量慢慢投。
 *
 * 限量（`drawBudget`）常年生效，不只在恢复后：任何路径的批量派发都受它约束，
 * 避免「登录恢复后一次补投几百个」。人手动点的单个投递不受限，但计入用量。
 *
 * 状态存 app_settings（site.*），不另建表。
 */
import { randomUUID } from "node:crypto";
import { and, eq, gte, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import type { JobReport } from "@cosme/contract";
import { db, schema } from "@/db/index.ts";
import { deleteSetting, getSetting, setSetting } from "@/lib/settings.ts";
import { nextStamp } from "@/lib/stamp.ts";
import { pushOnce } from "@/lib/notify.ts";

const H = 3600 * 1000;
/** 连续多少次投递被拦才算站点在拦 runner */
const TRIP_HITS = 2;
/** 自动试探间隔：略小于 24 小时，免得定时批次差几秒就又拖半天 */
const AUTO_PROBE_MS = 23 * H;
const MANUAL_PROBE_MS = 1 * H;

/** 限量窗口：略小于定时批次的 12 小时间隔 */
const BUDGET_WINDOW_MS = 11 * H;
const BUDGET_NORMAL = 20;
/** 刚恢复的几天更慢 */
const BUDGET_RAMP = 8;
const RAMP_MS = 3 * 24 * H;

const K = {
  blockedAt: "site.blockedAt",
  hits: "site.blockHits",
  probeAt: "site.probeAt",
  probeJobId: "site.probeJobId",
  recoveredAt: "site.recoveredAt",
} as const;

/** Cloudflare 的拒绝 / 验证页。只认标题，正文里提到 Cloudflare 的普通页面不算 */
export function isBlockPage(title: string): boolean {
  return /Attention Required!.*Cloudflare|^Just a moment/i.test(title.trim());
}

export function siteBlockedAt(): string | null {
  return getSetting(K.blockedAt);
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

type Signal = "blocked" | "allBlocked" | "ok" | null;

/** 从一次上报看站点是否放行；看不出来（网络错误、登录墙等）返回 null */
function signalOf(report: JobReport): Signal {
  const o = report.outcome;
  if (!o) return null;
  if (o.kind === "draw") {
    if (o.diagnostics && isBlockPage(o.diagnostics.title)) return "blocked";
    return report.ok ? "ok" : null;
  }
  if (o.kind === "scan") {
    if (o.sourceReports.length === 0) return null;
    const blocked = o.sourceReports.filter((r) => !!r.diagnostics && isBlockPage(r.diagnostics.title)).length;
    if (blocked === o.sourceReports.length) return "allBlocked";
    if (blocked > 0) return "blocked";
    // 一个来源都没认出来又不是拦截页（错误页、空白页）→ 不能证明已放行
    return o.sourceReports.some((r) => r.recognized) ? "ok" : null;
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
    for (const k of [K.blockedAt, K.hits, K.probeAt, K.probeJobId]) deleteSetting(k);
    setSetting(K.recoveredAt, now);
    return "recovered";
  }

  if (signal === "ok") {
    if (getSetting(K.hits)) deleteSetting(K.hits);
    return null;
  }
  const hits = Number(getSetting(K.hits) ?? "0") + 1;
  if (signal !== "allBlocked" && hits < TRIP_HITS) {
    setSetting(K.hits, String(hits));
    return null;
  }
  deleteSetting(K.hits);
  setSetting(K.blockedAt, now);
  setSetting(K.probeAt, now); // 刚被拦过，等满一个间隔再试
  // 批量任务直接取消（奖品仍是 pending，恢复后照常派发）；人手动点的单个任务留在队列里等恢复
  db.update(schema.jobs)
    .set({ status: "failed", error: "站点拦截了 runner，已暂停抽取，本批取消", finishedAt: now })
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

export type ProbeResult = "queued" | "active" | "tooSoon" | "notBlocked" | "noAccount";

/** 派一个试探：只打开一个列表页，不投递 */
export function startProbe(trigger: "cron" | "manual"): ProbeResult {
  if (!siteBlockedAt()) return "notBlocked";
  if (probeActive()) return "active";
  if (since(K.probeAt) < (trigger === "cron" ? AUTO_PROBE_MS : MANUAL_PROBE_MS)) return "tooSoon";
  const accounts = db
    .select()
    .from(schema.accounts)
    .where(eq(schema.accounts.enabled, true))
    .all()
    .filter((a) => a.credentialsEnc);
  const acc = accounts.find((a) => a.sessionOkAt && !a.loginNeededAt) ?? accounts[0];
  if (!acc) return "noAccount";

  const id = randomUUID();
  db.insert(schema.jobs)
    .values({
      id,
      kind: "scan",
      status: "queued",
      payload: JSON.stringify({ accountId: acc.id, sources: ["produceMember"], dispatchFor: [] }),
      trigger,
      createdAt: nextStamp(),
      batchId: randomUUID(),
      batchKind: "scan",
    })
    .run();
  setSetting(K.probeJobId, id);
  setSetting(K.probeAt, new Date().toISOString());
  return "queued";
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
      title: "被站点拦截，抽取已暂停",
      body: "@COSME 拒绝了 runner 的访问。已停止投递，之后每天试一次，放行后自动恢复",
      url: `${baseUrl()}/`,
      level: "timeSensitive",
    });
    return;
  }
  await pushOnce("unblocked", "site", {
    title: "站点已放行，抽取恢复",
    body: "积压的奖品会在之后的定时批次里分几天投完",
    url: `${baseUrl()}/`,
    level: "active",
  });
}
