/**
 * 诊断页：把「runner 没认出来的东西」摊开给人看，用于补写新 pattern / 解析器。
 *
 * @COSME 奖品分多类别、每类多模式、DOM 各不相同。runner 遇到没见过的版式时
 * 不会瞎点，而是安全中止并回传现场；这一页就是那些现场的落地展示。
 *
 * 元素清单支持一键复制 —— 拿去直接对着写选择器，通常不必再上站点复现。
 */
"use client";

import { useCallback, useEffect, useState } from "react";
import type { InspectedElement, PatternDiagnostics } from "@cosme/contract";
import { Nav } from "../nav.tsx";
import { useT } from "@/i18n/context.tsx";
import type { Dict } from "@/i18n/dict.ts";
import { Icon } from "../lucide-icon.tsx";
import { AiRules } from "./ai-rules.tsx";

interface UnknownPattern {
  presentId: string;
  accountId: string;
  name: string | null;
  brand: string | null;
  link: string | null;
  updatedAt: string;
  diagnostics: PatternDiagnostics | null;
}

interface Anomaly {
  fingerprint: string;
  url: string;
  title: string;
  triedPatterns: { name: string; reason: string }[];
  elements: InspectedElement[];
  bodyExcerpt: string;
  screenshot: string | null;
  htmlSnapshot: string | null;
  seenCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  affected: { presentId: string; accountId: string; name: string | null; brand: string | null }[];
}

interface UnrecognizedSource {
  source: string;
  note: string;
  at: string | null;
  diagnostics: PatternDiagnostics | null;
}

export default function DiagnosticsPage() {
  const t = useT();
  const [data, setData] = useState<{
    anomalies: Anomaly[];
    unknownPatterns: UnknownPattern[];
    unrecognizedSources: UnrecognizedSource[];
  } | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/diagnostics");
    if (res.ok) setData(await res.json());
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (!data) {
    return (
      <main className="page app-main">
        <Nav current="/diagnostics" t={t} />
        <p>{t.common.loading}</p>
      </main>
    );
  }

  const total = data.anomalies.length + data.unrecognizedSources.length;

  return (
    <main className="page app-main">
      <Nav current="/diagnostics" t={t} />

      <h1 className="page-title">{t.diag.title}</h1>
      <p className="page-sub">
        {t.diag.sub} <code>apps/runner/src/cosme/patterns/</code>
      </p>

      {total === 0 && (
        <div className="empty">
          <Icon name="circle-check" />
          <p className="empty-title">{t.diag.none}</p>
        </div>
      )}

      {/* 异常聚合（主视图）：一种异常一张卡，带可视证据与出现次数 */}
      {data.anomalies.length > 0 && (
        <section className="section">
          <div className="section-name">
            {t.diag.anomalies}（{data.anomalies.length}）
          </div>
          {data.anomalies.map((a) => (
            <AnomalyCard key={a.fingerprint} a={a} t={t} onResolved={() => void load()} />
          ))}
        </section>
      )}

      {data.unrecognizedSources.length > 0 && (
        <section className="section">
          <div className="section-name">
            {t.diag.unrecognizedSources}（{data.unrecognizedSources.length}）
          </div>
          {data.unrecognizedSources.map((s) => (
            <Card key={s.source} t={t} title={s.source} subtitle={s.note} at={s.at} diagnostics={s.diagnostics} />
          ))}
        </section>
      )}

      {data.unknownPatterns.length > 0 && (
        <section className="section">
          <div className="section-name">{t.diag.unknownFlows}（{data.unknownPatterns.length}）</div>
          {data.unknownPatterns.map((u) => (
            <Card
              key={`${u.accountId}-${u.presentId}`}
              t={t}
              title={`${u.brand ? `${u.brand} · ` : ""}${u.name ?? u.presentId}`}
              subtitle={u.link ?? ""}
              at={u.updatedAt}
              diagnostics={u.diagnostics}
            />
          ))}
        </section>
      )}

      <AiRules />
    </main>
  );
}

/**
 * 一种异常的现场卡。
 *
 * 「可视证据」是硬要求：优先显示截图；截图缺失时用 **sandbox iframe**
 * 还原 HTML 快照——留给人看的是页面，不是 DOM 文本。元素清单收在折叠里，
 * 需要写选择器时再展开。
 */
