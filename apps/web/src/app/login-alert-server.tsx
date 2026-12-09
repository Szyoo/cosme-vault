/** 登录失效横幅的服务端外壳：查出失效账号及其暂停的待抽数、是否已有登录任务在跑，交给客户端组件渲染。 */
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { db, schema } from "@/db/index.ts";
import { getRunnerStatus } from "@/lib/runner-status.ts";
import { formatAgo } from "@/lib/ago.ts";
import { getT } from "@/i18n/server.ts";
import { LoginAlert } from "./login-alert.tsx";

export async function LoginAlertServer() {
  const t = await getT();
  const needed = db.select().from(schema.accounts).where(isNotNull(schema.accounts.loginNeededAt)).all();
  if (needed.length === 0) return null;

  const activeLogin = new Set<string>();
  const jobs = db
    .select({ payload: schema.jobs.payload })
    .from(schema.jobs)
    .where(and(eq(schema.jobs.kind, "login"), inArray(schema.jobs.status, ["queued", "running"])))
    .all();
  for (const j of jobs) {
    try {
      const id = (JSON.parse(j.payload) as { accountId?: string }).accountId;
      if (id) activeLogin.add(id);
    } catch {
      // 坏 payload 忽略
    }
  }

  const pendingRows = db
    .select({ accountId: schema.accountPresents.accountId })
    .from(schema.accountPresents)
    .where(eq(schema.accountPresents.status, "pending"))
    .all();

  const now = Date.now();
  return (
    <LoginAlert
      runnerOnline={getRunnerStatus().kind === "online"}
      accounts={needed.map((a) => ({
        id: a.id,
        label: a.label,
        sinceAgo: formatAgo(now - new Date(a.loginNeededAt!).getTime(), t),
        pending: pendingRows.filter((r) => r.accountId === a.id).length,
        loginJobActive: activeLogin.has(a.id),
      }))}
    />
  );
}
