import { target, useAction, useNavigation, useNiwa, type NiwaClient } from "@niwa-labs/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryAction } from "./workspace.tsx";

export type Project = { name: string; id: string };

const HARNESS_MODELS_PAGE_LIMIT = 100;
const HARNESS_MODELS_MAX_PAGES = 10;
const MODEL_CACHE_STALE_MS = 5 * 60_000;

type DiscoveredModel = {
  readonly id: string;
  readonly name?: string;
  readonly provider?: string;
  readonly default?: boolean;
};

type OverviewHarness = {
  readonly name: string;
  readonly kind?: string;
  readonly model?: string;
  readonly sandbox?: unknown;
  readonly block?: string;
  readonly control?: { readonly start?: boolean };
  readonly models?: readonly DiscoveredModel[];
  readonly modelsSource?: "live" | "configured";
  readonly modelsUpdatedAt?: number;
  readonly refreshing?: boolean;
  readonly modelsError?: string;
};

type OverviewProfile = {
  readonly name: string;
  readonly harness: string;
  readonly description: string;
  readonly vendor?: string;
  readonly model?: string;
  readonly effort?: string;
};

type HarnessModelsPageResponse = {
  readonly models?: readonly DiscoveredModel[];
  readonly source?: "live" | "configured";
  readonly updatedAt?: number;
  readonly lastError?: string;
  readonly refreshing?: boolean;
  readonly hasMore?: boolean;
  readonly nextCursor?: string;
};

type HarnessModelsRefreshResponse = {
  readonly total?: number;
  readonly updatedAt?: number;
  readonly lastError?: string;
};

type HarnessModelCatalogEntry = {
  readonly models: readonly DiscoveredModel[];
  readonly source?: "live" | "configured";
  readonly updatedAt?: number;
  readonly lastError?: string;
  readonly refreshing?: boolean;
};

