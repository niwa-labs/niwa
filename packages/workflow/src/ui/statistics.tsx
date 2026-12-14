import { useLive, useNiwa } from "@niwa-labs/ui";
import { CopyValue, FileRef, formatDuration, PageSection } from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useState } from "react";
import type { z } from "zod";

import type { Measures, StatsOutput } from "../contracts.ts";
import { catalogue, WORKFLOW_LIVE_TOPIC } from "./catalogue-actions.ts";
import { formatCostUsd, formatTokens, formatUsageCompact, formatUsageDetail } from "./usage.ts";

type StatsResult = z.infer<typeof StatsOutput>;

const percent = (rate: number | null) => (rate === null ? "—" : Math.round(rate * 100) + "%");
const duration = (ms?: number) => (ms === undefined ? "—" : formatDuration(ms));
const metrics: [string, (m: Measures) => string | number][] = [
  ["Запуски", (m) => m.runs],
  ["Выполнены", (m) => m.outcomes.done ?? 0],
  ["Ошибки", (m) => m.outcomes.failed ?? 0],
  ["Остановлены", (m) => m.outcomes.cancelled ?? 0],
  ["На паузе", (m) => m.outcomes.paused ?? 0],
  ["В работе", (m) => m.outcomes.running ?? 0],
  ["Без участия человека", (m) => percent(m.cleanRate)],
  ["Медиана", (m) => duration(m.duration?.p50)],
  ["90% запусков до", (m) => duration(m.duration?.p90)],
];

