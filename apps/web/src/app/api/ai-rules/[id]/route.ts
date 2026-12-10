/** DELETE /api/ai-rules/:id —— 删掉一条答错的规则；下次同一道题会重新交给 AI / 人 */
import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db, schema } from "@/db/index.ts";

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await params;
  const n = Number(id);
  if (!Number.isInteger(n)) return NextResponse.json({ error: "bad id" }, { status: 400 });
  const res = db.delete(schema.aiRules).where(eq(schema.aiRules.id, n)).run();
  return res.changes > 0 ? NextResponse.json({ ok: true }) : NextResponse.json({ error: "not found" }, { status: 404 });
}
