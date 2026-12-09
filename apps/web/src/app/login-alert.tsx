/**
 * 「登录失效」横幅：首页与设置页顶部。账号撞过登录墙后，控制面暂停给它派发投递
 * （见 lib/session.ts），这里说明现状、给出应对步骤，并提供需要人手动操作时的快捷按钮：
 * 一键「激活登录」（让常驻 Mac 弹出登录窗口）和「我已登录，重试抽取」。
 * 没有失效账号时整块不渲染。
 */
"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useT } from "@/i18n/context.tsx";
import { Icon } from "./lucide-icon.tsx";

export interface LoginAlertAccount {
  id: string;
  label: string;
  /** 已经多久（服务端算好的相对时间文案） */
  sinceAgo: string;
  /** 被暂停的待抽奖品数 */
  pending: number;
  /** 已有进行中的登录任务（排队 / 窗口已弹出）——别让人重复点 */
  loginJobActive: boolean;
}

export function LoginAlert({
  accounts,
  runnerOnline,
}: {
  accounts: LoginAlertAccount[];
  runnerOnline: boolean;
}) {
  const t = useT();
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Record<string, string>>({});
  if (accounts.length === 0) return null;

  const say = (id: string, m: string) => setMsgs((s) => ({ ...s, [id]: m }));

  async function activate(id: string) {
    setBusy(`a:${id}`);
    try {
      const res = await fetch("/api/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "login", accountId: id }),
      });
      say(id, res.ok ? t.loginAlert.requested : t.settings.saveFailed);
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  async function retry(id: string) {
    setBusy(`r:${id}`);
    try {
      const res = await fetch(`/api/accounts/${id}/resume`, { method: "POST" });
      const body = (await res.json().catch(() => ({}))) as { dispatched?: number };
      say(id, res.ok ? t.loginAlert.retried(body.dispatched ?? 0) : t.loginAlert.retryFailed);
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="callout warn section" id="login-alert">
      <div className="section-name">
        <Icon name="triangle-alert" /> {t.loginAlert.title(accounts.length)}
      </div>
      <p className="small">{t.loginAlert.hint}</p>
      {!runnerOnline && <p className="small warn-text">{t.loginAlert.runnerOffline}</p>}

      <div className="list gap u-mt-4">
        {accounts.map((a) => (
          <div key={a.id} className="list-row wrap-narrow">
            <span className="row-main">
              <span className="row-title">{a.label}</span>
              <span className="row-sub">
                {t.loginAlert.since(a.sinceAgo)}
                {a.pending > 0 && ` · ${t.loginAlert.pending(a.pending)}`}
              </span>
              {a.loginJobActive && <span className="row-sub">{t.loginAlert.waiting}</span>}
              {msgs[a.id] && <span className="row-sub">{msgs[a.id]}</span>}
            </span>
            <span className="row-end row wrap u-gap-4">
              <button
                type="button"
                className="btn btn-small"
                disabled={busy !== null || a.loginJobActive}
                onClick={() => void activate(a.id)}
              >
                <Icon name="log-in" /> {busy === `a:${a.id}` ? t.loginAlert.activating : t.loginAlert.activate}
              </button>
              <button
                type="button"
                className="btn-ghost btn-small"
                disabled={busy !== null}
                onClick={() => void retry(a.id)}
              >
                <Icon name="refresh-cw" /> {busy === `r:${a.id}` ? t.loginAlert.retrying : t.loginAlert.retry}
              </button>
            </span>
          </div>
        ))}
      </div>

      <details className="u-mt-4">
        <summary className="small">{t.loginAlert.planTitle}</summary>
        <ol className="small u-mt-3">
          {t.loginAlert.steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      </details>
    </section>
  );
}
