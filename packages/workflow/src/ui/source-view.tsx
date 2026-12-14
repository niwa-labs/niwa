/** Workflow source code viewer components built on `@niwa-labs/ui` + `@niwa-labs/ui-kit`. */

import { useLive, useNiwa } from "@niwa-labs/ui";
import { CopyValue, FileRef, IdChip } from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useState } from "react";
import type { z } from "zod";

import { workflowInspect, type WorkflowInspection } from "../actions.ts";
import { catalogue, runTarget, WORKFLOW_LIVE_TOPIC, workflowTarget } from "./catalogue-actions.ts";
import { NavLink } from "./nav-link.tsx";
import { useViewerSummary } from "./viewer.ts";

export function sourceUrlOf(targetInfo: { seq?: number; workflow?: string; version?: string }): string | undefined {
  if (targetInfo.seq !== undefined) return `/api/source?seq=${encodeURIComponent(String(targetInfo.seq))}`;
  if (targetInfo.workflow !== undefined) {
    const params = new URLSearchParams({ workflow: targetInfo.workflow });
    if (targetInfo.version !== undefined) params.set("version", targetInfo.version);
    return `/api/source?${params.toString()}`;
  }
  return undefined;
}

type FetchState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly text: string }
  | { readonly status: "error"; readonly message: string };

