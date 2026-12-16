/**
 * 「交给 AI」：让 AI 处理原本要人工确认的两类投递，处理完自动重新投入。
 *
 * 1. needsChoice（问卷里必须选的题）：把奖品信息、题干与选项交给 AI，回 JSON 选择，
 *    校验后套用到该奖品所有挂起账号并重投（lib/choices.ts）。
 * 2. failed（投递失败 / 结果未知）：把错误与最近一次投递的 runner 日志交给 AI，
 *    回 retry（重投）/ alreadyEntered（站点已应募）/ giveUp（交人）。
 *
 * 自动处理（runner 上报后触发）每条记录最多 2 次（ai_attempts），防「重投 → 又失败 → 再交 AI」循环；
 * 手动点按钮不受次数限制。bridge 没配置 / 不在线 / 输出不合格 → 原流程（Bark 推送让人处理）不受影响。
 * 登录墙造成的失败不用问 AI：会话恢复了就直接重投（确定性规则）。
 *
 * 规则沉淀（lib/ai-rules.ts）：AI 或人答过的题按「题干 + 选项文本」存成规则，下次同一道题直接套用，
 * 只把规则答不了的题交给 AI。兜底：
 * - 规则答案必须与当前某个选项文本完全一致才用；
 * - 首次（ai_attempts=0）才用规则；按规则答了仍被退回 → 第二次跳过规则直接问 AI，AI 的新答案覆盖旧规则；
 * - 自动处理封顶 2 次；AI 不可用 / 不合格 / 判断要人 → Bark 推送交人。
 * 规则不依赖 bridge：没配 AI 时，人选过的题照样自动套用。
 */
import { and, desc, eq } from "drizzle-orm";
import { PendingChoice } from "@cosme/contract";
import { db, schema } from "@/db/index.ts";
import { askBridgeJson, bridgeConfigured } from "@/lib/bridge.ts";
import { applyChoices } from "@/lib/choices.ts";
import { dispatchResolvedDraw } from "@/lib/dispatch.ts";
import { isLoginNeeded } from "@/lib/session.ts";
import { publish } from "@/lib/events.ts";
import {
  choiceSignature,
  failureRule,
  failureSignature,
  ruleAnswer,
  saveChoiceRules,
  saveRule,
  touchRule,
} from "@/lib/ai-rules.ts";

export const AUTO_MAX_ATTEMPTS = 2;

export function aiEnabled(): boolean {
  return bridgeConfigured();
}

export type SolveOutcome =
  | "choiceApplied" // 选好了并已重投
  | "retried" // 已重新投递
  | "markedEntered" // 判定站点已应募
  | "gaveUp" // AI 判断需要人处理
  | "unavailable" // AI 暂不可用（bridge 离线 / 超时 / 额度）
  | "badOutput" // AI 回复不合格
  | "loginNeeded" // 账号还没登录，先去登录
  | "noop"; // 无事可做（已被处理）

export interface SolveResult {
  outcome: SolveOutcome;
  note: string | null;
}

/** 同一奖品 / 记录同时只处理一次（自动触发与手动点击、两个账号的上报会撞车） */
const inflight = new Set<string>();

function setNote(accountId: string, presentId: string, note: string | null, bump = true): void {
  const row = db
    .select({ id: schema.accountPresents.id, n: schema.accountPresents.aiAttempts })
    .from(schema.accountPresents)
    .where(and(eq(schema.accountPresents.accountId, accountId), eq(schema.accountPresents.presentId, presentId)))
    .get();
  if (!row) return;
  db.update(schema.accountPresents)
    .set({ aiNote: note, aiAttempts: bump ? row.n + 1 : row.n })
    .where(eq(schema.accountPresents.id, row.id))
    .run();
}

