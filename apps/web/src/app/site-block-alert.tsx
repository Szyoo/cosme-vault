/** 「抽取已暂停」横幅（被站点拦截 / 投递接连异常）：说明抽取已暂停、之后会怎样，并提供「现在试一次」。 */
"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { ProbeResult } from "@/lib/probe.ts";
import type { PauseReason } from "@/lib/site-block.ts";
import { useT } from "@/i18n/context.tsx";
import { Icon } from "./lucide-icon.tsx";

export function SiteBlockAlert({
  reason,
  sinceAgo,
  pending,
  probing,
  runnerOnline,
}: {
  reason: PauseReason;
  sinceAgo: string;
  pending: number;
  probing: boolean;
  runnerOnline: boolean;
}) {
  const t = useT();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const text = (r: ProbeResult): string => {
    switch (r) {
      case "queued":
      case "active":
        return t.siteBlock.probeQueued;
      case "tooSoon":
        return t.siteBlock.probeTooSoon;
      case "notBlocked":
        return t.siteBlock.notBlocked;
      case "noAccount":
        return t.api.noRunnableAccount;
    }
  };

  async function probe() {
    setBusy(true);
    try {
      const res = await fetch("/api/site-block/probe", { method: "POST" });
      const body = (await res.json().catch(() => null)) as { result?: ProbeResult } | null;
      setMsg(res.ok && body?.result ? text(body.result) : t.ai.failed);
      router.refresh();
    } catch {
      setMsg(t.ai.failed);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="callout warn section" id="site-block-alert">
      <div className="section-name">
        <Icon name="triangle-alert" /> {reason === "blocked" ? t.siteBlock.title : t.siteBlock.titleFailing}
      </div>
      <p className="small">{reason === "blocked" ? t.siteBlock.hint : t.siteBlock.hintFailing}</p>
      <p className="small">
        {t.loginAlert.since(sinceAgo)}
        {pending > 0 && ` · ${t.loginAlert.pending(pending)}`}
      </p>
      {!runnerOnline && <p className="small warn-text">{t.siteBlock.runnerOffline}</p>}
      <div className="row wrap u-gap-4 u-mt-4">
        <button type="button" className="btn btn-small" disabled={busy || probing} onClick={() => void probe()}>
          <Icon name="refresh-cw" /> {busy || probing ? t.siteBlock.probing : t.siteBlock.probe}
        </button>
        {msg && (
          <span className="small" role="status">
            {msg}
          </span>
        )}
      </div>
    </section>
  );
}
