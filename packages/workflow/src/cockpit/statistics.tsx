import { FileRef, CopyValue } from "@niwa-labs/ui-kit";
import { useCall } from "@niwa-labs/cockpit-sdk";
import { formatDuration, PageSection } from "@niwa-labs/ui-kit";
import { useState } from "react";
import type { Measures } from "../contracts.ts";
import { catalogue, catalogueEvents } from "./catalogue-actions.ts";
import { formatCostUsd, formatTokens, formatUsageCompact, formatUsageDetail } from "./usage.ts";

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

export function Statistics({ id, versions = [] }: { id?: string; versions?: string[] }) {
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const [compare, setCompare] = useState<[string, string]>();
  const result = useCall(
    catalogue.stats,
    id ? { id, section: "versions", limit: 100 } : { limit: 100 },
    { refreshOn: catalogueEvents },
  );
  const scriptRuns = useCall(
    catalogue.stats,
    { subjectKind: "script", limit: 100 },
    { enabled: !id, refreshOn: catalogueEvents },
  );
  const compared = useCall(
    catalogue.stats,
    { id: id ?? "", section: "versions", ...(compare ? { compare } : {}) },
    { enabled: !!compare && !!id, refreshOn: catalogueEvents },
  );
  const stats = result.data;
  if (!stats) return <p role="status">{result.error?.message ?? "Загружаю статистику…"}</p>;
  const m = stats.total;
  const failures = m.failures ?? [];
  const agentCalls = m.agentCalls ?? [];
  const caveats = stats.caveats ?? [];
  const scriptWorkflows =
    scriptRuns.data?.scope === "all" ? (scriptRuns.data.workflows ?? []) : [];
  const times = [
    { label: "Агенты", value: m.time?.agentMs ?? 0, color: "var(--state-running)" },
    { label: "Ответы человека", value: m.time?.humanMs ?? 0, color: "var(--state-waiting)" },
    { label: "Таймеры", value: m.time?.timerMs ?? 0, color: "var(--state-done)" },
    { label: "Прочее", value: m.time?.otherMs ?? 0, color: "var(--muted-foreground)" },
  ];
  const statVersions = stats.scope === "workflow" ? (stats.versions ?? []) : [];
  const comparedVersions = compared.data?.scope === "workflow" ? (compared.data.versions ?? []) : [];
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
                      <CopyValue value={c.model} label={c.model.replace(/^m:[^:]*:/, "").split(":v:")[0] ?? c.model} />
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
            {[
              ["Первая версия", a || versions.at(-2)!],
              ["Вторая версия", b || versions.at(-1)!],
            ].map(([title, val], i) => (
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
          {compare && compared.error && <p role="alert">{compared.error.message}</p>}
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
