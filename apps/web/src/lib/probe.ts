/** 暂停期间的试探：一次只发一个任务，看是否恢复（断路器见 lib/site-block.ts）。 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, schema } from "@/db/index.ts";
import { dispatchResolvedDraw, eligiblePending, inheritedChoices } from "@/lib/dispatch.ts";
import { AUTO_PROBE_MS, MANUAL_PROBE_MS, pauseReason, probeActive, recordProbe, sinceProbe, siteBlockedAt } from "@/lib/site-block.ts";
import { nextStamp } from "@/lib/stamp.ts";

export type ProbeResult = "queued" | "active" | "tooSoon" | "notBlocked" | "noAccount";

/**
 * 派一个试探。被站点拦截 → 只打开一个列表页；投递接连异常 → 列表页能打开说明不了问题，
 * 改投一单（同样遵守「同一单一天最多一次」），没有可投的才退回列表页。
 */
export function startProbe(trigger: "cron" | "manual"): ProbeResult {
  if (!siteBlockedAt()) return "notBlocked";
  if (probeActive()) return "active";
  if (sinceProbe() < (trigger === "cron" ? AUTO_PROBE_MS : MANUAL_PROBE_MS)) return "tooSoon";
  const accounts = db
    .select()
    .from(schema.accounts)
    .where(eq(schema.accounts.enabled, true))
    .all()
    .filter((a) => a.credentialsEnc);
  const acc = accounts.find((a) => a.sessionOkAt && !a.loginNeededAt) ?? accounts[0];
  if (!acc) return "noAccount";

  if (pauseReason() === "failing") {
    const next = eligiblePending(acc.id)[0];
    const jobId = next ? dispatchResolvedDraw(acc.id, next, inheritedChoices(db, next, acc.id), { batchKind: "draw" }) : null;
    if (jobId) {
      recordProbe(jobId);
      return "queued";
    }
  }

  const id = randomUUID();
  db.insert(schema.jobs)
    .values({
      id,
      kind: "scan",
      status: "queued",
      payload: JSON.stringify({ accountId: acc.id, sources: ["produceMember"], dispatchFor: [] }),
      trigger,
      createdAt: nextStamp(),
      batchId: randomUUID(),
      batchKind: "scan",
    })
    .run();
  recordProbe(id);
  return "queued";
}