async function fetchAllHarnessModels(
  client: NiwaClient,
  harness: string,
): Promise<HarnessModelCatalogEntry | null> {
  const models: DiscoveredModel[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let source: "live" | "configured" | undefined;
  let updatedAt: number | undefined;
  let lastError: string | undefined;
  let refreshing: boolean | undefined;

  for (let pageIndex = 0; pageIndex < HARNESS_MODELS_MAX_PAGES; pageIndex += 1) {
    const page = await client.call<HarnessModelsPageResponse>("harness.models", {
      harness,
      limit: HARNESS_MODELS_PAGE_LIMIT,
      ...(cursor ? { cursor } : {}),
    });
    if (!Array.isArray(page?.models)) {
      return pageIndex === 0 ? null : { models, source, updatedAt, lastError, refreshing };
    }
    if (pageIndex === 0) {
      source = page.source;
      updatedAt = page.updatedAt;
      lastError = page.lastError;
      refreshing = page.refreshing;
    }
    for (const item of page.models) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        models.push(item);
      }
    }
    if (!page.hasMore || !page.nextCursor || seenCursors.has(page.nextCursor)) {
      break;
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  return { models, source, updatedAt, lastError, refreshing };
}

function formatModelLabel(model: DiscoveredModel): string {
  const base = model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id;
  return model.default ? `${base} · по умолчанию` : base;
}

function groupModelsByProvider(models: readonly DiscoveredModel[]):
  | { readonly grouped: false; readonly models: readonly DiscoveredModel[] }
  | {
      readonly grouped: true;
      readonly groups: readonly { readonly provider: string | null; readonly models: readonly DiscoveredModel[] }[];
    } {
  const providers = new Set<string>();
  for (const m of models) {
    if (m.provider) providers.add(m.provider);
  }
  if (providers.size < 2) {
    return { grouped: false, models };
  }
  const byProvider = new Map<string | null, DiscoveredModel[]>();
  for (const m of models) {
    const key = m.provider ?? null;
    const list = byProvider.get(key);
    if (list) list.push(m);
    else byProvider.set(key, [m]);
  }
  return {
    grouped: true,
    groups: [...byProvider.entries()].map(([provider, list]) => ({ provider, models: list })),
  };
}

function formatBoxAccess(
  box: { defaultBox?: unknown; defaultByHarness?: Record<string, unknown> } | undefined,
  current: OverviewHarness | undefined,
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
  const client = useNiwa();
  const nav = useNavigation();
  const sending = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [pickedRoot, setRoot] = useState(initial);
  const root = pickedRoot ?? projects[0]?.id ?? "";
  const [sessionProfile, setSessionProfile] = useState("");
  const [harnessChoice, pickHarness] = useState("");
  const [task, setTask] = useState("");
  const [model, chooseModel] = useState("");

  const [catalogByHarness, setCatalogByHarness] = useState<Record<string, HarnessModelCatalogEntry>>({});
  const [refreshingByHarness, setRefreshingByHarness] = useState<Record<string, boolean>>({});
  const [refreshErrorByHarness, setRefreshErrorByHarness] = useState<Record<string, string | null>>({});
  const loadedCatalogRef = useRef<Set<string>>(new Set());
  const autoRefreshedRef = useRef<Set<string>>(new Set());
  const refreshingRef = useRef<Set<string>>(new Set());

  const project = useQueryAction<{ local: string }>("git.root.get", { id: root }, !!root);
  const overview = useQueryAction<{
    harnesses: OverviewHarness[];
    profiles?: OverviewProfile[];
    box?: { defaultBox?: unknown; defaultByHarness?: Record<string, unknown> };
  }>("session.overview", { includeModels: true, detail: "full" });

  const harnesses = (overview.data?.harnesses ?? []).filter((p) => p.control?.start !== false);
  const sessionProfiles = overview.data?.profiles ?? [];
  const activeProfile = sessionProfile ? sessionProfiles.find((p) => p.name === sessionProfile) : undefined;
  const current = activeProfile
    ? (harnesses.find((p) => p.name === activeProfile.harness) ?? harnesses[0])
    : (harnesses.find((p) => p.name === harnessChoice) ?? harnesses[0]);
  const harness = activeProfile ? activeProfile.harness : current?.name;
  const selected = activeProfile ? (activeProfile.model ?? current?.model) : model.trim() || current?.model;

  const refreshHarnessModels = useCallback(
    async (targetHarness: string, manual: boolean) => {
      if (!targetHarness || refreshingRef.current.has(targetHarness)) return;
      refreshingRef.current.add(targetHarness);
      setRefreshingByHarness((prev) => ({ ...prev, [targetHarness]: true }));
      if (manual) {
        setRefreshErrorByHarness((prev) => ({ ...prev, [targetHarness]: null }));
      }
      try {
        const refreshRes = await client.call<HarnessModelsRefreshResponse>("harness.models.refresh", {
          harness: targetHarness,
        });
        const refreshed = await fetchAllHarnessModels(client, targetHarness);
        if (!mountedRef.current) return;
        if (refreshed) {
          const mergedError = refreshed.lastError ?? refreshRes?.lastError;
          setCatalogByHarness((prev) => ({
            ...prev,
            [targetHarness]: {
              ...refreshed,
              ...(mergedError ? { lastError: mergedError } : {}),
            },
          }));
          setRefreshErrorByHarness((prev) => ({ ...prev, [targetHarness]: null }));
        } else if (manual && refreshRes?.lastError) {
          setRefreshErrorByHarness((prev) => ({ ...prev, [targetHarness]: refreshRes.lastError ?? null }));
        }
      } catch (err) {
        if (!mountedRef.current) return;
        if (manual) {
          setRefreshErrorByHarness((prev) => ({
            ...prev,
            [targetHarness]: err instanceof Error ? err.message : "Не удалось обновить список моделей.",
          }));
        }
      } finally {
        refreshingRef.current.delete(targetHarness);
        if (mountedRef.current) {
          setRefreshingByHarness((prev) => ({ ...prev, [targetHarness]: false }));
        }
      }
    },
    [client],
  );

  useEffect(() => {
    if (!harness) return;
    const targetHarness = harness;
    let active = true;

    const triggerBackgroundRefreshIfNeeded = (entry: HarnessModelCatalogEntry | null) => {
      const source = entry?.source ?? current?.modelsSource;
      const updatedAt = entry?.updatedAt ?? current?.modelsUpdatedAt;
      const isRefreshing = entry?.refreshing ?? current?.refreshing ?? false;
      const isStale = typeof updatedAt === "number" && Date.now() - updatedAt > MODEL_CACHE_STALE_MS;
      const needsRefresh = source === "configured" || isRefreshing || isStale;
      if (needsRefresh && !autoRefreshedRef.current.has(targetHarness)) {
        autoRefreshedRef.current.add(targetHarness);
        void refreshHarnessModels(targetHarness, false);
      }
    };

    if (loadedCatalogRef.current.has(targetHarness)) {
      triggerBackgroundRefreshIfNeeded(catalogByHarness[targetHarness] ?? null);
      return;
    }

    loadedCatalogRef.current.add(targetHarness);
    void (async () => {
      try {
        const entry = await fetchAllHarnessModels(client, targetHarness);
        if (!mountedRef.current) return;
        if (entry) {
          setCatalogByHarness((prev) =>
            prev[targetHarness]?.source === "live" && entry.source !== "live"
              ? prev
              : { ...prev, [targetHarness]: entry },
          );
        }
        if (active) {
          triggerBackgroundRefreshIfNeeded(entry);
        }
      } catch {
        // Fall back to overview models when `harness.models` is unavailable.
      }
    })();

    return () => {
      active = false;
    };
  }, [client, current?.modelsSource, current?.modelsUpdatedAt, current?.refreshing, harness, refreshHarnessModels]);

  const catalogEntry = harness ? catalogByHarness[harness] : undefined;
  const availableModels: readonly DiscoveredModel[] = catalogEntry?.models ?? current?.models ?? [];
  const modelGroups = useMemo(() => groupModelsByProvider(availableModels), [availableModels]);
  const modelsRefreshing = Boolean(harness && (refreshingByHarness[harness] || catalogEntry?.refreshing));
  const modelsError =
    (harness ? refreshErrorByHarness[harness] : null) ?? catalogEntry?.lastError ?? current?.modelsError ?? null;

  const pool = useQueryAction<{ pool: string; available: boolean; reason?: string }>(
    "session.pool.resolve",
    { harness, ...(selected ? { model: selected } : {}) },
    !!harness,
  );
  const start = useAction<Record<string, unknown>, { session: string }>("session.start");
  const ready =
    projects.some((p) => p.id === root) &&
    !!project.data &&
    Boolean(activeProfile || current) &&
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
          const payload = activeProfile
            ? { prompt: task, profile: activeProfile.name, cwd: project.data?.local }
            : { prompt: task, harness, cwd: project.data?.local, ...(selected ? { model: selected } : {}) };
          const res = await start.call(payload);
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
          onInput={(e) => setTask(e.currentTarget.value)}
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
      {sessionProfiles.length > 0 && (
        <label>
          Профиль (необязательно)
          <select
            aria-label="Профиль"
            value={sessionProfile}
            onChange={(e) => {
              const nextProfile = e.target.value;
              setSessionProfile(nextProfile);
              chooseModel("");
              if (nextProfile) {
                const found = sessionProfiles.find((p) => p.name === nextProfile);
                if (found) pickHarness(found.harness);
              }
            }}
          >
            <option value="">Без профиля (выбрать харнесс и модель)</option>
            {sessionProfiles.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name} — {p.description}
                {p.vendor ? ` (${p.vendor})` : ""}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        Харнесс
        <select
          aria-label="Харнесс"
          value={harness ?? ""}
          disabled={Boolean(activeProfile)}
          onChange={(e) => {
            pickHarness(e.target.value);
            chooseModel("");
          }}
        >
          {harnesses.map((p) => (
            <option key={p.name} value={p.name}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <div className="launch-field">
        <div className="launch-field-head">
          <label htmlFor="launch-model">Модель</label>
          {!activeProfile && harness && (
            <div className="launch-field-actions">
              <button
                type="button"
                data-slot="launch-refresh-models"
                aria-label="Обновить список моделей"
                disabled={modelsRefreshing}
                onClick={() => void refreshHarnessModels(harness, true)}
              >
                {modelsRefreshing ? "Обновляю…" : "Обновить"}
              </button>
            </div>
          )}
        </div>
        {activeProfile ? (
          <input
            id="launch-model"
            aria-label="Модель"
            value={activeProfile.model ?? ""}
            placeholder={activeProfile.model ?? current?.model ?? "Задаётся профилем"}
            disabled
            readOnly
          />
        ) : (
          <select
            id="launch-model"
            aria-label="Модель"
            value={model}
            onChange={(e) => chooseModel(e.target.value)}
          >
            <option value="">По умолчанию ({current?.model ?? "авто"})</option>
            {model.trim() !== "" && !availableModels.some((m) => m.id === model) && (
              <option value={model}>{model}</option>
            )}
            {modelGroups.grouped
              ? modelGroups.groups.map((group) =>
                  group.provider ? (
                    <optgroup key={group.provider} label={group.provider}>
                      {group.models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {formatModelLabel(m)}
                        </option>
                      ))}
                    </optgroup>
                  ) : (
                    group.models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {formatModelLabel(m)}
                      </option>
                    ))
                  ),
                )
              : availableModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {formatModelLabel(m)}
                  </option>
                ))}
          </select>
        )}
        {!activeProfile && (modelsRefreshing || modelsError || availableModels.length > 0) && (
          <p className="launch-field-hint">
            {modelsRefreshing
              ? "Обновляю список моделей…"
              : availableModels.length > 0
                ? `Моделей: ${availableModels.length}`
                : ""}
            {modelsError ? `${modelsRefreshing || availableModels.length > 0 ? " · " : ""}${modelsError}` : ""}
          </p>
        )}
      </div>
      <dl>
        {Object.entries({
          "Рабочее дерево": project.data?.local ?? "Не выбрано",
          ...(activeProfile ? { Профиль: activeProfile.name } : {}),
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
