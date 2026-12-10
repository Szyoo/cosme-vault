/**
 * claude-bridge 客户端（Messages 兼容接口 `/v1/messages`，见 claude-bridge docs/api-mode.md）。
 *
 * 配置（只在 VPS 的 deploy/vps/.env，经 compose 传进容器）：
 *   CLAUDE_BRIDGE_URL    bridge 地址（同机走 docker 网络，不经 Caddy 门卫）
 *   CLAUDE_BRIDGE_TOKEN  调用方令牌（`cbc_…`），scope 必须含 `api`
 *   CLAUDE_BRIDGE_MODEL  模型 id，缺省 claude-sonnet-5-5
 * URL 或令牌缺一个 = 未配置：「交给 AI」整体隐藏、自动处理关闭，原流程不受影响。
 *
 * 每次调用都是一轮新对话：不带工具、关思考，要求模型只回一个 JSON 对象。
 */

const DEFAULT_MODEL = "claude-sonnet-5-5";
/** 必须 > 1024：不带工具且 max_tokens ≤ 1024 的请求会被 bridge 当成「生成标题」类小活，改用 Haiku */
const MAX_TOKENS = 4096;
const TIMEOUT_MS = 120_000;

function config(): { url: string; token: string; model: string } | null {
  const url = process.env.CLAUDE_BRIDGE_URL?.trim().replace(/\/+$/, "");
  const token = process.env.CLAUDE_BRIDGE_TOKEN?.trim();
  if (!url || !token) return null;
  return { url, token, model: process.env.CLAUDE_BRIDGE_MODEL?.trim() || DEFAULT_MODEL };
}

export function bridgeConfigured(): boolean {
  return config() !== null;
}

export type BridgeJson =
  | { ok: true; json: unknown; model: string }
  | { ok: false; reason: "notConfigured" | "unavailable" | "badOutput"; detail: string };

/** 从模型回复里抠出第一个 JSON 对象（容忍前后废话与 ``` 围栏） */
export function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no json object");
  return JSON.parse(text.slice(start, end + 1));
}

/** 发一轮并解析 JSON 回复；不抛异常 */
export async function askBridgeJson(system: string, user: string): Promise<BridgeJson> {
  const cfg = config();
  if (!cfg) return { ok: false, reason: "notConfigured", detail: "not configured" };
  try {
    const res = await fetch(`${cfg.url}/v1/messages`, {
      method: "POST",
      headers: {
        "x-api-key": cfg.token,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: cfg.model,
        max_tokens: MAX_TOKENS,
        system,
        messages: [{ role: "user", content: user }],
        thinking: { type: "disabled" },
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: "no-store",
    });
    if (!res.ok) {
      return { ok: false, reason: "unavailable", detail: `bridge ${res.status}` };
    }
    const body = (await res.json()) as { content?: { type?: string; text?: string }[]; model?: string };
    const text = (body.content ?? [])
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("");
    try {
      return { ok: true, json: extractJson(text), model: body.model ?? cfg.model };
    } catch {
      return { ok: false, reason: "badOutput", detail: text.slice(0, 200) };
    }
  } catch (e) {
    return { ok: false, reason: "unavailable", detail: e instanceof Error ? e.name : "fetch failed" };
  }
}