const CHOICE_SYSTEM = `你在帮用户自动完成日本 @COSME 的抽奖应募。应募流程里有些必选题 runner 无法自动回答，需要你替用户选。
规则：
- 奖品选择题（选哪个商品 / 色号 / 套装）：任选其一即可，优先选更主流、更不容易缺货的那个。
- 问卷题（使用经验、购买场所、价格带、肤质等）：选一个最常见、最中性的回答；有「使用していない」「その他」之类的兜底项时，除非题干明显要求，不要选它们。
- 涉及个人隐私或不可逆承诺的题（身份证明、付款、住址等）不要猜，返回空 selections 并在 reason 写明。
- 必须覆盖给出的每一道题，option id 必须原样取自该题的选项。
只输出一个 JSON 对象，不要任何其他文字：
{"selections":{"<questionId>":"<optionId>"},"reason":"一句中文，说明你为什么这样选"}`;

/** 处理某奖品上挂起的选择题 */
export async function solveNeedsChoice(presentId: string): Promise<SolveResult> {
  const key = `choice:${presentId}`;
  if (inflight.has(key)) return { outcome: "noop", note: null };
  inflight.add(key);
  try {
    const rows = db
      .select()
      .from(schema.accountPresents)
      .where(and(eq(schema.accountPresents.presentId, presentId), eq(schema.accountPresents.status, "needsChoice")))
      .all();
    const row = rows.find((r) => r.pendingChoices);
    if (!row) return { outcome: "noop", note: null };
    const present = db.select().from(schema.presents).where(eq(schema.presents.id, presentId)).get();

    const parsed = PendingChoice.array().safeParse(JSON.parse(row.pendingChoices!));
    if (!parsed.success || parsed.data.length === 0) return { outcome: "badOutput", note: null };
    const choices = parsed.data;

    // 1. 先按规则作答（只在首次；按规则答过还被退回就说明规则不对，跳过它问 AI）
    const firstTry = rows.every((r) => r.aiAttempts === 0);
    const selections: Record<string, string> = {};
    const byRule: string[] = [];
    if (firstTry) {
      for (const c of choices) {
        const id = ruleAnswer(c);
        if (id) {
          selections[c.questionId] = id;
          byRule.push(c.questionId);
        }
      }
    }
    const open = choices.filter((c) => !selections[c.questionId]);
    const readable = () =>
      choices
        .map((c) => c.options.find((o) => o.id === selections[c.questionId])?.text ?? selections[c.questionId])
        .join(" / ");

    if (open.length === 0) {
      for (const c of choices) touchRule(choiceSignature(c));
      const note = `按规则作答：${readable()}`;
      for (const r of rows) setNote(r.accountId, presentId, note);
      const jobs = applyChoices(presentId, selections, note);
      publish("queue");
      return { outcome: jobs.length > 0 ? "choiceApplied" : "noop", note };
    }
    if (!bridgeConfigured()) return { outcome: "unavailable", note: null };

    // 2. 规则答不了的题交给 AI
    const user = JSON.stringify({
      present: {
        name: present?.name ?? presentId,
        brand: present?.brand ?? null,
        period: present?.period ?? null,
        quantity: present?.quantity ?? null,
      },
      questions: open.map((c) => ({
        questionId: c.questionId,
        prompt: c.prompt,
        options: c.options.map((o) => ({ id: o.id, text: o.text })),
        referenceImageCount: c.referenceImages?.length ?? 0,
      })),
    });
    const res = await askBridgeJson(CHOICE_SYSTEM, user);
    if (!res.ok) {
      for (const r of rows) setNote(r.accountId, presentId, null);
      return { outcome: res.reason === "badOutput" ? "badOutput" : "unavailable", note: res.detail };
    }

    const out = res.json as { selections?: Record<string, unknown>; reason?: unknown };
    for (const c of open) {
      const picked = out.selections?.[c.questionId];
      if (typeof picked !== "string" || !c.options.some((o) => o.id === picked)) {
        const reason = typeof out.reason === "string" ? out.reason : null;
        for (const r of rows) setNote(r.accountId, presentId, reason ? `AI 未作答：${reason}` : null);
        return { outcome: "gaveUp", note: reason };
      }
      selections[c.questionId] = picked;
    }

    const reason = typeof out.reason === "string" ? out.reason.slice(0, 200) : "";
    // AI 的答案沉淀成规则（覆盖可能答错的旧规则），下次同一道题不再问 AI
    saveChoiceRules(open, selections, "ai", reason);
    for (const id of byRule) {
      const c = choices.find((x) => x.questionId === id);
      if (c) touchRule(choiceSignature(c));
    }
    const note = `AI 选择：${readable()}${reason ? `（${reason}）` : ""}`;
    // 先记次数（套用选择会把状态改回 pending，之后 row 仍在）
    for (const r of rows) setNote(r.accountId, presentId, note);
    const jobs = applyChoices(presentId, selections, note);
    publish("queue");
    return { outcome: jobs.length > 0 ? "choiceApplied" : "noop", note };
  } finally {
    inflight.delete(key);
  }
}

