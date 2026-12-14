import { target, useAction, useLive, useNavigation, useNiwa } from "@niwa-labs/ui";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { z } from "zod";

import {
  workflowInspect,
  type StartInput,
  type WorkflowInspection,
  type WorkflowListItem,
  type WorkflowVersionEntry,
} from "../actions.ts";
import { catalogue, WORKFLOW_LIVE_TOPIC } from "./catalogue-actions.ts";
import { NavLink } from "./nav-link.tsx";
import { readFields, SchemaFields, type FormSchema } from "./schema-fields.tsx";
import { useViewerSummary } from "./viewer.ts";

const FILE_ARGS: FormSchema = {
  title: "Аргументы",
  type: ["object", "array", "string", "number", "boolean", "null"],
};

type ListItem = z.infer<typeof WorkflowListItem>;
type VersionItem = z.infer<typeof WorkflowVersionEntry>;

export function LaunchView({
  initialId,
  run,
  project,
}: {
  readonly initialId?: string;
  readonly run?: string;
  readonly project?: string;
}) {
  const client = useNiwa();
  const viewer = useViewerSummary();
  const nav = useNavigation();
  const [id, setId] = useState(initialId ?? "");
  const [error, setError] = useState("");
  const [items, setItems] = useState<ListItem[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [versions, setVersions] = useState<VersionItem[] | undefined>(undefined);
  const [entityError, setEntityError] = useState<string | null>(null);
  const [original, setOriginal] = useState<WorkflowInspection | undefined>(undefined);
  const [originalLoading, setOriginalLoading] = useState(Boolean(run));

  const start = useAction<z.input<typeof StartInput>, { run: string }>(catalogue.start.name);

  const loadList = useCallback(async () => {
    if (!viewer.can(catalogue.list)) return;
    setListError(null);
    try {
      const res = await client.call<{ items: ListItem[] }>(catalogue.list.name, { limit: 100 });
      setItems(res.items);
    } catch (err) {
      setListError(err instanceof Error ? err.message : String(err));
    }
  }, [client, viewer]);

  const loadEntity = useCallback(async () => {
    if (!id || !viewer.can(catalogue.get)) {
      setVersions(undefined);
      return;
    }
    setEntityError(null);
    try {
      const res = await client.call<{ versions: VersionItem[] }>(catalogue.get.name, { id });
      setVersions(res.versions);
    } catch (err) {
      setEntityError(err instanceof Error ? err.message : String(err));
    }
  }, [client, id, viewer]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    void loadEntity();
  }, [loadEntity]);

  useEffect(() => {
    if (!run || !viewer.can(workflowInspect)) {
      setOriginalLoading(false);
      return;
    }
    let active = true;
    setOriginalLoading(true);
    void client
      .call<WorkflowInspection>(workflowInspect.name, { run, section: "origin", includeArgs: true })
      .then((res) => {
        if (active) setOriginal(res);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setOriginalLoading(false);
      });
    return () => {
      active = false;
    };
  }, [client, run, viewer]);

  useLive(WORKFLOW_LIVE_TOPIC, {
    onEvent: () => {
      void loadList();
      void loadEntity();
    },
  });

  const latest = versions?.filter((v) => !v.candidate && !v.superseded).at(-1);
  const fields = latest?.input as FormSchema | undefined;
  const previous = original?.origin;
  const args = previous?.args;
  const showArguments = !!fields || !id || args !== undefined;
  const schema = fields ?? FILE_ARGS;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (start.pending) return;
    const form = new FormData(event.currentTarget);
    const label = String(form.get("label") ?? "").trim();
    const directory = String(form.get("directory") ?? "").trim();
    try {
      const file = String(form.get("file") ?? "").trim();
      if (!id && !file) throw new Error("Укажите файл сценария.");
      const input = showArguments ? readFields(schema, form) : undefined;
      setError("");
      void start
        .call({
          ...(id ? { id } : { file }),
          ...(input === undefined ? {} : { args: input }),
          ...(label ? { label } : {}),
          ...(directory ? { directory } : {}),
        })
        .then((result) => {
          nav.navigate(target.entity("run", result.run));
        })
        .catch(() => {});
    } catch (err) {
      setError(err instanceof Error ? err.message : "Проверьте аргументы запуска.");
    }
  };

  return (
    <article className="desk-page" data-slot="workflow-launch">
      <NavLink to={target.screen("workflow.workflows")}>← Сценарии</NavLink>
      <h1>Запустить сценарий</h1>
      {!viewer.can(catalogue.start) ? (
        <p>Нет доступа к запуску.</p>
      ) : (
        <form className="desk-form" onSubmit={submit} key={previous?.requestedAt ?? ""}>
          <label>
            Сценарий
            <select
              value={id}
              onChange={(event) => {
                setId(event.target.value);
                setError("");
                start.reset();
              }}
            >
              <option value="">Локальный файл TypeScript</option>
              {items?.map((item) => (
                <option key={item.id} value={item.id} disabled={Boolean(item.broken)}>
                  {item.description} · {item.id}
                </option>
              ))}
            </select>
          </label>
          {listError && <p role="alert">{listError}</p>}
          {!id && (
            <label>
              Файл на хосте
              <input name="file" placeholder="/путь/workflow.ts" defaultValue={previous?.file ?? ""} required />
            </label>
          )}
          <label>
            Название запуска
            <input name="label" defaultValue={previous?.label ?? ""} placeholder="По имени сценария" />
          </label>
          <label>
            Проект
            <input
              name="directory"
              defaultValue={project ?? previous?.directory ?? ""}
              placeholder="/путь/к/проекту"
            />
          </label>
          {showArguments && (
            <fieldset key={id + (latest?.version ?? "")}>
              <SchemaFields schema={schema} initial={args} optional={!fields} />
            </fieldset>
          )}
          {entityError && <p role="alert">{entityError}</p>}
          {latest?.broken && <p role="alert">{latest.broken}</p>}
          {!!latest?.on?.length && <p>Этот сценарий запускается по подписке.</p>}
          {(error || start.error) && <p role="alert">{error || start.error?.message}</p>}
          <button
            type="submit"
            className="desk-primary"
            disabled={
              start.pending ||
              (!!run && originalLoading) ||
              (!!id && (!latest || !!latest.broken || !!latest.on?.length))
            }
          >
            ▶ Запустить
          </button>
        </form>
      )}
    </article>
  );
}
