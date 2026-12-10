/** GET /api/ai-rules —— 列出 AI / 人工作答沉淀的规则（诊断页展示，可删错的） */
import { NextResponse } from "next/server";
import { desc } from "drizzle-orm";
import { db, schema } from "@/db/index.ts";

export const dynamic = "force-dynamic";

export function GET(): NextResponse {
  const rules = db.select().from(schema.aiRules).orderBy(desc(schema.aiRules.createdAt)).all();
  return NextResponse.json({ rules });
}
