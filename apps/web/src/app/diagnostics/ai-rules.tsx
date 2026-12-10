/**
 * 作答规则列表（诊断页底部）：AI 或人答过的题沉淀成规则，同一道题下次直接套用。
 * 答错了就删掉，下次遇到会重新交给 AI / 人。
 */
"use client";

import { useCallback, useEffect, useState } from "react";
import { useT } from "@/i18n/context.tsx";

interface Rule {
  id: number;
  kind: "choice" | "failure" | "page";
  prompt: string;
  answer: string;
  reason: string | null;
  source: "ai" | "manual";
  hits: number;
}

export function AiRules() {
  const t = useT();
  const [rules, setRules] = useState<Rule[] | null>(null);
  const load = useCallback(async () => {
    const res = await fetch("/api/ai-rules");
    if (res.ok) setRules(((await res.json()) as { rules: Rule[] }).rules);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  if (!rules || rules.length === 0) return null;

  const answerText = (r: Rule): string => {
    switch (r.kind) {
      case "choice":
        return r.answer;
      case "failure":
        return r.answer === "retry" ? t.aiRules.retry : t.aiRules.giveUp;
      case "page":
        switch (r.answer) {
          case "retry":
            return t.aiRules.retry;
          case "expired":
            return t.aiRules.expired;
          case "gone":
            return t.aiRules.gone;
          case "alreadyEntered":
            return t.aiRules.alreadyEntered;
          default:
            return t.aiRules.needsCode;
        }
    }
  };

  return (
    <section className="section">
      <div className="section-name">
        {t.aiRules.title}（{rules.length}）
      </div>
      <p className="tiny muted">{t.aiRules.hint}</p>
      <div className="list gap u-mt-4">
        {rules.map((r) => (
          <div key={r.id} className="list-row wrap-narrow">
            <span className="row-main">
              <span className="row-title">{r.prompt || "—"}</span>
              <span className="row-sub">
                → {answerText(r)} · {r.source === "ai" ? t.aiRules.byAi : t.aiRules.byYou} ·{" "}
                {t.aiRules.hits(r.hits)}
              </span>
              {r.reason && <span className="row-sub">{r.reason}</span>}
            </span>
            <span className="row-end">
              <button
                type="button"
                className="btn-ghost danger btn-small"
                onClick={async () => {
                  await fetch(`/api/ai-rules/${r.id}`, { method: "DELETE" });
                  await load();
                }}
              >
                {t.aiRules.remove}
              </button>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}