export function Statistics({ id, versions = [] }: { readonly id?: string; readonly versions?: readonly string[] }) {
  const client = useNiwa();
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const [compare, setCompare] = useState<[string, string]>();

  const [stats, setStats] = useState<StatsResult | null>(null);
  const [statsError, setStatsError] = useState<string | null>(null);
  const [scriptRuns, setScriptRuns] = useState<StatsResult | null>(null);
  const [compared, setCompared] = useState<StatsResult | null>(null);
  const [compareError, setCompareError] = useState<string | null>(null);

  const loadStats = useCallback(async () => {
    setStatsError(null);
    try {
      const next = await client.call<StatsResult>(
        catalogue.stats.name,
        id ? { id, section: "versions", limit: 100 } : { limit: 100 },
      );
      setStats(next);
      if (!id) {
        const scripts = await client.call<StatsResult>(catalogue.stats.name, { subjectKind: "script", limit: 100 });
        setScriptRuns(scripts);
      }
    } catch (err) {
      setStatsError(err instanceof Error ? err.message : String(err));
    }
  }, [client, id]);

  const loadCompared = useCallback(async () => {
    if (!compare || !id) return;
    setCompareError(null);
    try {
      const next = await client.call<StatsResult>(catalogue.stats.name, {
        id,
        section: "versions",
        compare,
      });
      setCompared(next);
    } catch (err) {
      setCompareError(err instanceof Error ? err.message : String(err));
    }
  }, [client, compare, id]);

  useEffect(() => {
    void loadStats();
  }, [loadStats]);

  useEffect(() => {
    void loadCompared();
  }, [loadCompared]);

  useLive(WORKFLOW_LIVE_TOPIC, {
    onEvent: () => {
      void loadStats();
      void loadCompared();
    },
  });

  if (!stats) return <p role="status">{statsError ?? "Загружаю статистику…"}</p>;
  const m = stats.total;
  const failures = m.failures ?? [];
  const agentCalls = m.agentCalls ?? [];
  const caveats = stats.caveats ?? [];
  const scriptWorkflows = scriptRuns?.scope === "all" ? (scriptRuns.workflows ?? []) : [];
  const times = [
    { label: "Агенты", value: m.time?.agentMs ?? 0, color: "var(--state-running)" },
    { label: "Ответы человека", value: m.time?.humanMs ?? 0, color: "var(--state-waiting)" },
    { label: "Таймеры", value: m.time?.timerMs ?? 0, color: "var(--cyan)" },
    { label: "Прочее", value: m.time?.otherMs ?? 0, color: "var(--muted-foreground)" },
  ];
  const statVersions = stats.scope === "workflow" ? (stats.versions ?? []) : [];
  const comparedVersions = compared?.scope === "workflow" ? (compared.versions ?? []) : [];

  return (
    <PageSection title="Как идут сценарии">
      <dl className="desk-metrics">
        {metrics.map(([label, read]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{read(m)}</dd>
          </div>
        ))}
        {m.usage && (
          <div data-slot="stats-tokens" title={formatUsageDetail(m.usage)}>
            <dt>Токены</dt>
            <dd className="tabular-nums">{formatTokens(m.usage.total)}</dd>
          </div>
        )}
        {m.usage && m.usage.costUsd > 0 && (
          <div data-slot="stats-cost" title={formatUsageDetail(m.usage)}>
            <dt>Стоимость</dt>
            <dd className="tabular-nums">{formatCostUsd(m.usage.costUsd)}</dd>
          </div>
        )}
      </dl>
      {m.runs > 0 && (
        <div>
          <div className="desk-time-bar" aria-hidden>
            {times
              .filter((t) => t.value > 0)
              .map((t) => (
                <i key={t.label} style={{ flexGrow: t.value, background: t.color }} />
              ))}
          </div>
          <ul className="desk-time-key">
            {times.map((t) => (
              <li key={t.label}>
                <i style={{ background: t.color }} />
                {t.label} {duration(t.value)}
              </li>
            ))}
          </ul>
          {failures.length > 0 && <h3>Где ломаются</h3>}
          {failures.map((f) => (
            <p key={f.phase ?? ""}>
              {f.phase ?? "Вне фаз"} · ошибок {f.count}
            </p>
          ))}
          {agentCalls.length > 0 && (
            <section className="nw-stat-group">
              <h3>Работа агентов</h3>
              {agentCalls.map((c) => (
                <div className="nw-stat-row" key={c.harness + "/" + c.model}>
                  <div>
                    <strong>{c.harness}</strong>{" "}
                    {c.model && (
                      <CopyValue
                        value={c.model}
                        label={c.model.replace(/^m:[^:]*:/, "").split(":v:")[0] ?? c.model}
                      />
                    )}
                  </div>
                  <small>
                    Вызовы · {c.calls}　Ошибки · {c.failed ?? 0}
                    {c.usage && (
                      <span data-slot="agent-call-usage" title={formatUsageDetail(c.usage)}>
                        {"　"}
                        {formatUsageCompact(c.usage)}
                      </span>
                    )}
                  </small>
                  <b>{duration(c.ms ?? 0)}</b>
                </div>
              ))}
            </section>
          )}
        </div>
      )}
      {!id && scriptWorkflows.length > 0 && (
        <section className="nw-stat-group">
          <h3>Запуски по файлам</h3>
          {scriptWorkflows.map(
            (w) =>
              w.subject.kind === "script" && (
                <div className="nw-stat-row" key={w.subject.file}>
                  <FileRef path={w.subject.file} />
                  <small>Запуски · {w.measures.runs}</small>
                </div>
              ),
          )}
        </section>
      )}
      {stats.scope === "workflow" &&
        statVersions.map((v) => (
          <p key={v.version}>
            <code>{v.version.slice(0, 8)}</code> · запусков {v.measures.runs} · без участия человека{" "}
            {percent(v.measures.cleanRate)}
          </p>
        ))}
      {versions.length >= 2 && (
        <form
          className="desk-form"
          onSubmit={(e) => {
            e.preventDefault();
            setCompare([a || versions.at(-2)!, b || versions.at(-1)!]);
          }}
        >
          <div className="desk-tools">
            {(
              [
                ["Первая версия", a || versions.at(-2)!],
                ["Вторая версия", b || versions.at(-1)!],
              ] as const
            ).map(([title, val], i) => (
              <label key={title}>
                {title}
                <select value={val} onChange={(e) => (i ? setB : setA)(e.target.value)}>
                  {versions.map((v) => (
                    <option key={v} value={v}>
                      {v.slice(0, 8)}
                    </option>
                  ))}
                </select>
              </label>
            ))}
            <button disabled={(a || versions.at(-2)) === (b || versions.at(-1))}>Сравнить</button>
          </div>
          {compare && compareError && <p role="alert">{compareError}</p>}
          {compare && comparedVersions.length > 0 && (
            <table>
              <thead>
                <tr>
                  <th>Метрика</th>
                  {comparedVersions.map((v) => (
                    <th key={v.version}>{v.version.slice(0, 8)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {metrics.map(([label, read]) => (
                  <tr key={label}>
                    <th>{label}</th>
                    {comparedVersions.map((v) => (
                      <td key={v.version}>{read(v.measures)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </form>
      )}
      {caveats.length > 0 && (
        <details>
          <summary>Как считается статистика</summary>
          {caveats.map((note) => (
            <p key={note}>{note}</p>
          ))}
        </details>
      )}
    </PageSection>
  );
}
