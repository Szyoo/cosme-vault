/**
 * 诊断页异常（unknownPattern）的自动处置：固定判定 → 规则 → AI，最后才交人补 pattern。
 *
 * runner 遇到没见过的页面会安全中止并回传现场。实测里大部分其实不是「新版式」：
 * - 活动页被撤，跳到了品牌首页 `/brands/<id>/` → 视为下架（gone），不是异常；
 * - Cloudflare / CloudFront 的拦截页 → 临时风控，下一轮自动重试。
 * 这两类走固定判定（`classifyKnownPage`），runner 上报时就直接落状态，不进异常表、不推送。
 *
 * 其余交给 AI 看现场（标题、网址、正文摘要、元素清单），回五选一：
 *   retry · expired · gone · alreadyEntered · needsCode（真是新版式，要人写 pattern）
 * 结论按「标题 + 网址形态」沉淀为规则（lib/ai-rules.ts 的 pageSignature）；alreadyEntered 看个案证据，不存。
 *
 * 兜底：
 * - 上报时只直接套用**终态**规则（expired / gone）；retry 规则只在 AI 首次处理时用，
 *   免得「重试 → 又撞同一页 → 按规则再重试」无限循环；
 * - 每种异常自动交 AI 最多 2 次（anomalies.ai_attempts），之后只推送交人；手动点按钮不受限；
 * - AI 不可用 / 回复不合格 / 判断要写代码 → 留在诊断页并（限频）推送。
 */
import { eq, inArray, sql } from "drizzle-orm";
import { db, schema } from "@/db/index.ts";
import { askBridgeJson, bridgeConfigured } from "@/lib/bridge.ts";
import { pageSignature, saveRule, touchRule } from "@/lib/ai-rules.ts";
import { publish } from "@/lib/events.ts";

export const ANOMALY_AUTO_MAX = 2;

export type PageAction = "retry" | "expired" | "gone" | "alreadyEntered" | "needsCode";
const ACTIONS: readonly PageAction[] = ["retry", "expired", "gone", "alreadyEntered", "needsCode"];

export interface PageVerdict {
  action: PageAction;
  reason: string;
  by: "fixed" | "rule" | "ai";
}

interface PageInfo {
  url: string;
  title: string;
}

/**
 * Cloudflare 的拒绝页 / 验证等待页。只认标题，正文里提到 Cloudflare 的普通页面不算。
 * ⚠️ 验证页标题跟随浏览器语言：runner 用日语，看到的是「しばらくお待ちください...」。
 */
export function isBlockPage(title: string): boolean {
  return /Attention Required!.*Cloudflare|^Just a moment|^しばらくお待ちください(\.{3}|…)$/i.test(title.trim());
}

/** 固定判定：特征明确、不需要 AI 的两类页面 */
export function classifyKnownPage(d: PageInfo): PageVerdict | null {
  const title = d.title.trim();
  if (isBlockPage(title) || /^ERROR: The request could not be satisfied/i.test(title)) {
    return { action: "retry", reason: `被站点临时拦截（${title.slice(0, 40)}）`, by: "fixed" };
  }
  let path = "";
  try {
    path = new URL(d.url).pathname;
  } catch {
    return null;
  }
  if (/^\/brands\/\d+\/?$/.test(path)) {
    return { action: "gone", reason: "活动页已撤下，跳到了品牌首页", by: "fixed" };
  }
  return null;
}

function ruleFor(d: PageInfo): { action: PageAction; reason: string | null; signature: string } | null {
  const signature = pageSignature(d);
  const r = db.select().from(schema.aiRules).where(eq(schema.aiRules.signature, signature)).get();
  if (!r || !(ACTIONS as readonly string[]).includes(r.answer)) return null;
  return { action: r.answer as PageAction, reason: r.reason, signature };
}

/** 上报时可以直接套用的判定：固定判定，或终态（expired / gone）规则 */
export function verdictAtReport(d: PageInfo): PageVerdict | null {
  const fixed = classifyKnownPage(d);
  if (fixed) return fixed;
  const rule = ruleFor(d);
  if (rule && (rule.action === "expired" || rule.action === "gone")) {
    touchRule(rule.signature);
    return { action: rule.action, reason: `按规则：${rule.reason ?? rule.action}`, by: "rule" };
  }
  return null;
}

type Tx = Pick<typeof db, "update">;

/** 把判定落到一条「账号 × 奖品」记录上；needsCode 不动（继续挂在诊断页） */
export function applyVerdictToRow(tx: Tx, rowId: string, v: PageVerdict): void {
  const now = new Date().toISOString();
  switch (v.action) {
    case "retry":
      tx.update(schema.accountPresents)
        .set({ status: "pending", error: `${v.reason}，下一轮自动重试`, updatedAt: now })
        .where(eq(schema.accountPresents.id, rowId))
        .run();
      return;
    case "expired":
    case "gone":
      tx.update(schema.accountPresents)
        .set({ status: v.action, error: v.reason, updatedAt: now })
        .where(eq(schema.accountPresents.id, rowId))
        .run();
      return;
    case "alreadyEntered":
      tx.update(schema.accountPresents)
        .set({ status: "alreadyEntered", error: null, updatedAt: now })
        .where(eq(schema.accountPresents.id, rowId))
        .run();
      return;
    case "needsCode":
      return;
  }
}

