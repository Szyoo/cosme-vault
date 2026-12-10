/**
 * GET  /api/choices/:presentId?account= —— 取该奖品待决的选择项
 * POST /api/choices/:presentId          —— 提交选择，重新派发 draw 任务
 *
 * ⚠️ Next 16：动态段 params 必须 await。
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { PendingChoice } from "@cosme/contract";
import { db, schema } from "@/db/index.ts";
import { applyChoices } from "@/lib/choices.ts";
import { saveChoiceRules } from "@/lib/ai-rules.ts";
import { getT } from "@/i18n/server.ts";
import { publish } from "@/lib/events.ts";

export const dynamic = "force-dynamic";

function loadRow(accountId: string, presentId: string) {
  return db
    .select()
    .from(schema.accountPresents)
    .where(
      and(
        eq(schema.accountPresents.accountId, accountId),
        eq(schema.accountPresents.presentId, presentId),
      ),
    )
    .get();
}

/** 按奖品取一条记录：优先取挂起中的（needsChoice），没有就任取一条 */
function anyRowFor(presentId: string) {
  const rows = db
    .select()
    .from(schema.accountPresents)
    .where(eq(schema.accountPresents.presentId, presentId))
    .all();
  return rows.find((r) => r.status === "needsChoice") ?? rows[0];
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ presentId: string }> },
): Promise<NextResponse> {
  const t = await getT();
  const { presentId } = await params;
  // `account` **可选**（2026-09-30 起）：选择与账号无关、提交会推平所有挂起的账号，
  // 所以缺了它也能定位——取这个奖品上任一挂起中的记录（没有挂起的就取任一记录，
  // 让界面走「无需选择」）。此前缺参数直接 400，而推送链接恰恰会在
  // 「会话过期 → 登录 → 跳回」的路上丢掉它（见 proxy.ts）。
  const accountId = new URL(req.url).searchParams.get("account");
  const row = accountId ? loadRow(accountId, presentId) : anyRowFor(presentId);
  if (!row) return NextResponse.json({ error: t.api.recordNotFound }, { status: 404 });

  const present = db.select().from(schema.presents).where(eq(schema.presents.id, presentId)).get();
  const choices = row.pendingChoices
    ? PendingChoice.array().safeParse(JSON.parse(row.pendingChoices))
    : null;

  // 有几个账号正挂在这个奖品上等选择——界面据此说明「选一次覆盖 N 个账号」
  const waiting = db
    .select({ id: schema.accountPresents.id })
    .from(schema.accountPresents)
    .where(
      and(
        eq(schema.accountPresents.presentId, presentId),
        eq(schema.accountPresents.status, "needsChoice"),
      ),
    )
    .all().length;

  return NextResponse.json({
    status: row.status,
    present: present ? { id: present.id, name: present.name, brand: present.brand, link: present.link } : null,
    choices: choices?.success ? choices.data : [],
    waitingAccounts: waiting,
  });
}

const Body = z.object({
  /** 可选：缺了就按奖品定位（选择本就对所有挂起账号生效） */
  accountId: z.string().optional(),
  /** questionId → optionId */
  selections: z.record(z.string(), z.string()),
});

export async function POST(
  req: Request,
  { params }: { params: Promise<{ presentId: string }> },
): Promise<NextResponse> {
  const t = await getT();
  const { presentId } = await params;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: t.api.badParams }, { status: 400 });

  const { accountId, selections } = parsed.data;
  const row = accountId ? loadRow(accountId, presentId) : anyRowFor(presentId);
  if (!row) return NextResponse.json({ error: t.api.recordNotFound }, { status: 404 });
  if (row.status !== "needsChoice") {
    return NextResponse.json({ error: t.choice.noNeedHint(row.status) }, { status: 409 });
  }

  // 人亲手选的也沉淀成规则：同一道题下次直接套用，不再挂起问人 / 问 AI
  if (row.pendingChoices) {
    const snap = PendingChoice.array().safeParse(JSON.parse(row.pendingChoices));
    if (snap.success) saveChoiceRules(snap.data, selections, "manual");
  }

  // 一次选择解析全部挂起的账号并重新派发（见 lib/choices.ts）
  const jobIds = applyChoices(presentId, selections);
  if (jobIds.length === 0) return NextResponse.json({ error: t.api.presentNotFound }, { status: 404 });
  publish("queue");
  return NextResponse.json({ ok: true, jobId: jobIds[0], accounts: jobIds.length });
}
