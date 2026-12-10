/**
 * 作答规则库：把 AI（或人）对某道题的回答按「题干 + 选项文本」签名存下，下次同一道题直接套用。
 *
 * 签名只用**文本**：选项 id 形如 q003_193779_001_r，每份问卷都不同；题干与选项文本才跨问卷稳定。
 * 套用时答案文本必须与当前某个选项**完全一致**，否则视为不匹配（宁可去问 AI，也不乱套）。
 */
import { eq, sql } from "drizzle-orm";
import type { PendingChoice } from "@cosme/contract";
import { db, schema } from "@/db/index.ts";

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

export function choiceSignature(c: Pick<PendingChoice, "prompt" | "options">): string {
  const opts = c.options.map((o) => norm(o.text)).sort();
  return `choice:${norm(c.prompt)}::${opts.join("|")}`;
}

/** 失败指纹：去掉 URL、长数字等每次都变的部分 */
export function failureSignature(pattern: string | null, error: string | null): string {
  const e = norm(error ?? "")
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/\d{3,}/g, "#")
    .slice(0, 200);
  return `failure:${pattern ?? "-"}::${e}`;
}

/**
 * 页面签名（诊断页异常）：标题 + 网址形态。数字一律抹成 #，查询串去掉——
 * 「品牌 A 的活动页」与「品牌 B 的活动页」形态相同，就能共用一条规则。
 */
export function pageSignature(d: { url: string; title: string }): string {
  let shape = d.url;
  try {
    const u = new URL(d.url);
    shape = `${u.host}${u.pathname}`;
  } catch {
    /* 非法网址原样用 */
  }
  shape = shape.replace(/\d+/g, "#");
  const title = norm(d.title).replace(/\d+/g, "#").slice(0, 120);
  return `page:${title}::${shape}`;
}

/** 按规则给一道题找答案（返回当前选项的 id）；没有规则或文本对不上返回 null */
export function ruleAnswer(c: PendingChoice): string | null {
  const rule = db.select().from(schema.aiRules).where(eq(schema.aiRules.signature, choiceSignature(c))).get();
  if (!rule) return null;
  const opt = c.options.find((o) => norm(o.text) === rule.answer);
  return opt ? opt.id : null;
}

export function touchRule(signature: string): void {
  db.update(schema.aiRules)
    .set({ hits: sql`${schema.aiRules.hits} + 1`, lastUsedAt: new Date().toISOString() })
    .where(eq(schema.aiRules.signature, signature))
    .run();
}

/** 写入 / 覆盖一条规则 */
export function saveRule(r: {
  kind: "choice" | "failure" | "page";
  signature: string;
  prompt: string;
  answer: string;
  reason?: string | null;
  source: "ai" | "manual";
}): void {
  const now = new Date().toISOString();
  db.insert(schema.aiRules)
    .values({ ...r, reason: r.reason ?? null, createdAt: now })
    .onConflictDoUpdate({
      target: schema.aiRules.signature,
      set: { answer: r.answer, reason: r.reason ?? null, source: r.source, createdAt: now },
    })
    .run();
}

/** 把一组选择（questionId → optionId）存成规则 */
export function saveChoiceRules(
  choices: PendingChoice[],
  selections: Record<string, string>,
  source: "ai" | "manual",
  reason?: string | null,
): void {
  for (const c of choices) {
    const opt = c.options.find((o) => o.id === selections[c.questionId]);
    if (!opt) continue;
    saveRule({ kind: "choice", signature: choiceSignature(c), prompt: norm(c.prompt), answer: norm(opt.text), reason, source });
  }
}

export function failureRule(signature: string): { answer: string; reason: string | null } | null {
  const r = db.select().from(schema.aiRules).where(eq(schema.aiRules.signature, signature)).get();
  return r ? { answer: r.answer, reason: r.reason } : null;
}
