import { runSummary } from "./run-summary.ts";
import { PageLink, useCall, useViewer, type HomeTileProps } from "@niwa-labs/cockpit-sdk";
import { useEffect, useMemo } from "react";
import { workflowRuns, type RunEntry } from "../actions.ts";
import { catalogueEvents } from "./catalogue-actions.ts";
import { CopyValue } from "@niwa-labs/ui-kit";
import { IsolationMark } from "./isolation-mark.tsx";
import { RunTrack } from "./track.tsx";
import { RunCommands } from "./run-commands.tsx";
import { runCodePath } from "./source-view.tsx";

const groups = [
  ["decision", "Ожидают решения"],
  ["running", "В работе"],
  ["waiting", "Ожидают события"],
  ["finished", "Завершились"],
] as const;
const metricPaths = {
  decision: "M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-9l-6 4v-4a2 2 0 0 1-1-2V6a2 2 0 0 1 2-2ZM12 8v3m0 3h.01",
  running: "M2 12h5l4-9 4 18 3-9h4",
  waiting: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2",
  finished: "M5 21V4m0 1c6-5 9 4 15-1v10c-6 5-9-4-15 1",
};
function bucket(run: RunEntry) {
  if (run.state === "finished") return "finished";
  if (run.requests || run.manualPause || run.state === "paused") return "decision";
  return /^(sleep |wait )/.test(run.waiting ?? "") ? "waiting" : "running";
}
function useRuns() {
  return useCall(workflowRuns, {}, { refreshOn: catalogueEvents });
}

export function RunSummary({ project }: HomeTileProps) {
  const runs = useRuns();
  const visible = runs.data?.entries.filter((r) => !project || r.directory === project);
  return (
    <div>
      <div className="desk-strip">
        <svg className="desk-flow" viewBox="0 0 1100 130" preserveAspectRatio="none" fill="none" aria-hidden>
          {Array.from({ length: 19 }, (_, i) => (
            <path
              key={i}
              stroke="currentColor"
              d={`M0 ${118 - i * 2} C240 ${124 - i * 6} 310 ${-40 + i * 8} 555 ${64 + i * 3} S865 ${132 - i * 8} 1100 ${14 + i * 4}`}
            />
          ))}
        </svg>
        {groups.map(([key, title]) => {
          const count = visible?.filter((r) => bucket(r) === key).length;
          return (
            <button
              key={key}
              data-kind={key}
              disabled={!count}
              onClick={() => document.getElementById("group-" + key)?.scrollIntoView({ block: "start" })}
            >
              <span>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d={metricPaths[key]} />
                </svg>
                {title}
              </span>
              <b>{count ?? "—"}</b>
              <span className="desk-meter" aria-hidden>
                <i style={{ width: visible?.length ? ((count ?? 0) / visible.length * 100) + "%" : "0%" }} />
              </span>
            </button>
          );
        })}
      </div>
      {runs.data && runs.data.total > runs.data.entries.length && (
        <p className="mt-2 text-sm text-muted-foreground">
          Сводка по последним {runs.data.entries.length} из {runs.data.total} запусков · <PageLink to="/runs">Все запуски →</PageLink>
        </p>
      )}
    </div>
  );
}

export function DashboardRuns({ project, reportProjects }: HomeTileProps) {
  const runs = useRuns();
  const viewer = useViewer();
  const directories = useMemo(
    () => [...new Set(runs.data?.entries.flatMap((r) => (r.directory ? [r.directory] : [])))],
    [runs.data],
  );
  useEffect(() => reportProjects?.(directories), [directories, reportProjects]);
  const visible = runs.data?.entries.filter((r) => !project || r.directory === project);
  return (
    <section className="desk-section" data-slot="runs-tile">
      <header className="desk-tools">
        <h2>Сценарии</h2>
        <PageLink to="/workflows">Каталог сценариев</PageLink>
        {viewer.can("workflow.start") && (
          <PageLink
            className="desk-primary"
            to={"/workflows/launch" + (project ? "?project=" + encodeURIComponent(project) : "")}
          >
            <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
              <path d="M4 3.2a1 1 0 0 1 1.5-.86l8 4.8a1 1 0 0 1 0 1.72l-8 4.8A1 1 0 0 1 4 12.8Z" />
            </svg>
            Запустить сценарий
          </PageLink>
        )}
      </header>
      {runs.error ? (
        <p role="alert">{runs.error.message}</p>
      ) : !visible ? (
        <p>Загружаю запуски…</p>
      ) : (
        !visible.length && (
          <div className="desk-empty desk-first-run">
            <svg viewBox="0 0 144 54" fill="none" stroke="currentColor" aria-hidden="true">
              <path d="M12 27H30C47 27 44 10 60 10H84C100 10 97 27 114 27H132M30 27C47 27 44 44 60 44H84C100 44 97 27 114 27" />
              {[ [12, 27], [72, 10], [72, 44], [132, 27] ].map(([x, y]) =>
                <circle key={x + "-" + y} cx={x} cy={y} r="5" fill="var(--card)" />)}
              <circle cx="12" cy="27" r="2" fill="currentColor" />
            </svg>
            <h3>{project ? "В этом проекте пока нет запусков" : "Пока нет запусков"}</h3>
            <p>Здесь появятся этапы сценариев и запросы, которые требуют решения.</p>
          </div>
        )
      )}
      {groups.map(([key, title]) => {
        const entries = visible?.filter((r) => bucket(r) === key);
        if (!entries?.length) return null;
        return (
          <section className="desk-group" id={"group-" + key} key={key}>
            <h3>
              {title} · {entries.length}
            </h3>
            {entries
              .filter((r) => key !== "finished" || r.name !== "session-digest" || runSummary(r) !== "Выполнен")
              .slice(0, key === "finished" ? 3 : entries.length)
              .map((r) => (
                <article
                  data-slot="run-row"
                  data-kind={key}
                  data-result={r.about?.startsWith("failed: ") ? "failed" : runSummary(r) === "Выполнен" ? "success" : undefined}
                  key={r.run}
                  className="desk-run compact-run"
                >
                  <div className="desk-tools">
                    <PageLink to={"/runs/" + r.run}>{r.name}</PageLink>
                    {/* The compact RunEntry omits false. Session isolation, unlike this flag, can be unknown. */}
                    <IsolationMark boxed={r.boxed === true} subject="Сценарий" />
                    <small title={r.directory}>
                      {r.directory?.split("/").filter(Boolean).at(-1)} ·{" "}
                      {new Date(r.requestedAt).toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit" })}
                    </small>
                    <CopyValue value={r.run}/>
                    {viewer.owner && (r.sourceSeq !== undefined || r.workflow !== undefined) && (
                      <PageLink className="desk-disclose" to={runCodePath(r.run)}>
                        Код
                      </PageLink>
                    )}
                    <RunCommands run={r.run} state={r.state} workflow={r.workflow} compact />
                  </div>
                  <RunTrack entry={r} waiting={key === "waiting"} />
                </article>
              ))}
            {key === "finished" && <PageLink to="/runs">Все запуски →</PageLink>}
          </section>
        );
      })}
    </section>
  );
}