function AnomalyCard({ a, t, onResolved }: { a: Anomaly; t: Dict; onResolved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  async function resolve() {
    setBusy(true);
    try {
      const res = await fetch(`/api/diagnostics/${a.fingerprint}`, { method: "PATCH" });
      if (res.ok) onResolved();
    } finally {
      setBusy(false);
    }
  }

  async function copyElements() {
    await navigator.clipboard
      .writeText(a.elements.map((e) => `${e.tag}\t${e.type ?? ""}\t${e.selector}\t${e.text}`).join("\n"))
      .catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className="glass panel spot diag-card">
      <div className="row wrap spread">
        <strong>{a.title || a.url}</strong>
        <span className="row wrap u-gap-4">
          <span className="pill warn">{t.diag.seenTimes(a.seenCount)}</span>
          {a.affected.length > 0 && <span className="pill">{t.diag.affected(a.affected.length)}</span>}
        </span>
      </div>
      <p className="tiny muted break-all">
        <code>{a.url}</code>
      </p>

      {/* 可视证据 */}
      {a.screenshot ? (
        // eslint-disable-next-line @next/next/no-img-element -- data URI 截图
        <img className="diag-shot" src={a.screenshot} alt="" />
      ) : a.htmlSnapshot ? (
        <iframe
          className="diag-shot"
          sandbox=""
          title={a.title || a.url}
          srcDoc={a.htmlSnapshot}
        />
      ) : (
        <p className="tiny muted">{t.diag.noVisual}</p>
      )}

      {a.triedPatterns.length > 0 && (
        <dl className="kv spaced">
          <dt>{t.diag.triedPatterns}</dt>
          <dd>
            {a.triedPatterns.map((x) => (
              <div key={x.name} className="tiny">
                <code>{x.name}</code> — {x.reason}
              </div>
            ))}
          </dd>
        </dl>
      )}

      <div className="actions">
        <button type="button" className="btn-ghost btn-small" onClick={() => void copyElements()}>
          {copied ? (
            <>
              <Icon name="check" />
              {t.diag.copied}
            </>
          ) : (
            t.diag.copyElements
          )}
        </button>
        <button type="button" className="btn btn-small" onClick={() => void resolve()} disabled={busy}>
          {busy ? "…" : t.diag.markResolved}
        </button>
      </div>

      {/* 元素清单与正文摘要收在设计包的 details.disclosure 里，需要写选择器时再展开 */}
      <div className="list divided u-mt-4">
        <ElementsDisclosure elements={a.elements} t={t} />
        {a.bodyExcerpt && <ExcerptDisclosure text={a.bodyExcerpt} t={t} />}
      </div>
    </div>
  );
}

function Card({
  t,
  title,
  subtitle,
  at,
  diagnostics,
}: {
  t: Dict;
  title: string;
  subtitle: string;
  at: string | null;
  diagnostics: PatternDiagnostics | null;
}) {
  const [copied, setCopied] = useState(false);

  async function copyElements() {
    if (!diagnostics) return;
    const text = diagnostics.elements
      .map((e) => `${e.tag}\t${e.type ?? ""}\t${e.selector}\t${e.text}`)
      .join("\n");
    await navigator.clipboard.writeText(text).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className="glass panel spot diag-card">
      <div className="row wrap spread">
        <strong>{title}</strong>
        {at && <span className="tiny muted num">{at}</span>}
      </div>
      {subtitle && <p className="small muted">{subtitle}</p>}

      {!diagnostics && (
        <p className="small muted">
          {t.diag.noBundle}
        </p>
      )}

      {diagnostics && (
        <>
          <dl className="kv spaced">
            <dt>{t.diag.stuckAt}</dt>
            <dd>
              <code className="mono tiny">{diagnostics.url}</code>
            </dd>
            <dt>{t.diag.pageTitle}</dt>
            <dd>{diagnostics.title || t.common.none}</dd>
            {diagnostics.triedPatterns.length > 0 && (
              <>
                <dt>{t.diag.triedPatterns}</dt>
                <dd>
                  {diagnostics.triedPatterns.map((tried) => (
                    <div key={tried.name} className="tiny">
                      <code>{tried.name}</code> — {tried.reason}
                    </div>
                  ))}
                </dd>
              </>
            )}
          </dl>

          <div className="actions">
            <button type="button" className="btn-ghost btn-small" onClick={copyElements}>
              {copied ? (
                <>
                  <Icon name="check" />
                  {t.diag.copied}
                </>
              ) : (
                t.diag.copyElements
              )}
            </button>
          </div>

          <div className="list divided u-mt-4">
            <ElementsDisclosure elements={diagnostics.elements} t={t} />
            {diagnostics.bodyExcerpt && <ExcerptDisclosure text={diagnostics.bodyExcerpt} t={t} />}
          </div>
        </>
      )}
    </div>
  );
}

/** 元素清单（折叠）：表格只在展开时渲染，长清单不拖慢页面 */
function ElementsDisclosure({ elements, t }: { elements: InspectedElement[]; t: Dict }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="disclosure flush" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {t.diag.elements}
        <span className="summary-meta">{elements.length}</span>
      </summary>
      {open && (
        <div className="disclosure-body">
          <ElementTable elements={elements} t={t} />
        </div>
      )}
    </details>
  );
}

function ExcerptDisclosure({ text, t }: { text: string; t: Dict }) {
  return (
    <details className="disclosure flush">
      <summary>{t.diag.bodyExcerpt}</summary>
      <p className="disclosure-body tiny muted pre-wrap">{text}</p>
    </details>
  );
}

function ElementTable({ elements, t }: { elements: InspectedElement[]; t: Dict }) {
  return (
    <div className="table-wrap">
      <table className="tbl">
        <thead>
          <tr>
            <th>{t.diag.tag}</th>
            <th>{t.diag.kind}</th>
            <th>{t.diag.selector}</th>
            <th>{t.diag.text}</th>
          </tr>
        </thead>
        <tbody>
          {elements.map((e, i) => (
            <tr key={`${e.selector}-${i}`}>
              <td>{e.tag}</td>
              <td>{e.type ?? t.common.none}</td>
              <td className="mono tiny">{e.selector}</td>
              <td>{e.text.slice(0, 60)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