const FAIL_SYSTEM = `你在帮用户排查日本 @COSME 抽奖应募的一次失败，并决定下一步。背景：
- runner 用浏览器自动应募。重新投递是安全的：若站点其实已应募过，runner 会在问卷页识别出来（没有题目也没有送信按钮）并跳过，不会重复提交。
- 「结果未知」（runner 中途崩溃 / 超时未上报）时无法确认是否已提交。
可选动作：
- "retry"：重新投递。适合瞬时问题（超时、网络、页面加载失败、登录刚恢复、被临时弹回）。
- "alreadyEntered"：日志里有明确证据显示站点已应募 / 已提交成功。
- "giveUp"：需要人处理（页面结构变了、反复同类错误、需要新的业务判断、疑似被站点限制）。
只输出一个 JSON 对象，不要任何其他文字：
{"action":"retry|alreadyEntered|giveUp","reason":"一句中文，依据是什么"}`;

function recentLogs(accountId: string, presentId: string): string {
  const jobs = db
    .select({ id: schema.jobs.id, payload: schema.jobs.payload, error: schema.jobs.error, createdAt: schema.jobs.createdAt })
    .from(schema.jobs)
    .where(eq(schema.jobs.kind, "draw"))
    .orderBy(desc(schema.jobs.createdAt))
    .limit(400)
    .all();
  const job = jobs.find((j) => {
    try {
      const p = JSON.parse(j.payload) as { accountId?: string; presentId?: string };
      return p.accountId === accountId && p.presentId === presentId;
    } catch {
      return false;
    }
  });
  if (!job) return "（没有找到该次投递的日志）";
  const logs = db
    .select({ at: schema.runnerLogs.at, level: schema.runnerLogs.level, text: schema.runnerLogs.text })
    .from(schema.runnerLogs)
    .where(eq(schema.runnerLogs.jobId, job.id))
    .orderBy(schema.runnerLogs.id)
    .all()
    .slice(-40);
  return logs.map((l) => `[${l.level}] ${l.text}`).join("\n").slice(0, 6000);
}

/** 登录墙造成的失败：会话恢复了就直接重投，不必问 AI */
function isLoginWallError(error: string | null): boolean {
  return !!error && /授权服务器|登录墙文案|账号未登录/.test(error);
}

