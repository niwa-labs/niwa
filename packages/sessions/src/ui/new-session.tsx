/**
 * New session launcher screen (`sessions.new`) — "Одна сессия":
 * - Pre-start readiness check via `session.pool.resolve`
 * - Worktree / `cwd` + optional profile + harness / full model catalog (`harness.models` + `harness.models.refresh`)
 * - Collapsed advanced options (`mode`, `context`, `effort`, `box`)
 * - Idempotent `operationId` preventing duplicate session starts on double click or retry
 * - Navigates immediately to the newly created session (`target.entity("session", id)`)
 */

import {
  defineScreen,
  target,
  useAction,
  useNavigation,
  useNiwa,
  type NiwaClient,
  type ScreenComponentProps,
} from "@niwa-labs/ui";
import { Alert, Badge, Button, Card, Disclosure, Input, PageHeading, Textarea } from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { GoalPreset } from "./goal.ts";
import { GOAL_PRESETS, goalPromptForPreset } from "./goal.ts";
import { formatCountdown, formatServerClock, generateIdempotencyKey } from "./transcript.ts";

const HARNESS_MODELS_PAGE_LIMIT = 100;
const HARNESS_MODELS_MAX_PAGES = 10;
const MODEL_CACHE_STALE_MS = 5 * 60_000;

interface DiscoveredModel {
  readonly id: string;
  readonly name?: string;
  readonly provider?: string;
  readonly contextWindow?: number;
  readonly reasoning?: boolean;
  readonly default?: boolean;
}

interface OverviewHarness {
  readonly name: string;
  readonly kind: string;
  readonly primary?: boolean;
  readonly model?: string;
  readonly effort?: string;
  readonly mode?: string;
  readonly control?: {
    readonly start?: boolean;
    readonly effort?: readonly string[];
    readonly modes?: readonly string[];
  };
  readonly models?: readonly DiscoveredModel[];
  readonly modelsSource?: "live" | "configured";
  readonly modelsTotal?: number;
  readonly modelsUpdatedAt?: number;
  readonly refreshing?: boolean;
  readonly modelsError?: string;
}

interface OverviewProfile {
  readonly name: string;
  readonly harness: string;
  readonly description: string;
  readonly vendor?: string;
  readonly model?: string;
  readonly effort?: string;
}

interface SessionOverviewResponse {
  readonly harnesses: readonly OverviewHarness[];
  readonly profiles?: readonly OverviewProfile[];
  readonly box?: {
    readonly adapter?: string;
    readonly defaultBox?: unknown;
    readonly profiles?: {
      readonly host?: readonly string[];
      readonly builtIn?: readonly string[];
    };
  };
}

interface HarnessModelsPageResponse {
  readonly harness?: string;
  readonly models?: readonly DiscoveredModel[];
  readonly source?: "live" | "configured";
  readonly updatedAt?: number;
  readonly lastError?: string;
  readonly refreshing?: boolean;
  readonly hasMore?: boolean;
  readonly nextCursor?: string;
}

interface HarnessModelsRefreshResponse {
  readonly harness?: string;
  readonly total?: number;
  readonly updatedAt?: number;
  readonly lastError?: string;
}

interface HarnessModelCatalogEntry {
  readonly models: readonly DiscoveredModel[];
  readonly source?: "live" | "configured";
  readonly updatedAt?: number;
  readonly lastError?: string;
  readonly refreshing?: boolean;
}

interface PoolResolveResponse {
  readonly pool: string;
  readonly lane?: string;
  readonly available: boolean;
  readonly reason?: string;
  readonly untilMs?: number;
}

interface SessionStartResponse {
  readonly session: string;
  readonly ref: string;
  readonly operation?: string;
}

export interface NewSessionParams extends Record<string, unknown> {
  readonly harness?: string;
  readonly profile?: string;
  readonly model?: string;
  readonly cwd?: string;
  readonly prompt?: string;
}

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

function formatModelOptionLabel(model: DiscoveredModel): string {
  const base = model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id;
  return model.default ? `${base} · по умолчанию` : base;
}

