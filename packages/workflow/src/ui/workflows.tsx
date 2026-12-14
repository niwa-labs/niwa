/** Workflow catalogue, details, statistics, registration, and launcher screen (`workflow.workflows`). */

import { defineScreen, target, useAction, useLive, useNiwa, type ScreenComponentProps } from "@niwa-labs/ui";
import { CopyValue, DataValue, FileRef, PageHeading, PageSection, SchemaView } from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useState } from "react";
import type { z } from "zod";

import { workflowRuns, type RunEntry, type WorkflowListItem } from "../actions.ts";
import {
  catalogue,
  WORKFLOW_LIVE_TOPIC,
  workflowCodeTarget,
  workflowLaunchTarget,
  workflowTarget,
} from "./catalogue-actions.ts";
import { LaunchView } from "./launch.tsx";
import { NavLink } from "./nav-link.tsx";
import { RunInlinePreview } from "./run-chip.tsx";
import { SourceCodeDetails, sourceUrlOf, WorkflowCodeView } from "./source-view.tsx";
import { Statistics } from "./statistics.tsx";
import { useViewerSummary } from "./viewer.ts";

type ListItem = z.infer<typeof WorkflowListItem>;
type CheckResult = z.infer<typeof catalogue.check.output>;
type RegisterResult = z.infer<typeof catalogue.register.output>;
type GetResult = z.infer<typeof catalogue.get.output>;
type InstallationResult = z.infer<typeof catalogue.installation.output>;

function Contract({ title, value }: { readonly title: string; readonly value: unknown }) {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) return null;
  return (
    <details className="nw-contract" open={title === "Вход"}>
      <summary>{title}</summary>
      {title === "Вход" || title === "Выход" ? <SchemaView schema={value} /> : <DataValue value={value} />}
    </details>
  );
}

