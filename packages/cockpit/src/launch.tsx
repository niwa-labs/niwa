import { target, useAction, useNavigation } from "@niwa-labs/ui";
import { useRef, useState } from "react";
import { useQueryAction } from "./workspace.tsx";
export type Project = { name: string; id: string };
type Profile = {
  name: string;
  model?: string;
  sandbox?: unknown;
  block?: string;
  control?: { start?: boolean };
};
function formatBoxAccess(
  box: { defaultBox?: unknown; defaultByHarness?: Record<string, unknown> } | undefined,
  current: Profile | undefined,
): string {
  const byHarness = current ? box?.defaultByHarness?.[current.name] : undefined;
  const rawBox = byHarness ?? box?.defaultBox;
  let hostBox = "По умолчанию";
  if (typeof rawBox === "string" && rawBox.trim()) {
    hostBox = rawBox;
  } else if (rawBox && typeof rawBox === "object") {
    const allow = (rawBox as { allow?: unknown }).allow;
    if (Array.isArray(allow) && allow.length > 0) hostBox = allow.map(String).join(", ");
  }
  const sb = current?.sandbox;
  let inner = "";
  if (typeof sb === "string" && sb.trim()) {
    inner = sb;
  } else if (sb && typeof sb === "object") {
    const rec = sb as { inner?: unknown; scope?: unknown };
    const parts = [rec.inner, rec.scope].filter((v): v is string => typeof v === "string" && v.length > 0);
    if (parts.length > 0) inner = parts.join(" · ");
  }
  return inner ? `${hostBox} (${inner})` : hostBox;
}
export function Launch({
  projects,
  initial,
  close,
}: {
  projects: readonly Project[];
  initial?: string;
  close: () => void;
}) {
  const nav = useNavigation();
  const sending = useRef(false);
  const [pickedRoot, setRoot] = useState(initial);
  const root = pickedRoot ?? projects[0]?.id ?? "";
  const [profile, pick] = useState(""),
    [task, set] = useState(""),
    [model, choose] = useState("");
  const project = useQueryAction<{ local: string }>("git.root.get", { id: root }, !!root);
  const overview = useQueryAction<{
    harnesses: Profile[];
    box?: { defaultBox?: unknown; defaultByHarness?: Record<string, unknown> };
  }>("session.overview", {});
  const profiles = (overview.data?.harnesses ?? []).filter((p) => p.control?.start !== false);
  const current = profiles.find((p) => p.name === profile) ?? profiles[0];
  const harness = current?.name;
  const selected = model.trim() || current?.model;
  const pool = useQueryAction<{ pool: string; available: boolean; reason?: string }>(
    "session.pool.resolve",
    { harness, model: selected },
    !!harness,
  );
  const start = useAction<Record<string, unknown>, { session: string }>("session.start");
  const ready =
    projects.some((p) => p.id === root) &&
    !!project.data &&
    !!current &&
    pool.data?.available &&
    !pool.stale &&
    !project.stale &&
    !overview.stale;
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (sending.current || !ready || !task.trim() || start.pending || start.unknownOutcome) return;
        sending.current = true;
        try {
          const res = await start.call({ prompt: task, harness, cwd: project.data?.local, model: selected });
          close();
          nav.navigate(target.entity("session", res.session));
        } catch {
          sending.current = false;
        }
      }}
    >
      <h2>Новая сессия</h2>
      {!projects.length && <p role="status">Для запуска выберите зарегистрированный проект Git.</p>}
      <label>
        Задача
        <textarea
          autoFocus
          required
          rows={4}
          value={task}
          onInput={(e) => set(e.currentTarget.value)}
          placeholder="Что нужно сделать?"
        />
      </label>
      <label>
        Проект
        <select value={root} onChange={(e) => setRoot(e.target.value)}>
          {projects.map((p) => (
            <option value={p.id} key={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Профиль харнесса
        <select
          value={harness ?? ""}
          onChange={(e) => {
            pick(e.target.value);
            choose("");
          }}
        >
          {profiles.map((p) => (
            <option key={p.name}>{p.name}</option>
          ))}
        </select>
      </label>
      <dl>
        {Object.entries({
          "Рабочее дерево": project.data?.local ?? "Не выбрано",
          Модель: selected ?? "По умолчанию",
          Доступ: overview.loading && !overview.data ? "Загрузка…" : formatBoxAccess(overview.data?.box, current),
          Пул: pool.data
            ? pool.data.pool + " · " + (pool.data.available ? "готов" : (pool.data.reason ?? "недоступен"))
            : pool.loading || overview.loading
              ? "Проверка…"
              : "Нет данных",
        }).map(([key, v]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <details>
        <summary>Дополнительно</summary>
        <label>
          Модель
          <input value={model} placeholder={current?.model} onChange={(e) => choose(e.target.value)} />
        </label>
      </details>
      {[overview, project, pool, start].map(
        (r, i) =>
          r.error && (
            <p key={i} role="alert">
              {r.error.message}
            </p>
          ),
      )}
      {start.unknownOutcome && <p role="alert">Исход неизвестен · сверьте операцию {start.operationId}</p>}
      <button
        type="submit"
        className="primary"
        disabled={!ready || !task.trim() || start.pending || start.unknownOutcome}
      >
        {start.pending ? "Запускаем…" : "Запустить сессию"}
      </button>
    </form>
  );
}
