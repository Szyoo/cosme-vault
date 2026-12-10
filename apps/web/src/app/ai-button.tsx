/**
 * 「交给 AI」按钮：让 AI 处理一条需要人工的投递（选择题 / 失败），处理后自动重新投入。
 * 未配置 claude-bridge 时整个不渲染。结论用字典里的文案（outcome 穷举，漏写 tsc 失败）。
 */
"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useT } from "@/i18n/context.tsx";
import { Icon } from "./lucide-icon.tsx";

/** 能力探测只问一次 */
let statusPromise: Promise<boolean> | null = null;
export function useAiEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    statusPromise ??= fetch("/api/ai-status")
      .then((r) => (r.ok ? (r.json() as Promise<{ enabled: boolean }>) : { enabled: false }))
      .then((b) => b.enabled)
      .catch(() => false);
    void statusPromise.then(setEnabled);
  }, []);
  return enabled;
}

type Outcome =
  | "choiceApplied"
  | "retried"
  | "markedEntered"
  | "gaveUp"
  | "unavailable"
  | "badOutput"
  | "loginNeeded"
  | "noop";

export function AiButton({
  accountId,
  presentId,
  ghost = true,
}: {
  accountId: string;
  presentId: string;
  ghost?: boolean;
}) {
  const t = useT();
  const router = useRouter();
  const enabled = useAiEnabled();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  if (!enabled) return null;

  const text = (o: Outcome): string => {
    switch (o) {
      case "choiceApplied":
        return t.ai.choiceApplied;
      case "retried":
        return t.ai.retried;
      case "markedEntered":
        return t.ai.markedEntered;
      case "gaveUp":
        return t.ai.gaveUp;
      case "unavailable":
        return t.ai.unavailable;
      case "badOutput":
        return t.ai.badOutput;
      case "loginNeeded":
        return t.ai.loginNeeded;
      case "noop":
        return t.ai.noop;
    }
  };

  async function run() {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch(`/api/presents/${presentId}/ai-solve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId }),
      });
      const body = (await res.json().catch(() => null)) as { outcome?: Outcome } | null;
      setMsg(body?.outcome ? text(body.outcome) : t.ai.failed);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  if (msg) return <span className="tiny muted">{msg}</span>;
  return (
    <button type="button" className={ghost ? "btn-ghost btn-small" : "btn btn-small"} disabled={busy} onClick={() => void run()}>
      <Icon name="sparkles" /> {busy ? t.ai.working : t.ai.button}
    </button>
  );
}

/** 批量：把所有失败的投递交给 AI（首页提醒卡） */
export function AiAllButton({ count }: { count: number }) {
  const t = useT();
  const router = useRouter();
  const enabled = useAiEnabled();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  if (!enabled || count === 0) return null;

  async function run() {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/ai-solve-all", { method: "POST" });
      const body = (await res.json().catch(() => null)) as { total?: number; counts?: Record<string, number> } | null;
      if (!res.ok || !body) setMsg(t.ai.failed);
      else {
        const handled = (body.counts?.retried ?? 0) + (body.counts?.markedEntered ?? 0);
        setMsg(t.ai.allDone(handled, body.total ?? 0));
      }
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  if (msg) return <p className="tiny muted">{msg}</p>;
  return (
    <button type="button" className="btn btn-small u-mt-3" disabled={busy} onClick={() => void run()}>
      <Icon name="sparkles" /> {busy ? t.ai.working : t.ai.all(count)}
    </button>
  );
}
