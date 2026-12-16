/**
 * POST /api/runs —— 「跑一轮」：给所有启用账号入队扫描任务。
 *
 * 扫描完成后 draw 任务会被自动派发（事件驱动，见 lib/queue.ts），
 * 因此定时任务只需周期性打这一个端点。
 *
 * 鉴权双通道：管理员会话，或 cron 容器的 `Authorization: Bearer <CRON_TOKEN>`。
 */
import { NextResponse } from "next/server";
import { desc } from "drizzle-orm";
import { startDrawOnly, startRun } from "@/lib/dispatch.ts";
import { requireUser } from "@/lib/auth.ts";
import { db, schema } from "@/db/index.ts";
import { getT } from "@/i18n/server.ts";
import { publish } from "@/lib/events.ts";
import { remindLoginNeeded } from "@/lib/session.ts";
import { startProbe } from "@/lib/probe.ts";
import { siteBlockedAt } from "@/lib/site-block.ts";

export const dynamic = "force-dynamic";

function hasCronToken(req: Request): boolean {
  const token = process.env.CRON_TOKEN;
  return !!token && req.headers.get("authorization") === `Bearer ${token}`;
}

export async function POST(req: Request): Promise<NextResponse> {
  const t = await getT();
  const cron = hasCronToken(req);
  if (!cron) {
    try {
      await requireUser();
    } catch {
      return NextResponse.json({ error: t.api.notLoggedIn }, { status: 401 });
    }
  }

  // mode：full=跑一轮（扫描+自动派发）/ scan=仅检测 / draw=仅抽取。
  // cron sidecar 不带 body → 默认 full，行为与从前一致。
  const body = (await req.json().catch(() => ({}))) as { mode?: string; accountId?: string };
  const mode = body.mode === "scan" || body.mode === "draw" ? body.mode : "full";
  const trigger = cron ? "cron" : "manual";
  // accountId 指定时只跑这一个账号（账号矩阵里的单账号按钮）
  const only = body.accountId;

  // 定时批次顺手提醒：账号还在等登录时，限频重推（登录失效期间不派发，不提醒就没人知道）
  if (cron) remindLoginNeeded();

  // 抽取暂停中（被拦截或接连异常）：定时批次只做每日试探，手动的直接说明原因
  if (siteBlockedAt()) {
    if (!cron) return NextResponse.json({ error: t.api.siteBlocked }, { status: 409 });
    const probe = startProbe("cron");
    publish("queue");
    return NextResponse.json({ mode, blocked: true, probe });
  }

  if (mode === "draw") {
    const results = startDrawOnly(trigger, only);
    const dispatched = results.reduce((n, r) => n + r.dispatched, 0);
    if (results.length === 0) {
      return NextResponse.json({ error: t.api.noRunnableAccount, dispatched: 0 }, { status: 409 });
    }
    if (dispatched === 0) {
      if (results.every((r) => r.paused)) {
        return NextResponse.json({ error: t.api.loginNeeded, dispatched: 0 }, { status: 409 });
      }
      if (results.some((r) => r.capped)) {
        return NextResponse.json({ error: t.api.drawCapped, dispatched: 0 }, { status: 409 });
      }
      // 没有可派发的不算错误场景，但要说清原因（都投过了/都已在队列里）
      return NextResponse.json({ error: t.api.nothingToDraw, dispatched: 0 }, { status: 409 });
    }
    publish("queue");
    return NextResponse.json({ mode, dispatched });
  }

  const started = startRun(trigger, mode === "scan", only);
  if (started.length === 0) {
    return NextResponse.json(
      { error: t.api.noRunnableAccount, started: [] },
      { status: 409 },
    );
  }
  publish("queue");
  return NextResponse.json({ mode, started });
}

/** GET /api/runs —— 最近任务概览，供首页展示 */
export async function GET(): Promise<NextResponse> {
  const jobs = db
    .select()
    .from(schema.jobs)
    .orderBy(desc(schema.jobs.createdAt))
    .limit(20)
    .all();
  return NextResponse.json({ jobs });
}