function groupModelsByProvider(models: readonly DiscoveredModel[]):
  | { readonly grouped: false; readonly models: readonly DiscoveredModel[] }
  | { readonly grouped: true; readonly groups: readonly { readonly provider: string | null; readonly models: readonly DiscoveredModel[] }[] } {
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

function NewSessionView({ params }: ScreenComponentProps<NewSessionParams>) {
  const client = useNiwa();
  const nav = useNavigation();

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [harnesses, setHarnesses] = useState<readonly OverviewHarness[]>([]);
  const [profiles, setProfiles] = useState<readonly OverviewProfile[]>([]);
  const [overviewLoading, setOverviewLoading] = useState(true);
  const [overviewError, setOverviewError] = useState<string | null>(null);

  const [prompt, setPrompt] = useState(typeof params.prompt === "string" ? params.prompt : "");
  const [cwd, setCwd] = useState(typeof params.cwd === "string" ? params.cwd : "");
  const [profile, setProfile] = useState(typeof params.profile === "string" ? params.profile : "");
  const [harness, setHarness] = useState(typeof params.harness === "string" ? params.harness : "");
  const [model, setModel] = useState(typeof params.model === "string" ? params.model : "");

  // Per-harness full model catalog loaded via `harness.models` / `harness.models.refresh`
  const [catalogByHarness, setCatalogByHarness] = useState<Record<string, HarnessModelCatalogEntry>>({});
  const [loadingModelsByHarness, setLoadingModelsByHarness] = useState<Record<string, boolean>>({});
  const [refreshingByHarness, setRefreshingByHarness] = useState<Record<string, boolean>>({});
  const [refreshErrorByHarness, setRefreshErrorByHarness] = useState<Record<string, string | null>>({});
  const loadedCatalogRef = useRef<Set<string>>(new Set());
  const autoRefreshedRef = useRef<Set<string>>(new Set());
  const refreshingRef = useRef<Set<string>>(new Set());

  // Collapsed advanced options
  const [mode, setMode] = useState("");
  const [contextMode, setContextMode] = useState("");
  const [effort, setEffort] = useState("");
  const [boxPolicy, setBoxPolicy] = useState<"default" | "harness">("default");
  const [goalPresetId, setGoalPresetId] = useState<"none" | GoalPreset["id"]>("none");
  const [goalObjective, setGoalObjective] = useState("");

  // Pre-start pool readiness state (`session.pool.resolve`)
  const [readiness, setReadiness] = useState<PoolResolveResponse | null>(null);
  const [readinessLoading, setReadinessLoading] = useState(false);
  const [readinessError, setReadinessError] = useState<string | null>(null);

  // Stable idempotency key per logical launch intent (reused on retry / double-click!).
  const operationIdRef = useRef<string>(generateIdempotencyKey("start"));
  const [operationId, setOperationId] = useState(operationIdRef.current);

  const startAction = useAction<Record<string, unknown>, SessionStartResponse>("session.start");

  const resetIdempotency = useCallback(() => {
    const next = generateIdempotencyKey("start");
    operationIdRef.current = next;
    setOperationId(next);
    startAction.reset();
  }, [startAction]);

  const maybeResetAfterError = useCallback(() => {
    if (startAction.error && !startAction.unknownOutcome) resetIdempotency();
  }, [resetIdempotency, startAction.error, startAction.unknownOutcome]);

  // Load harnesses & profiles via `session.overview` (falling back to `harness.list`).
  useEffect(() => {
    let active = true;
    setOverviewLoading(true);
    setOverviewError(null);
    void (async () => {
      try {
        const res = await client.call<SessionOverviewResponse>("session.overview", {
          includeModels: true,
          detail: "full",
        });
        if (!active) return;
        const launchable = res.harnesses.filter((h) => h.control?.start !== false);
        const list = launchable.length > 0 ? launchable : res.harnesses;
        const nextProfiles = Array.isArray(res.profiles) ? res.profiles : [];
        setHarnesses(list);
        setProfiles(nextProfiles);

        const initialProfile =
          typeof params.profile === "string"
            ? nextProfiles.find((p) => p.name === params.profile)
            : undefined;
        if (initialProfile) {
          setProfile(initialProfile.name);
          setHarness(initialProfile.harness);
          const matchedHarness = list.find((h) => h.name === initialProfile.harness);
          setModel(initialProfile.model ?? matchedHarness?.model ?? "");
          setEffort(initialProfile.effort ?? "");
          return;
        }

        const preferred =
          (typeof params.harness === "string" && list.find((h) => h.name === params.harness)) ||
          list.find((h) => h.primary) ||
          list[0];
        if (preferred) {
          setHarness((prev) => prev || preferred.name);
          if (!params.model && preferred.model) {
            setModel((prev) => prev || preferred.model || "");
          }
        }
      } catch (err) {
        try {
          const fallback = await client.call<{ items: readonly OverviewHarness[] }>("harness.list", {});
          if (!active) return;
          setHarnesses(fallback.items);
          const first = fallback.items.find((h) => h.primary) ?? fallback.items[0];
          if (first) setHarness((prev) => prev || first.name);
        } catch {
          if (!active) return;
          setOverviewError(err instanceof Error ? err.message : "Не удалось загрузить список харнессов.");
        }
      } finally {
        if (active) setOverviewLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [client, params.harness, params.model, params.profile]);

  const selectedProfile = useMemo(
    () => (profile ? profiles.find((p) => p.name === profile) : undefined),
    [profiles, profile],
  );

  const effectiveHarness = selectedProfile ? selectedProfile.harness : harness;

  const selectedHarness = useMemo(
    () => harnesses.find((h) => h.name === effectiveHarness),
    [harnesses, effectiveHarness],
  );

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

  // Load the full model list for the selected harness via `harness.models`, and trigger a
  // background `harness.models.refresh` once when the cache is still configured, in-flight, or stale.
  useEffect(() => {
    if (!effectiveHarness) return;
    const targetHarness = effectiveHarness;
    let active = true;

    const triggerBackgroundRefreshIfNeeded = (entry: HarnessModelCatalogEntry | null) => {
      const source = entry?.source ?? selectedHarness?.modelsSource;
      const updatedAt = entry?.updatedAt ?? selectedHarness?.modelsUpdatedAt;
      const isRefreshing = entry?.refreshing ?? selectedHarness?.refreshing ?? false;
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
    setLoadingModelsByHarness((prev) => ({ ...prev, [targetHarness]: true }));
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
        // Fall back silently to overview models if `harness.models` is unavailable.
      } finally {
        if (mountedRef.current) {
          setLoadingModelsByHarness((prev) => ({ ...prev, [targetHarness]: false }));
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [
    client,
    effectiveHarness,
    refreshHarnessModels,
    selectedHarness?.modelsSource,
    selectedHarness?.modelsUpdatedAt,
    selectedHarness?.refreshing,
  ]);

  const catalogEntry = effectiveHarness ? catalogByHarness[effectiveHarness] : undefined;
  const availableModels: readonly DiscoveredModel[] = catalogEntry?.models ?? selectedHarness?.models ?? [];
  const modelGroups = useMemo(() => groupModelsByProvider(availableModels), [availableModels]);
  const modelsLoading = Boolean(effectiveHarness && loadingModelsByHarness[effectiveHarness] && !catalogEntry);
  const modelsRefreshing = Boolean(
    effectiveHarness && (refreshingByHarness[effectiveHarness] || catalogEntry?.refreshing),
  );
  const modelsError =
    (effectiveHarness ? refreshErrorByHarness[effectiveHarness] : null) ??
    catalogEntry?.lastError ??
    selectedHarness?.modelsError ??
    null;
  const modelsSource = catalogEntry?.source ?? selectedHarness?.modelsSource;

  const effectiveModel = selectedProfile
    ? (selectedProfile.model ?? selectedHarness?.model ?? "")
    : model.trim();

  // Pre-start readiness check via `session.pool.resolve` whenever `(harness, model, profile)` changes.
  useEffect(() => {
    if (!effectiveHarness) {
      setReadiness(null);
      return;
    }
    let active = true;
    setReadinessLoading(true);
    setReadinessError(null);
    void client
      .call<PoolResolveResponse>("session.pool.resolve", {
        harness: effectiveHarness,
        ...(effectiveModel ? { model: effectiveModel } : {}),
      })
      .then((res) => {
        if (active) setReadiness(res);
      })
      .catch((err) => {
        if (active) {
          setReadiness(null);
          setReadinessError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (active) setReadinessLoading(false);
      });
    return () => {
      active = false;
    };
  }, [client, effectiveHarness, effectiveModel]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if ((!effectiveHarness && !selectedProfile) || startAction.pending) return;

    const opKey = operationIdRef.current;
    const goalPreset = goalPresetId === "none" ? undefined : GOAL_PRESETS.find((p) => p.id === goalPresetId);
    const goalText = goalObjective.trim();
    const goal =
      goalPreset === undefined || (goalText === "" && prompt.trim() === "")
        ? undefined
        : goalPromptForPreset(goalPreset, goalText);
    const payload: Record<string, unknown> = selectedProfile
      ? {
          profile: selectedProfile.name,
          prompt: prompt.trim(),
          operation: opKey,
          ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
          ...(mode ? { mode } : {}),
          ...(contextMode ? { context: contextMode } : {}),
          ...(boxPolicy === "harness" ? { box: "harness" } : {}),
          ...(goal === undefined ? {} : { goal }),
        }
      : {
          harness: effectiveHarness,
          prompt: prompt.trim(),
          operation: opKey,
          ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
          ...(model.trim() ? { model: model.trim() } : {}),
          ...(mode ? { mode } : {}),
          ...(contextMode ? { context: contextMode } : {}),
          ...(effort.trim() ? { effort: effort.trim() } : {}),
          ...(boxPolicy === "harness" ? { box: "harness" } : {}),
          ...(goal === undefined ? {} : { goal }),
        };

    try {
      const result = await startAction.call(payload, { operationId: opKey });
      nav.navigate(target.entity("session", result.session));
    } catch {
      // Error & unknownOutcome state are handled by `startAction`.
    }
  };

  return (
    <div data-slot="sessions-new-screen" className="flex min-w-0 max-w-2xl flex-col gap-4">
      <PageHeading title="Новая сессия">
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => nav.navigate(target.screen("sessions.list"))}
        >
          ← Сессии
        </Button>
      </PageHeading>

      {overviewError && <Alert>{overviewError}</Alert>}

      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        <Card className="flex flex-col gap-3 p-4">
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">Задача (первый запрос)</span>
            <Textarea
              name="prompt"
              rows={4}
              value={prompt}
              onInput={(event) => {
                setPrompt(event.currentTarget.value);
                maybeResetAfterError();
              }}
              onChange={(event) => {
                setPrompt(event.target.value);
                maybeResetAfterError();
              }}
              placeholder="Опишите задачу для агента (оставьте пустым для запуска в режиме ожидания)"
            />
          </label>

          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">Рабочий каталог / worktree (cwd)</span>
            <Input
              name="cwd"
              value={cwd}
              onChange={(event) => setCwd(event.target.value)}
              onValueChange={(value) => setCwd(value)}
              placeholder="/path/to/worktree (необязательно)"
            />
          </label>

          {profiles.length > 0 && (
            <div className="flex flex-col gap-1 text-xs">
              <label htmlFor="new-session-profile" className="font-medium text-foreground">
                Профиль (необязательно)
              </label>
              <select
                id="new-session-profile"
                name="profile"
                aria-label="Профиль"
                value={profile}
                onChange={(event) => {
                  const nextProfileName = event.target.value;
                  setProfile(nextProfileName);
                  maybeResetAfterError();
                  if (nextProfileName) {
                    const foundProfile = profiles.find((p) => p.name === nextProfileName);
                    if (foundProfile) {
                      setHarness(foundProfile.harness);
                      const matchedHarness = harnesses.find((h) => h.name === foundProfile.harness);
                      setModel(foundProfile.model ?? matchedHarness?.model ?? "");
                      setEffort(foundProfile.effort ?? "");
                    }
                  } else {
                    const matchedHarness = harnesses.find((h) => h.name === harness);
                    setModel(matchedHarness?.model ?? "");
                    setEffort("");
                  }
                }}
                className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
              >
                <option value="">Без профиля (выбрать харнесс и модель)</option>
                {profiles.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name} — {p.description}
                    {p.vendor ? ` (${p.vendor})` : ""}
                  </option>
                ))}
              </select>
              {selectedProfile && (
                <p data-slot="profile-summary" className="text-[11px] text-muted-foreground">
                  Профиль фиксирует харнесс <strong className="text-foreground">{selectedProfile.harness}</strong>
                  {selectedProfile.model ? (
                    <>
                      {" · "}модель <strong className="text-foreground">{selectedProfile.model}</strong>
                    </>
                  ) : null}
                  {selectedProfile.effort ? (
                    <>
                      {" · "}усилие <strong className="text-foreground">{selectedProfile.effort}</strong>
                    </>
                  ) : null}
                  {selectedProfile.vendor ? ` · ${selectedProfile.vendor}` : ""}.
                </p>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-foreground">Харнесс</span>
              {harnesses.length > 0 ? (
                <select
                  name="harness"
                  aria-label="Харнесс"
                  value={effectiveHarness}
                  disabled={Boolean(selectedProfile)}
                  onChange={(event) => {
                    const nextName = event.target.value;
                    setHarness(nextName);
                    maybeResetAfterError();
                    const found = harnesses.find((h) => h.name === nextName);
                    setModel(found?.model ?? "");
                  }}
                  className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-foreground disabled:opacity-60"
                >
                  {harnesses.map((h) => (
                    <option key={h.name} value={h.name}>
                      {h.name} ({h.kind}){h.primary ? " · основной" : ""}
                    </option>
                  ))}
                </select>
              ) : (
                <Input
                  name="harness"
                  value={effectiveHarness}
                  disabled={Boolean(selectedProfile)}
                  onChange={(event) => setHarness(event.target.value)}
                  onValueChange={(value) => setHarness(value)}
                  placeholder={overviewLoading ? "Загружаю харнессы…" : "Идентификатор харнесса"}
                  required
                />
              )}
            </label>

            <div className="flex flex-col gap-1 text-xs">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="new-session-model" className="font-medium text-foreground">
                  Модель
                </label>
                {!selectedProfile && effectiveHarness && (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      data-slot="refresh-models"
                      aria-label="Обновить список моделей"
                      disabled={modelsRefreshing}
                      onClick={() => void refreshHarnessModels(effectiveHarness, true)}
                      className="text-[11px] text-muted-foreground hover:text-foreground disabled:opacity-50"
                    >
                      {modelsRefreshing ? "Обновляю…" : "Обновить"}
                    </button>
                  </div>
                )}
              </div>

              {selectedProfile ? (
                <Input
                  id="new-session-model"
                  name="model"
                  aria-label="Модель"
                  value={selectedProfile.model ?? ""}
                  placeholder={selectedProfile.model ?? selectedHarness?.model ?? "Задаётся профилем"}
                  disabled
                  readOnly
                />
              ) : (
                <select
                  id="new-session-model"
                  name="model"
                  aria-label="Модель"
                  value={model}
                  onChange={(event) => {
                    setModel(event.target.value);
                    maybeResetAfterError();
                  }}
                  className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
                >
                  <option value="">По умолчанию ({selectedHarness?.model ?? "авто"})</option>
                  {model.trim() !== "" && !availableModels.some((m) => m.id === model) && (
                    <option value={model}>{model}</option>
                  )}
                  {modelGroups.grouped
                    ? modelGroups.groups.map((group) =>
                        group.provider ? (
                          <optgroup key={group.provider} label={group.provider}>
                            {group.models.map((m) => (
                              <option key={m.id} value={m.id}>
                                {formatModelOptionLabel(m)}
                              </option>
                            ))}
                          </optgroup>
                        ) : (
                          group.models.map((m) => (
                            <option key={m.id} value={m.id}>
                              {formatModelOptionLabel(m)}
                            </option>
                          ))
                        ),
                      )
                    : availableModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {formatModelOptionLabel(m)}
                        </option>
                      ))}
                </select>
              )}

              {!selectedProfile && (modelsLoading || modelsRefreshing || modelsError || availableModels.length > 0) && (
                <div
                  data-slot="models-status"
                  className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground"
                >
                  {modelsRefreshing ? (
                    <span>Обновляю список моделей…</span>
                  ) : modelsLoading ? (
                    <span>Загружаю модели…</span>
                  ) : availableModels.length > 0 ? (
                    <span>
                      Моделей: {availableModels.length}
                      {modelsSource === "live"
                        ? " · live"
                        : modelsSource === "configured"
                          ? " · из конфигурации"
                          : ""}
                    </span>
                  ) : null}
                  {modelsError && (
                    <span data-slot="models-error" className="text-destructive">
                      {modelsError}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>
        </Card>

        {/* Pre-start pool readiness summary */}
        <Card data-slot="pool-readiness" className="flex flex-col gap-2 p-3.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">Готовность пула до запуска</span>
            {readinessLoading ? (
              <span className="text-muted-foreground">Проверяю пул…</span>
            ) : readiness ? (
              <Badge variant={readiness.available ? "secondary" : "destructive"}>
                {readiness.available ? "Доступен" : "Ограничение"}
              </Badge>
            ) : null}
          </div>
          {readiness ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
              <span>
                Пул: <strong className="text-foreground">{readiness.pool}</strong>
                {readiness.lane ? ` / ${readiness.lane}` : ""}
              </span>
              {readiness.reason && <span className="text-destructive">{readiness.reason}</span>}
              {readiness.untilMs !== undefined && (
                <span>
                  Сброс: {formatCountdown(readiness.untilMs, Date.now()).text} (до{" "}
                  {formatServerClock(readiness.untilMs)})
                </span>
              )}
              {!readiness.available && (
                <button
                  type="button"
                  className="text-primary hover:underline"
                  onClick={() => nav.navigate(target.screen("sessions.pools", { pool: readiness.pool }))}
                >
                  Открыть пул →
                </button>
              )}
            </div>
          ) : readinessError ? (
            <p className="text-muted-foreground">Не удалось проверить пул: {readinessError}</p>
          ) : (
            <p className="text-muted-foreground">Выберите харнесс для проверки доступности пула.</p>
          )}
        </Card>

        {/* Collapsed advanced launch options */}
        <Disclosure label="Дополнительные параметры">
          <div className="grid grid-cols-1 gap-3 pt-2 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-foreground">Режим разрешений (mode)</span>
              <select
                aria-label="Режим разрешений"
                value={mode}
                onChange={(event) => setMode(event.target.value)}
                className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
              >
                <option value="">По умолчанию</option>
                <option value="ask">ask</option>
                <option value="auto">auto</option>
                <option value="full">full</option>
              </select>
            </label>

            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-foreground">Контекст (context)</span>
              <select
                aria-label="Контекст"
                value={contextMode}
                onChange={(event) => setContextMode(event.target.value)}
                className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
              >
                <option value="">isolated (по умолчанию)</option>
                <option value="isolated">isolated</option>
                <option value="project">project</option>
                <option value="owner">owner</option>
              </select>
            </label>

            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-foreground">Усилие рассуждений (effort)</span>
              <Input
                name="effort"
                value={selectedProfile ? (selectedProfile.effort ?? "") : effort}
                disabled={Boolean(selectedProfile)}
                onChange={(event) => setEffort(event.target.value)}
                onValueChange={(value) => setEffort(value)}
                placeholder={
                  selectedProfile
                    ? (selectedProfile.effort ?? "Задаётся профилем")
                    : (selectedHarness?.effort ??
                        selectedHarness?.control?.effort?.join(" / ") ??
                        "По умолчанию")
                }
              />
            </label>

            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-foreground">Песочница (box)</span>
              <select
                aria-label="Песочница"
                value={boxPolicy}
                onChange={(event) => setBoxPolicy(event.target.value as "default" | "harness")}
                className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
              >
                <option value="default">Политика хоста по умолчанию</option>
                <option value="harness">Собственная песочница харнесса</option>
              </select>
            </label>

            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-foreground">Цель сессии (необязательно)</span>
              <select
                aria-label="Цель сессии"
                data-slot="new-session-goal-preset"
                value={goalPresetId}
                onChange={(event) => setGoalPresetId(event.target.value as "none" | GoalPreset["id"])}
                className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
              >
                <option value="none">Без цели</option>
                {GOAL_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label} — {preset.summary}
                  </option>
                ))}
              </select>
            </label>

            {goalPresetId !== "none" && (
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">Цель сессии (текст)</span>
                <Input
                  aria-label="Текст цели сессии"
                  data-slot="new-session-goal-objective"
                  name="goalObjective"
                  value={goalObjective}
                  onChange={(event) => setGoalObjective(event.target.value)}
                  onValueChange={(value) => setGoalObjective(value)}
                  placeholder="Пусто — цель формулируется из текста задачи"
                />
              </label>
            )}
          </div>
        </Disclosure>

        {startAction.unknownOutcome && (
          <Alert data-slot="start-unknown-outcome">
            Исход запуска неизвестен (возможна потеря ответа). Не запускайте повторно без сверки операции{" "}
            <button
              type="button"
              className="font-mono underline"
              onClick={() => nav.navigate(target.screen("sessions.operations", { id: operationId }))}
            >
              {operationId}
            </button>
            .
          </Alert>
        )}

        {startAction.error && !startAction.unknownOutcome && (
          <Alert data-slot="start-error">{startAction.error.message}</Alert>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-[11px] text-muted-foreground" data-slot="start-operation-id">
            operationId: {operationId}
          </span>
          <div className="flex items-center gap-2">
            {startAction.unknownOutcome && (
              <Button type="button" size="sm" variant="outline" onClick={resetIdempotency}>
                Начать заново после сверки
              </Button>
            )}
            <Button
              type="submit"
              size="sm"
              disabled={(!effectiveHarness && !selectedProfile) || startAction.pending || startAction.unknownOutcome}
            >
              {startAction.pending ? "Запускаю…" : "Запустить сессию"}
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}

export const NewSessionScreen = defineScreen<NewSessionParams>({
  id: "sessions.new",
  title: "Новая сессия",
  layouts: ["full", "pane"],
  component: NewSessionView,
});
