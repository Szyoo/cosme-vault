/**
 * 诊断页「列表来源未识别」的自动判断：固定判定 → AI。
 *
 * 扫描某个来源时一张奖品卡都没解析到，原因可能是被站点拦截、没登录、当前真的没有募集，
 * 或者版式改了。只有最后一种要补解析器，其余下一轮扫描会自己再试，不该让人逐张看。
 *
 * 结论只说明原因，不改任何奖品数据。拦截与登录墙特征明确，不问 AI。
 * needsCode 对同一页面沿用上次结论；「没有募集」**不沿用**——版式改了标题照样不变，
 * 沿用会把真正的失效盖住，所以每轮都重新看现场。
 */
import { and, desc, eq } from "drizzle-orm";
import { ScanSourceReport } from "@cosme/contract";
import { db, schema } from "@/db/index.ts";
import { askBridgeJson, bridgeConfigured } from "@/lib/bridge.ts";
import { pageSignature } from "@/lib/ai-rules.ts";
import { classifyKnownPage } from "@/lib/anomaly-solve.ts";
import { publish } from "@/lib/events.ts";

export type SourceVerdict = "blocked" | "login" | "retry" | "empty" | "needsCode";
const AI_VERDICTS: readonly SourceVerdict[] = ["login", "retry", "empty", "needsCode"];

export interface SourceResult {
  outcome: SourceVerdict | "unavailable" | "badOutput" | "noop";
  note: string | null;
}

export type BadSource = ScanSourceReport & { at: string | null };

/** 每个来源取**最近一次**扫描的结果，只返回没认出来的（后来恢复了的不再列出） */
export function unrecognizedSources(): BadSource[] {
  const jobs = db
    .select({ result: schema.jobs.result, finishedAt: schema.jobs.finishedAt })
    .from(schema.jobs)
    .where(and(eq(schema.jobs.kind, "scan"), eq(schema.jobs.status, "done")))
    .orderBy(desc(schema.jobs.createdAt))
    .limit(20)
    .all();
  const latest = new Map<string, BadSource>();
  for (const job of jobs) {
    if (!job.result) continue;
    const outcome = (JSON.parse(job.result) as { outcome?: { kind?: string; sourceReports?: unknown[] } }).outcome;
    if (outcome?.kind !== "scan" || !outcome.sourceReports) continue;
    for (const raw of outcome.sourceReports) {
      const parsed = ScanSourceReport.safeParse(raw);
      if (!parsed.success || latest.has(parsed.data.source)) continue;
      latest.set(parsed.data.source, { ...parsed.data, at: job.finishedAt });
    }
  }
  return [...latest.values()].filter((s) => !s.recognized);
}

function save(source: string, signature: string, verdict: SourceVerdict, note: string): SourceResult {
  const checkedAt = new Date().toISOString();
  db.insert(schema.sourceChecks)
    .values({ source, signature, verdict, note, checkedAt })
    .onConflictDoUpdate({ target: schema.sourceChecks.source, set: { signature, verdict, note, checkedAt } })
    .run();
  publish("queue");
  return { outcome: verdict, note };
}

/** 不需要 AI 的判断；不属于这些情形返回 null */
export function settleKnownSource(s: BadSource): SourceResult | null {
  const d = s.diagnostics;
  if (!d) return null;
  const sig = pageSignature(d);
  if (classifyKnownPage(d)?.action === "retry") {
    return save(s.source, sig, "blocked", "站点拦截了 runner 的访问（Cloudflare），不是版式变了，下一轮自动再试");
  }
  if (/(^|\/\/)auth\.cosme\.net|\/isauth\/login/.test(d.url)) {
    return save(s.source, sig, "login", "扫描账号未登录，被带到了登录页");
  }
  return null;
}

const SYSTEM = `你在帮用户维护一个日本 @COSME 抽奖自动应募程序。runner 定时打开几个奖品列表页，解析出上面的奖品卡片；这次有一个来源一张卡片都没解析到，回传了现场。请判断原因。
可选结论：
- "login"：页面要求登录才能看到列表。
- "retry"：瞬时问题（错误页、空白页、维护中、没加载完）。
- "empty"：列表页正常，但当前确实没有正在募集的奖品。
- "needsCode"：页面上看得到奖品，只是解析器不认识，需要人补写解析器。
bodyExcerpt 只是正文开头一段，后面可能被截断；elements 是页面上的可点击元素。看得到奖品链接或卡片就选 needsCode；证据不足时选 retry，不要猜 empty。
只输出一个 JSON 对象，不要任何其他文字：
{"verdict":"login|retry|empty|needsCode","reason":"一句中文，依据是什么"}`;

const inflight = new Set<string>();

/** 判断一个来源；`manual`：用户点的按钮，不沿用上次结论 */
export async function solveSource(source: string, opts: { manual?: boolean } = {}): Promise<SourceResult> {
  if (inflight.has(source)) return { outcome: "noop", note: null };
  inflight.add(source);
  try {
    const s = unrecognizedSources().find((x) => x.source === source);
    if (!s) return { outcome: "noop", note: null };
    const known = settleKnownSource(s);
    if (known) return known;
    const d = s.diagnostics;
    if (!d) return { outcome: "noop", note: null };

    const sig = pageSignature(d);
    const prev = db.select().from(schema.sourceChecks).where(eq(schema.sourceChecks.source, source)).get();
    if (!opts.manual && prev?.verdict === "needsCode" && prev.signature === sig) {
      return { outcome: "needsCode", note: prev.note };
    }
    if (!bridgeConfigured()) return { outcome: "unavailable", note: null };

    const res = await askBridgeJson(
      SYSTEM,
      JSON.stringify({
        source,
        url: d.url,
        title: d.title,
        parserNote: s.note,
        bodyExcerpt: d.bodyExcerpt.slice(0, 3000),
        elements: d.elements
          .slice(0, 150)
          .map((e) => `${e.tag} ${e.text.slice(0, 60)} ${e.selector.slice(0, 80)}`)
          .join("\n")
          .slice(0, 9000),
      }),
    );
    if (!res.ok) return { outcome: res.reason === "badOutput" ? "badOutput" : "unavailable", note: res.detail };
    const out = res.json as { verdict?: unknown; reason?: unknown };
    const verdict = AI_VERDICTS.find((v) => v === out.verdict);
    if (!verdict) return { outcome: "badOutput", note: null };
    return save(source, sig, verdict, typeof out.reason === "string" ? out.reason.slice(0, 200) : "");
  } finally {
    inflight.delete(source);
  }
}