/** 仍卡在 unknownPattern、且现场属于这个指纹的记录 */
function stuckRows(fingerprint: string): { id: string; presentId: string }[] {
  return db
    .select({ id: schema.accountPresents.id, presentId: schema.accountPresents.presentId, diagnostics: schema.accountPresents.diagnostics })
    .from(schema.accountPresents)
    .where(eq(schema.accountPresents.status, "unknownPattern"))
    .all()
    .filter((r) => {
      if (!r.diagnostics) return false;
      try {
        const d = JSON.parse(r.diagnostics) as { fingerprint?: string; url?: string };
        return (d.fingerprint || d.url) === fingerprint;
      } catch {
        return false;
      }
    });
}

function noteOf(v: PageVerdict): string {
  const who = v.by === "ai" ? "AI 判断" : v.by === "rule" ? "按规则" : "固定判定";
  const what: Record<PageAction, string> = {
    retry: "重新投递",
    expired: "已结束",
    gone: "已下架",
    alreadyEntered: "已应募",
    needsCode: "需要补写 pattern",
  };
  return `${who}：${what[v.action]}${v.reason ? `（${v.reason}）` : ""}`;
}

/** 把判定套用到整种异常：受影响记录落状态，异常本身记结论（needsCode 以外标为已处理） */
function settle(fingerprint: string, v: PageVerdict, bumpAi: boolean): number {
  const rows = stuckRows(fingerprint);
  const now = new Date().toISOString();
  db.transaction((tx) => {
    for (const r of rows) applyVerdictToRow(tx, r.id, v);
    tx.update(schema.anomalies)
      .set({
        aiVerdict: v.action,
        aiNote: noteOf(v),
        ...(bumpAi ? { aiAttempts: sql`${schema.anomalies.aiAttempts} + 1` } : {}),
        resolvedAt: v.action === "needsCode" ? null : now,
      })
      .where(eq(schema.anomalies.fingerprint, fingerprint))
      .run();
  });
  publish("queue");
  return v.action === "needsCode" ? 0 : rows.length;
}

const SYSTEM = `你在帮用户维护一个日本 @COSME 抽奖自动应募程序。runner 用浏览器打开奖品的应募链接，按已知的页面模式（pattern）一步步走；这次落到的页面没有任何 pattern 认领，于是安全中止并回传了现场。请判断这个页面是什么、下一步怎么办。
可选动作：
- "retry"：瞬时问题，下一轮重试即可（风控/验证页、CDN 错误、空白页、加载失败、维护中、被临时弹回首页）。
- "expired"：页面明确表示募集已结束（受付終了、応募期間は終了、キャンペーンは終了 等）。
- "gone"：活动页已被撤下：跳到了不相关的页面（品牌首页、站点首页、文章列表、404），且页面上没有这个奖品的应募入口。
- "alreadyEntered"：页面有明确证据显示这个账号已经应募过（応募済み 等）。
- "needsCode"：这是一个仍然有效的应募页面，只是版式 runner 不认识，需要人补写 pattern。
bodyExcerpt 只是正文开头一段，后面可能被截断，没看到结束文案不代表还在募集。
拿不准时：页面上能看到这个奖品的应募入口 / 按钮 / 表单 → needsCode；看不到 → retry。
只输出一个 JSON 对象，不要任何其他文字：
{"action":"retry|expired|gone|alreadyEntered|needsCode","reason":"一句中文，依据是什么"}`;

export type AnomalyOutcome = "resolved" | "needsCode" | "unavailable" | "badOutput" | "noop";

export interface AnomalyResult {
  outcome: AnomalyOutcome;
  /** 被落状态的「账号 × 奖品」记录数 */
  affected: number;
  note: string | null;
}

const inflight = new Set<string>();

/**
 * 处理一种异常。`manual`：用户点的按钮——不看自动次数上限，已处理的也重新判断。
 */