export function SourceCodeView({
  url,
  file,
}: {
  readonly url: string | undefined;
  readonly file?: string | undefined;
}) {
  const [state, setState] = useState<FetchState>(() => (url ? { status: "loading" } : { status: "idle" }));

  useEffect(() => {
    if (!url) {
      setState({ status: "idle" });
      return;
    }
    const controller = new AbortController();
    setState({ status: "loading" });
    fetch(url, { credentials: "same-origin", signal: controller.signal })
      .then(async (response) => {
        const body = await response.text();
        if (!response.ok) throw new Error(body.trim() || `HTTP ${String(response.status)}`);
        setState({ status: "ready", text: body });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({ status: "error", message: error instanceof Error ? error.message : String(error) });
      });
    return () => controller.abort();
  }, [url]);

  if (!url) return <p className="text-sm text-muted-foreground">Исходный файл для этого сценария недоступен.</p>;

  const lines = state.status === "ready" ? state.text.replace(/\r\n/g, "\n").split("\n") : [];

  return (
    <div className="nw-source-view" data-slot="workflow-source">
      <div className="nw-source-bar">
        {file && <FileRef path={file} />}
        <div className="desk-tools">
          {state.status === "ready" && <CopyValue value={state.text} label="Копировать код" />}
          <a className="desk-disclose" target="_blank" rel="noreferrer" href={url}>
            Сырой файл ↗
          </a>
        </div>
      </div>
      {state.status === "loading" && <p className="text-sm text-muted-foreground">Загружаю код сценария…</p>}
      {state.status === "error" && (
        <p role="alert" className="text-sm text-destructive">
          Не удалось загрузить код: {state.message}
        </p>
      )}
      {state.status === "ready" && (
        <div className="nw-code-frame">
          <table className="nw-code-table">
            <tbody>
              {lines.map((line, index) => (
                <tr key={index}>
                  <td className="nw-code-ln" aria-hidden="true">
                    {index + 1}
                  </td>
                  <td className="nw-code-line">
                    <code>{line === "" ? "\u00a0" : line}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function SourceCodeDetails({
  url,
  file,
  title = "Код сценария",
}: {
  readonly url: string | undefined;
  readonly file?: string | undefined;
  readonly title?: string;
}) {
  const [opened, setOpened] = useState(false);
  if (!url) return null;
  return (
    <details
      className="nw-contract"
      onToggle={(event) => {
        if ((event.currentTarget as HTMLDetailsElement).open) setOpened(true);
      }}
    >
      <summary>{title}</summary>
      {opened && <SourceCodeView url={url} file={file} />}
    </details>
  );
}

export function RunCodeView({ run }: { readonly run: string }) {
  const client = useNiwa();
  const viewer = useViewerSummary();
  const [data, setData] = useState<WorkflowInspection | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!viewer.can(workflowInspect)) {
      setLoading(false);
      return;
    }
    setError(null);
    try {
      const next = await client.call<WorkflowInspection>(workflowInspect.name, { run, section: "origin" });
      setData(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, run, viewer]);

  useEffect(() => {
    void load();
  }, [load]);

  useLive(WORKFLOW_LIVE_TOPIC, { onEvent: () => void load() });

  if (viewer.summary !== null && !viewer.isOwner) {
    return (
      <article className="desk-page p-4">
        <p className="text-sm text-muted-foreground">Код сценария доступен только владельцу.</p>
      </article>
    );
  }
  if (loading && data === null) return <p className="p-4 text-sm text-muted-foreground">Загружаю запуск…</p>;
  if (error !== null) {
    return (
      <article className="desk-page p-4">
        <p role="alert" className="text-sm text-destructive">
          Не удалось открыть запуск: {error}
        </p>
      </article>
    );
  }

  const origin = data?.origin;
  if (!origin) {
    return (
      <article className="desk-page p-4">
        <p className="text-sm text-muted-foreground">Исходный файл для этого запуска недоступен.</p>
      </article>
    );
  }
  const title = origin.label ?? origin.file.split(/[\\/]/).at(-1) ?? run;
  const url = sourceUrlOf({
    ...(origin.sourceSeq === undefined ? {} : { seq: origin.sourceSeq }),
    ...(origin.workflow === undefined ? {} : { workflow: origin.workflow }),
    ...(origin.version === undefined ? {} : { version: origin.version }),
  });

  return (
    <article data-slot="run-code-page" className="flex min-w-0 flex-col gap-3 p-4">
      <header className="flex min-w-0 flex-col gap-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="min-w-0 text-base font-semibold">{title}</h2>
          <IdChip id={run} />
        </div>
        <div className="desk-tools">
          <NavLink className="desk-disclose" to={runTarget(run)}>
            ← К запуску
          </NavLink>
          {origin.workflow && (
            <NavLink className="desk-disclose" to={workflowTarget(origin.workflow)}>
              Карточка сценария
            </NavLink>
          )}
        </div>
      </header>
      <SourceCodeView url={url} file={origin.file} />
    </article>
  );
}

type WorkflowGetOutput = z.infer<typeof catalogue.get.output>;

export function WorkflowCodeView({ id, version }: { readonly id: string; readonly version?: string }) {
  const client = useNiwa();
  const viewer = useViewerSummary();
  const [entity, setEntity] = useState<WorkflowGetOutput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<string>(version ?? "");

  const load = useCallback(async () => {
    if (!viewer.can(catalogue.get)) return;
    setError(null);
    try {
      const next = await client.call<WorkflowGetOutput>(catalogue.get.name, {
        id,
        section: "versions",
        allVersions: true,
        limit: 50,
        includeSchemas: false,
      });
      setEntity(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [client, id, viewer]);

  useEffect(() => {
    void load();
  }, [load]);

  useLive(WORKFLOW_LIVE_TOPIC, { onEvent: () => void load() });

  if (viewer.summary !== null && !viewer.isOwner) {
    return (
      <article className="desk-page p-4">
        <p className="text-sm text-muted-foreground">Код сценария доступен только владельцу.</p>
      </article>
    );
  }
  if (!entity) {
    return (
      <article className="desk-page p-4">
        <p className="text-sm text-muted-foreground">
          {!viewer.can(catalogue.get) ? "Нет доступа к сценарию." : (error ?? "Загружаю сценарий…")}
        </p>
      </article>
    );
  }

  const latest = entity.versions.filter((v) => !v.candidate && !v.superseded).at(-1) ?? entity.versions.at(-1);
  const current = entity.versions.find((v) => v.version === selectedVersion) ?? latest;
  const title = current?.file.split(/[\\/]/).at(-1) ?? entity.description;
  const url = current ? sourceUrlOf({ workflow: id, version: current.version }) : undefined;

  return (
    <article data-slot="workflow-code-page" className="flex min-w-0 flex-col gap-3 p-4">
      <header className="flex min-w-0 flex-col gap-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="min-w-0 text-base font-semibold">{title}</h2>
          <CopyValue value={id} />
        </div>
        <div className="desk-tools">
          <NavLink className="desk-disclose" to={workflowTarget(id)}>
            ← К сценарию
          </NavLink>
          {entity.versions.length > 1 && (
            <label className="text-xs text-muted-foreground">
              Версия{" "}
              <select
                value={current?.version ?? ""}
                onChange={(event) => setSelectedVersion(event.target.value)}
              >
                {entity.versions.toReversed().map((v) => (
                  <option key={v.version} value={v.version}>
                    {v.version.slice(0, 8)}
                    {v.version === latest?.version
                      ? " (текущая)"
                      : v.superseded
                        ? " (заменена)"
                        : v.candidate
                          ? " (кандидат)"
                          : ""}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      </header>
      <SourceCodeView url={url} file={current?.file} />
    </article>
  );
}
