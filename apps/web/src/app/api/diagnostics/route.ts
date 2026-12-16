/**
 * GET /api/diagnostics —— 汇总「没认出来的东西」，供补写 pattern / 解析器。
 *
 * 三个来源：
 * 1. **异常聚合表**（主）——按指纹去重的现场：一种异常一份，带出现次数、
 *    受影响奖品数、截图或 HTML 快照。127 个奖品撞同一登录墙 → 这里只有 1 条。
 * 2. 最近 scan 任务结果里 recognized=false 的来源报告 —— 列表页版式没认出来
 * 3. （兼容）尚未并入聚合表的旧 account_presents.diagnostics
 *
 * 这是「遇到没见过的就反馈」机制的最后一环：不看得到，落库也没用。
 */
import { NextResponse } from "next/server";
import { desc, eq } from "drizzle-orm";
import { PatternDiagnostics } from "@cosme/contract";
import { db, schema } from "@/db/index.ts";
import { unrecognizedSources } from "@/lib/source-solve.ts";

export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse> {
  // ── 0. 异常聚合（主视图）：一种异常一条，带次数与受影响奖品 ──
  const anomalyRows = db
    .select()
    .from(schema.anomalies)
    .orderBy(desc(schema.anomalies.lastSeenAt))
    .all()
    .filter((a) => !a.resolvedAt);

  // 每种异常影响了哪些奖品：按当前仍是 unknownPattern 的记录反查指纹
  const stuck = db
    .select({
      presentId: schema.accountPresents.presentId,
      accountId: schema.accountPresents.accountId,
      diagnostics: schema.accountPresents.diagnostics,
      name: schema.presents.name,
      brand: schema.presents.brand,
    })
    .from(schema.accountPresents)
    .leftJoin(schema.presents, eq(schema.presents.id, schema.accountPresents.presentId))
    .where(eq(schema.accountPresents.status, "unknownPattern"))
    .all();

  const anomalies = anomalyRows.map((a) => {
    const affected = stuck.filter((r) => {
      if (!r.diagnostics) return false;
      try {
        return (JSON.parse(r.diagnostics) as { fingerprint?: string }).fingerprint === a.fingerprint;
      } catch {
        return false;
      }
    });
    return {
      fingerprint: a.fingerprint,
      url: a.url,
      title: a.title,
      triedPatterns: JSON.parse(a.triedPatterns) as unknown,
      elements: JSON.parse(a.elements) as unknown,
      bodyExcerpt: a.bodyExcerpt,
      screenshot: a.screenshot,
      htmlSnapshot: a.htmlSnapshot,
      seenCount: a.seenCount,
      firstSeenAt: a.firstSeenAt,
      lastSeenAt: a.lastSeenAt,
      aiVerdict: a.aiVerdict,
      aiNote: a.aiNote,
      affected: affected.map((r) => ({
        presentId: r.presentId,
        accountId: r.accountId,
        name: r.name,
        brand: r.brand,
      })),
    };
  });

  // ── 1. draw 的未知模式 ──
  const rows = db
    .select({
      presentId: schema.accountPresents.presentId,
      accountId: schema.accountPresents.accountId,
      updatedAt: schema.accountPresents.updatedAt,
      diagnostics: schema.accountPresents.diagnostics,
      name: schema.presents.name,
      brand: schema.presents.brand,
      link: schema.presents.link,
    })
    .from(schema.accountPresents)
    .leftJoin(schema.presents, eq(schema.presents.id, schema.accountPresents.presentId))
    .where(eq(schema.accountPresents.status, "unknownPattern"))
    .all();

  const unknownPatterns = rows.map((r) => {
    const parsed = r.diagnostics ? PatternDiagnostics.safeParse(JSON.parse(r.diagnostics)) : null;
    return {
      presentId: r.presentId,
      accountId: r.accountId,
      name: r.name,
      brand: r.brand,
      link: r.link,
      updatedAt: r.updatedAt,
      diagnostics: parsed?.success ? parsed.data : null,
    };
  });

  // ── 2. scan 里没认出来的来源（附最近一次判断；判断早于这次扫描的不算数） ──
  const checks = new Map(db.select().from(schema.sourceChecks).all().map((c) => [c.source, c]));
  const sources = unrecognizedSources().map((s) => {
    const c = checks.get(s.source);
    const fresh = c && (!s.at || c.checkedAt >= s.at) ? c : null;
    return {
      source: s.source,
      note: s.note,
      at: s.at,
      diagnostics: s.diagnostics,
      verdict: fresh?.verdict ?? null,
      aiNote: fresh?.note ?? null,
    };
  });

  return NextResponse.json({
    anomalies,
    unknownPatterns,
    unrecognizedSources: sources,
  });
}