export function WorkflowCatalogue({ view }: { readonly view?: "catalogue" | "statistics" | "register" }) {
  const client = useNiwa();
  const viewer = useViewerSummary();
  const [items, setItems] = useState<ListItem[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);

  const check = useAction<{ file: string }, CheckResult>(catalogue.check.name);
  const register = useAction<{ file: string; id?: string }, RegisterResult>(catalogue.register.name);

  const [query, setQuery] = useState("");
  const [file, setFile] = useState("");
  const [id, setId] = useState("");

  const loadList = useCallback(async () => {
    if (!viewer.can(catalogue.list)) return;
    setListError(null);
    try {
      const res = await client.call<{ items: ListItem[] }>(catalogue.list.name, { limit: 100, detail: "full" });
      setItems(res.items);
    } catch (err) {
      setListError(err instanceof Error ? err.message : String(err));
    }
  }, [client, viewer]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useLive(WORKFLOW_LIVE_TOPIC, { onEvent: () => void loadList() });

  const busy = check.pending || register.pending;
  const checked = check.data;
  const tabs = [
    { key: "catalogue" as const, label: "Каталог", allowed: viewer.can(catalogue.list) },
    { key: "statistics" as const, label: "Статистика", allowed: viewer.can(catalogue.stats) },
    { key: "register" as const, label: "Регистрация", allowed: viewer.can(catalogue.check) || viewer.can(catalogue.register) },
  ].filter((tab) => tab.allowed);
  const current = tabs.find((tab) => tab.key === view)?.key ?? tabs[0]?.key;
  const needle = query.trim().toLowerCase();
  const matches = items?.filter((w) =>
    [w.description, w.id, w.builtin?.name, ...(w.phases ?? []).map((p) => p.title)]
      .join(" ")
      .toLowerCase()
      .includes(needle),
  );

  return (
    <article className="desk-page" data-slot="workflows">
      <PageHeading title="Сценарии">
        {viewer.can(catalogue.start) && (
          <NavLink to={workflowLaunchTarget()} className="desk-primary">
            Запустить сценарий
          </NavLink>
        )}
      </PageHeading>
      <nav className="nw-tabs" aria-label="Разделы сценариев">
        {tabs.map((tab) => (
          <NavLink
            key={tab.key}
            to={
              tab.key === "catalogue"
                ? target.screen("workflow.workflows")
                : target.screen("workflow.workflows", { view: tab.key })
            }
            aria-current={current === tab.key ? "page" : undefined}
          >
            {tab.label}
          </NavLink>
        ))}
      </nav>
      {!current && <p>Нет доступных разделов сценариев.</p>}
      {current === "catalogue" && (
        <PageSection title={<>Зарегистрированные сценарии {items && <small>{items.length}</small>}</>}>
          <label className="nw-search">
            <span>Найти сценарий</span>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Название, фаза или ID"
            />
          </label>
          {!viewer.can(catalogue.list) ? (
            <p>Каталог недоступен для этого пользователя.</p>
          ) : listError ? (
            <p role="alert">{listError}</p>
          ) : !items ? (
            <p>Загружаю сценарии…</p>
          ) : !items.length ? (
            <p className="desk-empty">Сценариев ещё нет. Зарегистрируйте файл сценария.</p>
          ) : (
            <div className="desk-catalogue">
              {matches?.map((w) => (
                <article key={w.id} className="desk-card">
                  <NavLink to={workflowTarget(w.id)}>{w.description}</NavLink>
                  {viewer.isOwner && (
                    <>
                      {" "}
                      <NavLink className="desk-disclose" to={workflowCodeTarget(w.id)}>
                        Код
                      </NavLink>
                    </>
                  )}
                  {w.candidate && (
                    <>
                      {" "}
                      <span className="nw-tag" data-tone="amber">
                        Кандидат
                      </span>
                    </>
                  )}{" "}
                  <CopyValue value={w.id} />
                  <small>
                    Версия {w.version.slice(0, 8)} · версий {w.versionsCount ?? 1} · установок{" "}
                    {w.installationsCount ?? w.installations?.length ?? 0}
                  </small>
                  {!!w.phases?.length && <p>{w.phases.map((p) => p.title).join(" → ")}</p>}
                  {Boolean(w.broken) && <p role="alert">Сценарий требует исправления</p>}
                </article>
              ))}
              {!matches?.length && <p>Совпадений нет.</p>}
            </div>
          )}
        </PageSection>
      )}
      {current === "statistics" && <Statistics />}
      {current === "register" && (
        <PageSection title="Файл сценария">
          <form
            className="desk-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (busy) return;
              const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
              if (submitter?.value === "register") {
                void register
                  .call({ file: file.trim(), ...(id ? { id } : {}) })
                  .then(() => void loadList())
                  .catch(() => {});
              } else if (viewer.can(catalogue.check)) {
                void check.call({ file: file.trim() }).catch(() => {});
              }
            }}
          >
            <label>
              Файл сценария на хосте
              <input
                value={file}
                onChange={(e) => {
                  setFile(e.target.value);
                  check.reset();
                  register.reset();
                }}
                required
                placeholder="/путь/workflow.ts"
              />
            </label>
            {viewer.can(catalogue.register) && (
              <label>
                Зарегистрировать как
                <select
                  value={id}
                  onChange={(e) => {
                    setId(e.target.value);
                    register.reset();
                  }}
                >
                  <option value="">Новый сценарий</option>
                  {items
                    ?.filter((w) => !w.builtin)
                    .map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.description} · {w.id}
                      </option>
                    ))}
                </select>
              </label>
            )}
            <div className="desk-tools">
              {viewer.can(catalogue.check) && (
                <button type="submit" value="check" disabled={busy}>
                  Проверить
                </button>
              )}
              {viewer.can(catalogue.register) && (
                <button type="submit" value="register" disabled={busy}>
                  Зарегистрировать
                </button>
              )}
            </div>
          </form>
          {checked && (
            <div role="status">
              <strong>{checked.ok ? "Проверка пройдена" : "Ошибка проверки"}</strong> · <FileRef path={checked.file} />
              {[...(checked.errors ?? []), ...(checked.warnings ?? [])].map((e, i) => (
                <p key={i}>
                  <FileRef path={e.file} /> · строка {e.line}, столбец {e.column} · {e.message}
                </p>
              ))}
              <p>{checked.description}</p>
              <Contract title="Вход" value={checked.input} />
              <Contract title="Выход" value={checked.output} />
              <Contract title="События" value={checked.emits} />
            </div>
          )}
          {register.data && (
            <p role="status">
              {register.data.added ? "Зарегистрирована версия" : "Уже зарегистрирована"}{" "}
              {register.data.version.slice(0, 8)} ·{" "}
              <NavLink to={workflowTarget(register.data.id)}>{register.data.description}</NavLink>
              {(register.data.rechecked ?? []).map((r) => (
                <span key={r.id}>
                  {" "}
                  · {r.id} {r.ok ? "✓" : "сломан"}
                </span>
              ))}
            </p>
          )}
          {(check.error || register.error) && <p role="alert">{(check.error ?? register.error)?.message}</p>}
        </PageSection>
      )}
    </article>
  );
}

