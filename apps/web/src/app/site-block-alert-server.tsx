/** 站点拦截横幅的服务端外壳：没被拦时不渲染。 */
import { eq } from "drizzle-orm";
import { db, schema } from "@/db/index.ts";
import { formatAgo } from "@/lib/ago.ts";
import { getRunnerStatus } from "@/lib/runner-status.ts";
import { pauseReason, probeActive, siteBlockedAt } from "@/lib/site-block.ts";
import { getT } from "@/i18n/server.ts";
import { SiteBlockAlert } from "./site-block-alert.tsx";

export async function SiteBlockAlertServer() {
  const at = siteBlockedAt();
  if (!at) return null;
  const t = await getT();
  const pending = db
    .select({ id: schema.accountPresents.id })
    .from(schema.accountPresents)
    .where(eq(schema.accountPresents.status, "pending"))
    .all().length;
  return (
    <SiteBlockAlert
      reason={pauseReason()}
      sinceAgo={formatAgo(Date.now() - new Date(at).getTime(), t)}
      pending={pending}
      probing={probeActive()}
      runnerOnline={getRunnerStatus().kind === "online"}
    />
  );
}
