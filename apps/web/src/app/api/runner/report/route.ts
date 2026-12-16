/**
 * POST /api/runner/report —— runner 上报任务最终结果。
 *
 * 落库后按副作用发推送：需要人工选择的奖品 → Bark 深链接到选择页；
 * 未知页面模式 → Bark 提醒去补 pattern。推送在事务外做（事务内不能 await）。
 */
import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { JobReport } from "@cosme/contract";
import { checkRunnerAuth } from "@/lib/runner-auth.ts";
import { applyReport } from "@/lib/queue.ts";
import { notifyNeedsChoice } from "@/lib/bark.ts";
import { pushOnce } from "@/lib/notify.ts";
import { notifyLoginNeeded, notifyLoginRecovered } from "@/lib/session.ts";
import { aiEnabled, autoAllowed, solveFailed, solveNeedsChoice } from "@/lib/ai-solve.ts";
import { solveAnomaly } from "@/lib/anomaly-solve.ts";
import { solveSource } from "@/lib/source-solve.ts";
import { notifySiteBlock } from "@/lib/site-block.ts";
import { db, schema } from "@/db/index.ts";
import { publish } from "@/lib/events.ts";

export async function POST(req: Request): Promise<NextResponse> {
  const denied = checkRunnerAuth(req);
  if (denied) return denied;

  const parsed = JobReport.safeParse(await req.json());
  if (!parsed.success) {
    return NextResponse.json({ error: "报告格式非法", detail: parsed.error.issues }, { status: 400 });
  }

  const effects = applyReport(parsed.data);
  const base = (process.env.PUBLIC_BASE_URL ?? "").replace(/\/$/, "");

  // 需要用户选择 → 推送深链接，手机点开即可选
  //
  // ⚠️ **同一奖品只推一次**（2026-09-09）：定时任务里两个账号会各自
  // 挂起同一个奖品，每个 draw 各上报一次 → 手机上收到两条同商品的通知、点进去
  // 要选两遍。选一次会推平所有挂起的账号（见 /api/choices 的 POST），
  // 所以第二条通知纯属噪音。
  //
  // 去重不能只在本次 report 内做——一次 report 只含一个 draw 的结果，
  // 两条通知来自**两次不同的 report**。判据是「除我之外，这个奖品上还有没有
  // 别的账号已经挂在 needsChoice」：A 先落地时没有别人 → 推；B 后落地时
  // A 还挂着 → 不推。若 A 已经选完（回 pending/drawn），B 就是唯一挂起的 → 照推。
  for (const item of effects.needsChoice) {
    const others = db
      .select({ accountId: schema.accountPresents.accountId })
      .from(schema.accountPresents)
      .where(
        and(
          eq(schema.accountPresents.presentId, item.presentId),
          eq(schema.accountPresents.status, "needsChoice"),
        ),
      )
      .all()
      .filter((r) => r.accountId !== item.accountId);
    if (others.length > 0) continue;

    const info = describe(item.accountId, item.presentId);
    const pushChoice = () =>
      notifyNeedsChoice({
        accountLabel: info.accountLabel,
        presentName: info.presentName,
        presentId: item.presentId,
        choiceUrl: `${base}/choices/${item.presentId}?account=${item.accountId}`,
      });

    // 还有自动额度 → 先按规则、再交 AI 选并自动重投，不打扰人；
    // AI 不可用 / 回复不合格 / 判断需要人 → 才回落到 Bark 推送。后台跑，不拖住 runner 的上报。
    // 规则不依赖 AI：人选过的题照样自动套用，所以这里只看自动额度
    if (autoAllowed(item.accountId, item.presentId)) {
      void solveNeedsChoice(item.presentId)
        .then((r) => (r.outcome === "choiceApplied" || r.outcome === "noop" ? undefined : pushChoice()))
        .catch(() => pushChoice());
    } else {
      await pushChoice();
    }
  }

  // 投递失败 → 交 AI 判断重投 / 已应募 / 交人；AI 说要人处理才推送
  for (const item of effects.failed) {
    if (!autoAllowed(item.accountId, item.presentId)) continue;
    const info = describe(item.accountId, item.presentId);
    const pushFailed = (why: string) =>
      pushOnce("failed", `${item.accountId}:${item.presentId}`, {
        title: "投递失败，需要人工确认",
        subtitle: info.accountLabel,
        body: `「${info.presentName}」${why}`,
        url: `${base}/`,
        group: info.accountLabel,
        level: "active",
      });
    void solveFailed(item.accountId, item.presentId)
      .then((r) => {
        if (r.outcome === "gaveUp") return pushFailed(r.note ?? "AI 建议人工处理");
        // 没配 AI 时保持原行为（不推送，首页提醒卡里交人）；配了却不可用才推
        if ((r.outcome === "unavailable" || r.outcome === "badOutput") && aiEnabled()) return pushFailed("AI 暂时无法判断");
        return undefined;
      })
      .catch(() => undefined);
  }

  // 未知页面模式 → 先交 AI 看现场（重试 / 已结束 / 已下架 / 已应募 / 要写代码），
  // 只有 AI 判断要补 pattern、或 AI 不可用时才推送。
  // 按**异常指纹**限频：同一种异常不管撞了多少个奖品，一周只推一条（见 lib/notify.ts）
  for (const item of effects.unknownPattern) {
    const info = describe(item.accountId, item.presentId);
    const pushUnknown = (why: string | null) =>
      pushOnce("unknown", item.fingerprint, {
        title: "遇到未知页面模式",
        subtitle: info.accountLabel,
        body: `「${info.presentName}」等已安全中止（这种页面累计 ${item.seenCount} 次），需补一个 pattern${why ? `。${why}` : ""}`,
        // ⚠️ 落点必须是真实存在的路由：这里曾写 `/presents`（根本没有这个页面），
        // 推送点开一律 404（用户从 Bark 点进来撞上了）。现场在诊断页。
        url: `${base}/diagnostics`,
        group: "诊断",
        level: "active",
      });
    if (!aiEnabled()) {
      await pushUnknown(null);
      continue;
    }
    void solveAnomaly(item.fingerprint)
      .then((r) => (r.outcome === "resolved" || r.outcome === "noop" ? undefined : pushUnknown(r.note)))
      .catch(() => pushUnknown(null));
  }

  // 列表来源一张卡都没解析到 → 自动判断原因；只有真要补解析器时才推送
  const outcome = parsed.data.outcome;
  if (outcome?.kind === "scan") {
    const bad = outcome.sourceReports.filter((r) => !r.recognized);
    void (async () => {
      for (const s of bad) {
        const r = await solveSource(s.source).catch(() => null);
        if (r?.outcome !== "needsCode") continue;
        await pushOnce("unknown", `source:${s.source}`, {
          title: "奖品列表版式变了",
          body: `来源「${s.source}」解析不到奖品，需补解析器。${r.note ?? ""}`,
          url: `${base}/diagnostics`,
          group: "诊断",
          level: "active",
        });
      }
    })();
  }

  // 站点拦截 / 放行 → 推送
  if (effects.siteBlock) await notifySiteBlock(effects.siteBlock);

  // 登录失效 / 恢复 → 推送（失效推一次，之后由定时批次限频重提醒）
  for (const accountId of effects.loginNeeded) await notifyLoginNeeded(accountId);
  for (const r of effects.loginRecovered) await notifyLoginRecovered(r.accountId, r.dispatched);

  publish("report");
    return NextResponse.json({ ok: true, dispatchedDraws: effects.dispatchedDraws });
}

/** 取账号名与奖品名用于通知文案 */
function describe(accountId: string, presentId: string): { accountLabel: string; presentName: string } {
  const account = db.select().from(schema.accounts).where(eq(schema.accounts.id, accountId)).get();
  const present = db.select().from(schema.presents).where(eq(schema.presents.id, presentId)).get();
  return { accountLabel: account?.label ?? accountId, presentName: present?.name ?? presentId };
}