/** 处理一条失败（failed）的投递 */
export async function solveFailed(
  accountId: string,
  presentId: string,
  /** `now`：用户点了这一条的按钮，判断可重投就立刻投；否则只放回待抽，由定时批次按限量投 */
  opts: { now?: boolean } = {},
): Promise<SolveResult> {
  const key = `fail:${accountId}:${presentId}`;
  if (inflight.has(key)) return { outcome: "noop", note: null };
  inflight.add(key);
  try {
    const row = db
      .select()
      .from(schema.accountPresents)
      .where(and(eq(schema.accountPresents.accountId, accountId), eq(schema.accountPresents.presentId, presentId)))
      .get();
    if (!row || row.status !== "failed") return { outcome: "noop", note: null };

    const requeue = (note: string): SolveResult => {
      const now = new Date().toISOString();
      db.update(schema.accountPresents)
        .set({ status: "pending", error: null, updatedAt: now })
        .where(eq(schema.accountPresents.id, row.id))
        .run();
      if (opts.now) {
        const choices = row.resolvedChoices ? (JSON.parse(row.resolvedChoices) as Record<string, string>) : {};
        dispatchResolvedDraw(accountId, presentId, choices);
      }
      publish("queue");
      return { outcome: "retried", note };
    };

    if (isLoginWallError(row.error)) {
      if (isLoginNeeded(accountId)) return { outcome: "loginNeeded", note: null };
      const note = "登录已恢复，自动重新投递";
      setNote(accountId, presentId, note);
      return requeue(note);
    }

    // 同类失败（错误指纹相同）处理过 → 按规则直接处置（只在首次；重投后又失败就改问 AI）
    const sig = failureSignature(row.pattern, row.error);
    const rule = row.aiAttempts === 0 ? failureRule(sig) : null;
    if (rule?.answer === "retry") {
      touchRule(sig);
      const note = `按规则重新投递${rule.reason ? `：${rule.reason}` : ""}`;
      setNote(accountId, presentId, note);
      return requeue(note);
    }
    if (rule?.answer === "giveUp") {
      touchRule(sig);
      const note = `按规则交人工处理${rule.reason ? `：${rule.reason}` : ""}`;
      setNote(accountId, presentId, note);
      return { outcome: "gaveUp", note };
    }
    if (!bridgeConfigured()) return { outcome: "unavailable", note: null };

    const present = db.select().from(schema.presents).where(eq(schema.presents.id, presentId)).get();
    const user = JSON.stringify({
      present: { name: present?.name ?? presentId, link: present?.link ?? null },
      pattern: row.pattern,
      error: row.error,
      recentLogs: recentLogs(accountId, presentId),
    });
    const res = await askBridgeJson(FAIL_SYSTEM, user);
    if (!res.ok) {
      setNote(accountId, presentId, null);
      return { outcome: res.reason === "badOutput" ? "badOutput" : "unavailable", note: res.detail };
    }
    const out = res.json as { action?: unknown; reason?: unknown };
    const reason = typeof out.reason === "string" ? out.reason.slice(0, 200) : "";
    switch (out.action) {
      case "retry": {
        saveRule({ kind: "failure", signature: sig, prompt: (row.error ?? "").slice(0, 200), answer: "retry", reason, source: "ai" });
        const note = `AI 判断重新投递${reason ? `：${reason}` : ""}`;
        setNote(accountId, presentId, note);
        return requeue(note);
      }
      case "alreadyEntered": {
        const note = `AI 判断站点已应募${reason ? `：${reason}` : ""}`;
        setNote(accountId, presentId, note);
        const now = new Date().toISOString();
        db.update(schema.accountPresents)
          .set({ status: "alreadyEntered", error: null, drawnAt: row.drawnAt ?? now, updatedAt: now })
          .where(eq(schema.accountPresents.id, row.id))
          .run();
        publish("queue");
        return { outcome: "markedEntered", note };
      }
      default: {
        // 「已应募」要看每次的具体证据，不沉淀成规则；「交人」可以
        saveRule({ kind: "failure", signature: sig, prompt: (row.error ?? "").slice(0, 200), answer: "giveUp", reason, source: "ai" });
        const note = `AI 建议人工处理${reason ? `：${reason}` : ""}`;
        setNote(accountId, presentId, note);
        return { outcome: "gaveUp", note };
      }
    }
  } finally {
    inflight.delete(key);
  }
}

/** 自动处理还有没有额度（任一账号记录没超过上限） */
export function autoAllowed(accountId: string, presentId: string): boolean {
  const row = db
    .select({ n: schema.accountPresents.aiAttempts })
    .from(schema.accountPresents)
    .where(and(eq(schema.accountPresents.accountId, accountId), eq(schema.accountPresents.presentId, presentId)))
    .get();
  return !!row && row.n < AUTO_MAX_ATTEMPTS;
}
