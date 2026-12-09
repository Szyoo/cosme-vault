/**
 * 设置页：cosme 账号管理与凭证录入。
 *
 * 安全约定：凭证输入框永远是空的——服务端不回显已存的值，只显示「已配置」状态。
 * 留空提交 = 不改动该字段。
 *
 * 客户端组件；`page.tsx`（服务端）按 `ssoEnabled()` 传 `sso` 进来——门户 SSO 下不出本地的
 * 「管理员密码」区块（登录走门户，改密码也在门户；本地 `/api/auth/password` 在 SSO 下没有用途）。
 */
"use client";

import { useCallback, useEffect, useState } from "react";
import type { AccountSummary } from "@cosme/contract";
import { JOB_OPTIONS } from "@cosme/core";
import { confirm } from "@szyyw/design/confirm";
import { Nav } from "../nav.tsx";
import { BarkSection } from "./bark-section.tsx";
import { PacingSection } from "./pacing-section.tsx";
import { PasswordSection } from "./password-section.tsx";
import { useLocale, useT } from "@/i18n/context.tsx";
import type { Dict } from "@/i18n/dict.ts";
import { Icon } from "../lucide-icon.tsx";

export function SettingsClient({ sso }: { sso: boolean }) {
  const t = useT();
  const locale = useLocale();
  const [accounts, setAccounts] = useState<AccountSummary[]>([]);
  const [newLabel, setNewLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const res = await fetch("/api/accounts");
    if (res.ok) {
      const data = (await res.json()) as { accounts: AccountSummary[] };
      setAccounts(data.accounts);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function addAccount(e: React.FormEvent) {
    e.preventDefault();
    if (!newLabel.trim()) return;
    setBusy(true);
    try {
      await fetch("/api/accounts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: newLabel.trim() }),
      });
      setNewLabel("");
      await reload();
    } finally {
      setBusy(false);
    }
  }

  async function removeAccount(id: string, label: string) {
    const ok = await confirm({
      title: t.settings.confirmDelete(label),
      danger: true,
      confirmLabel: t.settings.delete,
      locale,
    });
    if (!ok) return;
    await fetch(`/api/accounts/${id}`, { method: "DELETE" });
    await reload();
  }

  async function toggleEnabled(a: AccountSummary) {
    await fetch(`/api/accounts/${a.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: !a.enabled }),
    });
    await reload();
  }

  return (
    // data-draft：改了还没保存时不让自动更新重载页面（web-app.tsx）
    <main className="page app-main" data-draft>
      <Nav current="/settings" t={t} />

      <h1 className="page-title">{t.settings.title}</h1>

      <section className="section">
        <div className="section-name">{t.settings.accounts}</div>
        <p className="page-sub">{t.settings.accountsHint}</p>

        {/* 输入框 + 按钮一行用包的 .field-row；.form-row 给块底间距，与下面的账号卡不再贴死 */}
        <form className="form-row field-row section" onSubmit={addAccount}>
          <input
            className="field"
            placeholder={t.settings.newLabel}
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
          />
          <button type="submit" className="btn" disabled={busy || !newLabel.trim()}>
            {t.settings.add}
          </button>
        </form>

        {accounts.length === 0 && (
          <div className="empty">
            <div>👤</div>
            <p>{t.settings.empty}</p>
          </div>
        )}

        {accounts.map((a) => (
          <AccountCard
            key={a.id}
            t={t}
            account={a}
            onSaved={async (msg) => {
              setMessage(msg);
              await reload();
            }}
            onToggle={() => void toggleEnabled(a)}
            onDelete={() => void removeAccount(a.id, a.label)}
          />
        ))}

        {message && <p className="ok-text">{message}</p>}
      </section>

      <BarkSection />

      <PacingSection />

      {!sso && <PasswordSection />}

    </main>
  );
}

function AccountCard({
  t,
  account,
  onSaved,
  onToggle,
  onDelete,
}: {
  t: Dict;
  account: AccountSummary;
  onSaved: (msg: string) => Promise<void>;
  onToggle: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [activateMsg, setActivateMsg] = useState<string | null>(null);
  const [activating, setActivating] = useState(false);
  // 预填已存的值：配置完点开要能看见，否则没法核对。
  // 密码刻意不回显也不预填：placeholder 提示「已设置，留空不改」。
  const c0 = account.credentials;
  const [form, setForm] = useState({
    email: c0.email,
    password: "",
    name: c0.profile.name,
    age: c0.profile.age,
    job: c0.profile.job,
  });
  const [saving, setSaving] = useState(false);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch(`/api/accounts/${account.id}/credentials`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: form.email,
          password: form.password,
          profile: { name: form.name, age: form.age, job: form.job },
        }),
      });
      // 只清密码输入（避免明文停留在页面上）；其余字段就是当前配置，保留显示
      setForm((f) => ({ ...f, password: "" }));
      setOpen(false);
      await onSaved(res.ok ? t.settings.saved(account.label) : t.settings.saveFailed);
    } finally {
      setSaving(false);
    }
  }

  const c = account.credentials;
  // 72 小时内有成功任务 = 会话仍有效（cron 每 12h 一轮，正常情况下证明持续刷新）
  const sessionFresh =
    !!account.sessionOkAt && Date.now() - new Date(account.sessionOkAt).getTime() < 72 * 3600 * 1000;
  return (
    <div className="glass panel spot diag-card">
      {/* 布局三段式：名称 | 状态（占满余宽）| 操作簇。
          原先 5 个子元素直接被 space-between 均摊，间距忽大忽小显得散乱粘连 */}
      <div className="row wrap spread">
        <strong>{account.label}</strong>
        <span className="small acct-cred">
          {c.configured ? (
            <>
              <Icon name="lock" /> {t.settings.credConfigured}
            </>
          ) : (
            <span className="warn-text">
              <Icon name="triangle-alert" /> {t.settings.credMissing}
            </span>
          )}
          {c.filledFields.length > 0 && `（${c.filledFields.join(", ")}）`}
        </span>
        <span className="row wrap u-gap-4 acct-ops">
          {/* 会话状态：任何成功任务都是证明。72 小时内有证明就认为已登录、
              藏起「激活登录」（已激活还摆着按钮是噪音）；
              证明过期或从未证明才显示。cron 每 12h 跑一轮，正常时证明常新。 */}
          {account.loginNeededAt ? (
            <span className="pill warn">
              <Icon name="triangle-alert" /> {t.loginAlert.expiredPill}
            </span>
          ) : null}
          {sessionFresh && !account.loginNeededAt ? (
            <span className="pill ok" title={t.settings.sessionOkHint}>
              <Icon name="check" /> {t.settings.sessionOk}
            </span>
          ) : (
          <button
            type="button"
            className="btn-ghost btn-small"
            title={t.settings.activateHint}
            disabled={activating}
            onClick={async () => {
              setActivating(true);
              try {
                const res = await fetch("/api/jobs", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ kind: "login", accountId: account.id }),
                });
                setActivateMsg(res.ok ? t.settings.activateQueued : t.settings.saveFailed);
              } finally {
                setActivating(false);
              }
            }}
          >
            {activating ? t.settings.activating : t.settings.activate}
          </button>
          )}
          <button type="button" className="btn-ghost btn-small" onClick={onToggle}>
            {account.enabled ? t.settings.disable : t.settings.enable}
          </button>
          <button type="button" className="btn-ghost btn-small" onClick={() => setOpen((v) => !v)}>
            {open ? t.settings.collapse : t.settings.fillCred}
          </button>
          <button type="button" className="btn-ghost danger btn-small" onClick={onDelete}>
            {t.settings.delete}
          </button>
        </span>
      </div>

      {activateMsg && <p className="small muted u-mt-3">{activateMsg}</p>}

      {open && (
        <form className="stack section" onSubmit={save}>
          <p className="tiny muted">{t.settings.credHint}</p>
          <input
            className="field"
            placeholder={t.settings.email}
            autoComplete="off"
            value={form.email}
            onChange={(e) => setForm({ ...form, email: e.target.value })}
          />
          <input
            className="field"
            type="password"
            placeholder={c.hasPassword ? t.settings.passwordSet : t.settings.password}
            autoComplete="new-password"
            value={form.password}
            onChange={(e) => setForm({ ...form, password: e.target.value })}
          />
          <input
            className="field"
            placeholder={t.settings.realName}
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
          <input
            className="field"
            placeholder={t.settings.age}
            value={form.age}
            onChange={(e) => setForm({ ...form, age: e.target.value })}
          />
          {/* 职业必须与站点下拉选项逐字一致，故这里也做成下拉（手填「自営業」
              而站点是「自営業・自由業」，曾导致该账号 81 个奖品全失败）。
              历史值若不在枚举内，作为额外一项保留，避免静默丢失。 */}
          <select
            className="field"
            value={form.job}
            onChange={(e) => setForm({ ...form, job: e.target.value })}
          >
            <option value="">{t.settings.job}</option>
            {JOB_OPTIONS.map((j) => (
              <option key={j} value={j}>
                {j}
              </option>
            ))}
            {form.job && !(JOB_OPTIONS as readonly string[]).includes(form.job) && (
              <option value={form.job}>{form.job}（{t.settings.jobLegacy}）</option>
            )}
          </select>
          <button type="submit" className="btn" disabled={saving}>
            {saving ? t.settings.saving : t.settings.save}
          </button>
        </form>
      )}
    </div>
  );
}
