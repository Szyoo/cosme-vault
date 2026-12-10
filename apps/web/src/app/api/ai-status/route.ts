/** GET /api/ai-status —— 「交给 AI」是否可用（bridge 已配置）。界面据此显示或隐藏按钮。 */
import { NextResponse } from "next/server";
import { aiEnabled } from "@/lib/ai-solve.ts";

export const dynamic = "force-dynamic";

export function GET(): NextResponse {
  return NextResponse.json({ enabled: aiEnabled() });
}