function Installation({
  id,
  builtin,
  onRemoved,
}: {
  readonly id: string;
  readonly builtin: boolean;
  readonly onRemoved: () => void;
}) {
  const client = useNiwa();
  const viewer = useViewerSummary();
  const [installation, setInstallation] = useState<InstallationResult | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const remove = useAction<{ id: string }, unknown>(catalogue.uninstall.name);

  const load = useCallback(async () => {
    if (!viewer.can(catalogue.installation)) return;
    setError(null);
    try {
      const next = await client.call<InstallationResult>(catalogue.installation.name, { id });
      setInstallation(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [client, id, viewer]);

  useEffect(() => {
    void load();
  }, [load]);

  useLive(WORKFLOW_LIVE_TOPIC, { onEvent: () => void load() });

  return (
    <li>
      <b>{installation?.description ?? id}</b> <CopyValue value={id} />
      {installation && <Contract title="Условия запуска" value={installation.on} />}
      {error && <p role="alert">{error}</p>}
      {!builtin && viewer.can(catalogue.uninstall) && (
        <button
          type="button"
          disabled={remove.pending}
          onClick={() => {
            if (window.confirm("Снять установку " + id + "?")) {
              void remove.call({ id }).then(onRemoved).catch(() => {});
            }
          }}
        >
          Снять установку
        </button>
      )}
      {remove.error && <p role="alert">{remove.error.message}</p>}
    </li>
  );
}

export function WorkflowDetails({ id }: { readonly id: string }) {
  const client = useNiwa();
  const viewer = useViewerSummary();
  const [entity, setEntity] = useState<GetResult | null>(null);
  const [entityError, setEntityError] = useState<string | null>(null);
  const [runs, setRuns] = useState<RunEntry[] | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const install = useAction<{ id: string; description: string }, unknown>(catalogue.install.name);

  const loadEntity = useCallback(async () => {
    if (!viewer.can(catalogue.get)) return;
    setEntityError(null);
    try {
      const next = await client.call<GetResult>(catalogue.get.name, {
        id,
        section: "versions",
        allVersions: true,
        limit: 20,
      });
      setEntity(next);
    } catch (err) {
      setEntityError(err instanceof Error ? err.message : String(err));
    }
  }, [client, id, viewer]);

  const loadHistory = useCallback(async () => {
    if (!viewer.can(workflowRuns)) return;
    setHistoryError(null);
    try {
      const next = await client.call<{ entries: RunEntry[] }>(workflowRuns.name, { workflow: id, limit: 20 });
      setRuns(next.entries);
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : String(err));
    }
  }, [client, id, viewer]);

  useEffect(() => {
    void loadEntity();
    void loadHistory();
  }, [loadEntity, loadHistory]);

  useLive(WORKFLOW_LIVE_TOPIC, {
    onEvent: () => {
      void loadEntity();
      void loadHistory();
    },
  });

  if (!entity) {
    return (
      <article className="desk-page">
        <NavLink className="nw-parent" to={target.screen("workflow.workflows")}>
          ← Сценарии
        </NavLink>
        <p>{!viewer.can(catalogue.get) ? "Нет доступа к сценарию." : (entityError ?? "Загружаю сценарий…")}</p>
      </article>
    );
  }

  const latest = entity.versions.find((v) => !v.candidate && !v.superseded);
  const installations = entity.installations ?? [];

  return (
    <article className="desk-page" data-slot="workflow-detail">
      <NavLink className="nw-parent" to={target.screen("workflow.workflows")}>
        ← Сценарии
      </NavLink>
      <header className="desk-heading">
        <div>
          <h1>
            {(latest ?? entity.versions[0])?.file
              .split(/[\\/]/)
              .at(-1)
              ?.replace(/\.[^.]+$/, "") ?? entity.description}
          </h1>
          <p className="nw-purpose">{entity.description}</p>
          <CopyValue value={id} />
        </div>
        {viewer.can(catalogue.start) && latest && !latest.broken && !latest.on?.length && (
          <NavLink to={workflowLaunchTarget({ id })} className="desk-primary">
            ▶ Запустить
          </NavLink>
        )}
      </header>
      <section className="desk-section">
        <h2>
          Версии <small>{entity.totalVersions}</small>
        </h2>
        {entity.versions.map((v) => (
          <details
            className="desk-version"
            key={v.version}
            open={v.version === (latest ?? entity.versions[0])?.version}
          >
            <summary>
              <span className="nw-tag" data-tone="blue">
                {v.version.slice(0, 8)}
              </span>{" "}
              {v.superseded
                ? "Заменена"
                : v.candidate
                  ? "Кандидат"
                  : v.version === latest?.version
                    ? "Текущая версия"
                    : (v.description ?? entity.description)}
            </summary>
            <div className="nw-file-row">
              <FileRef path={v.file} />
              <CopyValue value={v.version} label="Хеш версии" />
            </div>
            {viewer.isOwner && (
              <SourceCodeDetails url={sourceUrlOf({ workflow: id, version: v.version })} file={v.file} />
            )}
            {v.candidate && (
              <p className="nw-candidate">До принятия эта версия доступна только для проверочного запуска комплекта.</p>
            )}
            {v.broken && <p role="alert">{v.broken}</p>}
            {!!v.phases?.length && (
              <ol className="desk-phases">
                {v.phases.map((p) => (
                  <li key={p.title}>
                    <b>{p.title}</b>
                    {p.detail && <small>{p.detail}</small>}
                  </li>
                ))}
              </ol>
            )}
            <Contract title="Вход" value={v.input} />
            <Contract title="Выход" value={v.output} />
            <Contract title="События" value={v.emits} />
            <Contract title="Разрешения" value={v.uses} />
            <Contract title="Вызывает" value={v.calls} />
            <Contract title="Триггеры" value={v.on} />
          </details>
        ))}
      </section>
      <section className="desk-section">
        <h2>
          Установки <small>{installations.length}</small>
        </h2>
        {!installations.length && <p>{latest?.on?.length ? "Подписок пока нет." : "У этой версии нет подписок."}</p>}
        <ul>
          {installations.map((sub) => (
            <Installation key={sub} id={sub} builtin={!!entity.builtin} onRemoved={() => void loadEntity()} />
          ))}
        </ul>
        {viewer.can(catalogue.install) && !!latest?.on?.length && !latest.broken && (
          <form
            className="desk-form"
            onSubmit={(e) => {
              e.preventDefault();
              const data = new FormData(e.currentTarget);
              void install
                .call({ id, description: String(data.get("description")).trim() })
                .then(() => void loadEntity())
                .catch(() => {});
            }}
          >
            <label>
              Описание установки
              <input name="description" minLength={3} maxLength={60} required />
            </label>
            <button type="submit" disabled={install.pending}>
              Установить последнюю версию
            </button>
            {install.error && <p role="alert">{install.error.message}</p>}
          </form>
        )}
      </section>
      {viewer.can(workflowRuns) && (
        <section className="desk-section">
          <h2>Запуски</h2>
          {historyError ? (
            <p role="alert">{historyError}</p>
          ) : !runs ? (
            <p>Загружаю…</p>
          ) : runs.length ? (
            <ul className="flex flex-col gap-2">
              {runs.map((r) => (
                <li key={r.run} className="flex min-w-0 flex-wrap items-center gap-2">
                  <RunInlinePreview entry={r} />
                  <small className="tabular-nums text-muted-foreground">
                    {new Date(r.requestedAt).toLocaleString("ru", {
                      day: "numeric",
                      month: "short",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </small>
                </li>
              ))}
            </ul>
          ) : (
            <p>Запусков по этому сценарию ещё не было.</p>
          )}
        </section>
      )}
      {viewer.can(catalogue.stats) && <Statistics key={id} id={id} versions={entity.versions.map((v) => v.version)} />}
    </article>
  );
}

export interface WorkflowsScreenParams extends Record<string, unknown> {
  readonly view?: "catalogue" | "statistics" | "register" | "launch" | "detail" | "code";
  readonly id?: string;
  readonly run?: string;
  readonly project?: string;
  readonly version?: string;
}

function WorkflowsScreenView({ params }: ScreenComponentProps<WorkflowsScreenParams>) {
  if (params.view === "launch") {
    return <LaunchView initialId={params.id} run={params.run} project={params.project} />;
  }
  if (params.view === "code" && params.id) {
    return <WorkflowCodeView id={params.id} version={params.version} />;
  }
  if ((params.view === "detail" || (!params.view && params.id)) && params.id) {
    return <WorkflowDetails id={params.id} />;
  }
  const tab =
    params.view === "statistics" || params.view === "register" || params.view === "catalogue"
      ? params.view
      : undefined;
  return <WorkflowCatalogue view={tab} />;
}

export const WorkflowsScreen = defineScreen<WorkflowsScreenParams>({
  id: "workflow.workflows",
  title: "Сценарии",
  layouts: ["full", "pane"],
  component: WorkflowsScreenView,
});