export async function solveAnomaly(fingerprint: string, opts: { manual?: boolean } = {}): Promise<AnomalyResult> {
  if (inflight.has(fingerprint)) return { outcome: "noop", affected: 0, note: null };
  inflight.add(fingerprint);
  try {
    const a = db.select().from(schema.anomalies).where(eq(schema.anomalies.fingerprint, fingerprint)).get();
    if (!a) return { outcome: "noop", affected: 0, note: null };
    if (a.resolvedAt && !opts.manual) return { outcome: "noop", affected: 0, note: null };
    if (!opts.manual && (a.aiVerdict === "needsCode" || a.aiAttempts >= ANOMALY_AUTO_MAX)) {
      return { outcome: "needsCode", affected: 0, note: a.aiNote };
    }
    const page = { url: a.url, title: a.title };

    // 1. 固定判定
    const fixed = classifyKnownPage(page);
    if (fixed) return { outcome: "resolved", affected: settle(fingerprint, fixed, false), note: noteOf(fixed) };

    // 2. 规则（只在首次；按规则处置后又撞上同一页 → 改问 AI）
    const rule = a.aiAttempts === 0 ? ruleFor(page) : null;
    if (rule) {
      touchRule(rule.signature);
      const v: PageVerdict = { action: rule.action, reason: rule.reason ?? "", by: "rule" };
      const n = settle(fingerprint, v, true);
      return { outcome: v.action === "needsCode" ? "needsCode" : "resolved", affected: n, note: noteOf(v) };
    }

    // 3. AI
    if (!bridgeConfigured()) return { outcome: "unavailable", affected: 0, note: null };
    const ids = [...new Set(stuckRows(fingerprint).map((r) => r.presentId))].slice(0, 5);
    const affected =
      ids.length === 0
        ? []
        : db
            .select({ name: schema.presents.name, brand: schema.presents.brand, link: schema.presents.link, period: schema.presents.period })
            .from(schema.presents)
            .where(inArray(schema.presents.id, ids))
            .all();
    const elements = (JSON.parse(a.elements) as { tag?: string; type?: string | null; text?: string }[])
      .slice(0, 60)
      .map((e) => `${e.tag ?? ""}${e.type ? `[${e.type}]` : ""} ${(e.text ?? "").slice(0, 60)}`)
      .join("\n");
    const user = JSON.stringify({
      landedUrl: a.url,
      title: a.title,
      presents: affected,
      triedPatterns: JSON.parse(a.triedPatterns) as unknown,
      bodyExcerpt: a.bodyExcerpt.slice(0, 3000),
      elements: elements.slice(0, 4000),
      seenCount: a.seenCount,
    });
    const res = await askBridgeJson(SYSTEM, user);
    if (!res.ok) {
      db.update(schema.anomalies)
        .set({ aiAttempts: sql`${schema.anomalies.aiAttempts} + 1` })
        .where(eq(schema.anomalies.fingerprint, fingerprint))
        .run();
      return { outcome: res.reason === "badOutput" ? "badOutput" : "unavailable", affected: 0, note: res.detail };
    }
    const out = res.json as { action?: unknown; reason?: unknown };
    if (typeof out.action !== "string" || !(ACTIONS as readonly string[]).includes(out.action)) {
      return { outcome: "badOutput", affected: 0, note: null };
    }
    const v: PageVerdict = {
      action: out.action as PageAction,
      reason: typeof out.reason === "string" ? out.reason.slice(0, 200) : "",
      by: "ai",
    };
    // 「已应募」看个案证据，不沉淀成规则
    if (v.action !== "alreadyEntered") {
      saveRule({ kind: "page", signature: pageSignature(page), prompt: `${a.title} — ${a.url}`.slice(0, 200), answer: v.action, reason: v.reason, source: "ai" });
    }
    const n = settle(fingerprint, v, true);
    return { outcome: v.action === "needsCode" ? "needsCode" : "resolved", affected: n, note: noteOf(v) };
  } finally {
    inflight.delete(fingerprint);
  }
}

/**
 * 全量清理（诊断页「全部交给 AI」）：
 * 1. 卡住的记录先过固定判定与终态规则（同步，立刻生效）；
 * 2. 未处理的异常里能固定判定的直接标为已处理；
 * 3. 剩下的逐个交 AI（后台顺序跑，不拖住请求）。
 */
export function sweepAnomalies(): { rows: number; anomalies: number; queued: number } {
  let rows = 0;
  const stuck = db
    .select({ id: schema.accountPresents.id, diagnostics: schema.accountPresents.diagnostics })
    .from(schema.accountPresents)
    .where(eq(schema.accountPresents.status, "unknownPattern"))
    .all();
  db.transaction((tx) => {
    for (const r of stuck) {
      if (!r.diagnostics) continue;
      let d: { url?: string; title?: string };
      try {
        d = JSON.parse(r.diagnostics) as { url?: string; title?: string };
      } catch {
        continue;
      }
      const v = verdictAtReport({ url: d.url ?? "", title: d.title ?? "" });
      if (!v) continue;
      applyVerdictToRow(tx, r.id, v);
      rows++;
    }
  });

  let anomalies = 0;
  const open = db.select().from(schema.anomalies).all().filter((a) => !a.resolvedAt);
  const forAi: string[] = [];
  for (const a of open) {
    const v = verdictAtReport({ url: a.url, title: a.title });
    if (v) {
      settle(a.fingerprint, v, false);
      anomalies++;
    } else if (a.aiVerdict !== "needsCode" && a.aiAttempts < ANOMALY_AUTO_MAX) {
      forAi.push(a.fingerprint);
    }
  }
  if (forAi.length > 0 && bridgeConfigured()) {
    void (async () => {
      for (const fp of forAi) await solveAnomaly(fp).catch(() => undefined);
    })();
  }
  publish("queue");
  return { rows, anomalies, queued: bridgeConfigured() ? forAi.length : 0 };
}
