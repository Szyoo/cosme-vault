/**
 * 模式：タイアップ汇总页（多品牌特集）—— 2026-12-10 依据 tu-19293（資生堂ベストコスメ特集）补写。
 *
 * 形态：`/tieup/<code>/page/page.html`（注意**不带** `/brands/<id>/`），页面上并列多个
 * 「<品牌>に応募」按钮，每个都是一条 c.w1.to 追踪链，落到该品牌自己的标准 PR 页
 * `/brands/<id>/tieup/<code>/page.html`——也就是 tieup-campaign 模式认识的页面。
 * 实测 12 个按钮（id=18351～18362），各是一个独立的抽奖。
 *
 * 做法：在同一个任务里依次打开每个子活动，交给 tieup-campaign 走完，最后汇总成一个结论。
 * - 重跑安全：已投过的子活动会在问卷页被识别为已应募、什么都不提交（见 is-enq-survey），
 *   所以可以分轮推进——单轮超过时间预算就回报 pending，下一轮从头再走，已投的秒过。
 * - 汇总优先级：needsChoice（合并各子活动待选的题）> failed > drawn > alreadyEntered > expired。
 *   子活动遇到未知页面记为 failed（带上是哪一个），交 AI / 人看，而不是把整页报成未知。
 */
import type { Page } from "playwright";
import type { PendingChoice } from "@cosme/contract";
import { classifyPage } from "../page-kind.ts";
import { tieupCampaignPattern } from "./tieup-campaign.ts";
import type { FlowPattern, PatternContext, PatternOutcome, Recognition } from "./types.ts";

const HUB_URL = /\/\/www\.cosme\.net\/tieup\/[^/]+\/page\/page\.html/;
/** 单轮时间预算：runner 的任务上限是 10 分钟，留足余量给最后一个子活动与上报 */
const BUDGET_MS = 6 * 60 * 1000;

interface SubLink {
  label: string;
  href: string;
}

async function subLinks(page: Page): Promise<SubLink[]> {
  const links = await page.$$eval('a[href*="c.w1.to"]', (as) =>
    as
      .map((a) => ({ label: (a as HTMLElement).innerText.trim(), href: (a as HTMLAnchorElement).href }))
      .filter((x) => /応募/.test(x.label)),
  );
  // 同一链接可能出现多次（PC / SP 版位），按 href 去重
  const seen = new Set<string>();
  return links.filter((l) => (seen.has(l.href) ? false : (seen.add(l.href), true)));
}

export const tieupHubPattern: FlowPattern = {
  name: "tieup-hub",
  describes: "タイアップ汇总页：逐个打开「<品牌>に応募」子活动，接力 tieup-campaign，汇总结论",

  async recognize(page: Page): Promise<Recognition> {
    const url = page.url();
    if (!HUB_URL.test(url)) {
      return { matched: false, reason: `URL 不匹配 /tieup/<code>/page/page.html（当前 ${url}）` };
    }
    // 按钮由脚本渲染（静态 HTML 里一个都没有），等它出来再数
    await page.waitForSelector('a[href*="c.w1.to"]', { timeout: 10_000 }).catch(() => undefined);
    const n = (await subLinks(page)).length;
    if (n === 0) return { matched: false, reason: "汇总页上没有含「応募」的追踪链按钮" };
    return { matched: true };
  },

  async execute(page: Page, ctx: PatternContext): Promise<PatternOutcome> {
    const started = Date.now();
    const links = await subLinks(page);
    await ctx.log(`汇总页共 ${links.length} 个子活动：${links.map((l) => l.label).join("、")}`);

    const results: { label: string; outcome: PatternOutcome }[] = [];
    for (const [i, link] of links.entries()) {
      if (i > 0 && Date.now() - started > BUDGET_MS) {
        await ctx.log(`本轮时间用完，已处理 ${i}/${links.length} 个，余下下一轮继续（已投的会自动跳过）`, "warn");
        return { status: "pending", reason: `汇总页 ${links.length} 个子活动，本轮处理了 ${i} 个，余下下一轮继续` };
      }
      await ctx.log(`── 子活动 ${i + 1}/${links.length}：${link.label}`);
      await ctx.pace();
      await page.goto(link.href, { waitUntil: "domcontentloaded", timeout: 40_000 }).catch(() => undefined);
      await page.waitForURL((u) => u.hostname.endsWith("cosme.net"), { timeout: 25_000 }).catch(() => undefined);

      // 子活动自己的已结束 / 登录墙：各按各的结论
      const kind = await classifyPage(page);
      if (kind.kind === "loginWall") {
        await ctx.log(`账号未登录（${kind.evidence}）`, "error");
        return { status: "failed", reason: kind.evidence };
      }
      if (kind.kind === "ended" || kind.kind === "notFound") {
        await ctx.log(`${link.label}：${kind.evidence}`);
        results.push({ label: link.label, outcome: { status: kind.kind === "ended" ? "expired" : "gone", reason: kind.evidence } });
        continue;
      }

      const rec = await tieupCampaignPattern.recognize(page);
      if (!rec.matched) {
        await ctx.log(`${link.label}：落点不是标准 PR 页（${page.url()}），跳过`, "warn");
        results.push({ label: link.label, outcome: { status: "failed", reason: `落点不是标准 PR 页：${page.url()}` } });
        continue;
      }
      // 每个子活动用独立的配图槽位，选项配图不串台
      const sub: PatternContext = { ...ctx, optionImageUrls: undefined, candidateImageUrls: undefined };
      const out = await tieupCampaignPattern.execute(page, sub).catch(
        (e: unknown): PatternOutcome => ({ status: "failed", reason: e instanceof Error ? e.message : String(e) }),
      );
      if (sub.surveyCapture) ctx.surveyCapture = sub.surveyCapture;
      await ctx.log(`${link.label}：${out.status}${out.reason ? `（${out.reason}）` : ""}`);
      results.push({ label: link.label, outcome: out });
    }

    return summarize(results);
  },
};

function summarize(results: { label: string; outcome: PatternOutcome }[]): PatternOutcome {
  const by = (s: string) => results.filter((r) => r.outcome.status === s);
  const counts = ["drawn", "alreadyEntered", "expired", "gone", "needsChoice", "failed", "unknownPattern"]
    .map((s) => [s, by(s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${s}×${n}`)
    .join(" ");

  const choices = by("needsChoice");
  if (choices.length > 0) {
    const pending: PendingChoice[] = choices.flatMap((r) =>
      (r.outcome.pendingChoices ?? []).map((c) => ({ ...c, prompt: `【${r.label}】${c.prompt}` })),
    );
    return { status: "needsChoice", pendingChoices: pending, reason: `汇总页子活动：${counts}` };
  }
  const bad = [...by("failed"), ...by("unknownPattern")];
  if (bad.length > 0) {
    return {
      status: "failed",
      reason: `汇总页子活动：${counts}；未完成：${bad.map((r) => `${r.label}（${r.outcome.reason ?? r.outcome.status}）`).join("、")}`,
    };
  }
  if (by("drawn").length > 0) return { status: "drawn", reason: `汇总页子活动：${counts}` };
  if (by("alreadyEntered").length > 0) return { status: "alreadyEntered", reason: `汇总页子活动：${counts}` };
  if (by("expired").length > 0) return { status: "expired", reason: `汇总页子活动全部结束：${counts}` };
  return { status: "gone", reason: `汇总页子活动：${counts}` };
}
