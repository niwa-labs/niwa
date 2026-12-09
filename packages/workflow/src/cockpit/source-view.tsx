import { useEffect, useState } from "react";
import { PageLink, useCall, useViewer, type PageProps } from "@niwa-labs/cockpit-sdk";
import { CopyValue, FileRef, IdChip } from "@niwa-labs/ui-kit";
import type { z } from "zod";

import { workflowInspect, type WorkflowInspection } from "../actions.ts";
import { catalogue, catalogueEvents, workflowPath } from "./catalogue-actions.ts";

export function sourceUrlOf(target: { seq?: number; workflow?: string; version?: string }): string | undefined {
  if (target.seq !== undefined) return `/api/source?seq=${encodeURIComponent(String(target.seq))}`;
  if (target.workflow !== undefined) {
    const params = new URLSearchParams({ workflow: target.workflow });
    if (target.version !== undefined) params.set("version", target.version);
    return `/api/source?${params.toString()}`;
  }
  return undefined;
}

export function runCodePath(run: string): string {
  return `/runs/${encodeURIComponent(run)}/code`;
}

export function workflowCodePath(id: string): string {
  return `/workflows/${encodeURIComponent(id)}/code`;
}

type FetchState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; text: string }
  | { status: "error"; message: string };

export function SourceCodeView({
  url,
  file,
}: {
  url: string | undefined;
  file?: string | undefined;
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
        if (!response.ok) throw new Error(body.trim() || `HTTP ${response.status}`);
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
  url: string | undefined;
  file?: string | undefined;
  title?: string;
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

export function RunCodePage({ params }: PageProps<"/runs/$runId/code">) {
  const run = params.runId;
  const viewer = useViewer();
  const inspection = useCall(
    workflowInspect,
    { run, section: "origin" },
    { enabled: viewer.can(workflowInspect), refreshOn: catalogueEvents },
  );

  if (!viewer.owner) {
    return (
      <article className="desk-page p-4">
        <p className="text-sm text-muted-foreground">Код сценария доступен только владельцу.</p>
      </article>
    );
  }
  if (inspection.isPending) return <p className="p-4 text-sm text-muted-foreground">Загружаю запуск…</p>;
  if (inspection.isError) {
    return (
      <article className="desk-page p-4">
        <p role="alert" className="text-sm text-destructive">
          Не удалось открыть запуск: {inspection.error.message}
        </p>
      </article>
    );
  }

  const data = inspection.data as unknown as WorkflowInspection;
  const origin = data.origin;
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
          <PageLink className="desk-disclose" to={`/runs/${encodeURIComponent(run)}`}>
            ← К запуску
          </PageLink>
          {origin.workflow && (
            <PageLink className="desk-disclose" to={workflowPath(origin.workflow)}>
              Карточка сценария
            </PageLink>
          )}
        </div>
      </header>
      <SourceCodeView url={url} file={origin.file} />
    </article>
  );
}

export function WorkflowCodePage({ params }: PageProps<"/workflows/$workflowId/code">) {
  const id = params.workflowId;
  const viewer = useViewer();
  const got = useCall(
    catalogue.get,
    { id, section: "versions", allVersions: true, limit: 50, includeSchemas: false },
    { enabled: viewer.can(catalogue.get), refreshOn: catalogueEvents },
  );
  const entity = got.data as unknown as z.infer<typeof catalogue.get.output> | undefined;
  const [selectedVersion, setSelectedVersion] = useState<string>("");

  if (!viewer.owner) {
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
          {!viewer.can(catalogue.get) ? "Нет доступа к сценарию." : (got.error?.message ?? "Загружаю сценарий…")}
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
          <PageLink className="desk-disclose" to={workflowPath(id)}>
            ← К сценарию
          </PageLink>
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
                    {v.version === latest?.version ? " (текущая)" : v.superseded ? " (заменена)" : v.candidate ? " (кандидат)" : ""}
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
