/**
 * New session launcher screen (`sessions.new`) per Astra §2.6 "Одна сессия":
 * - Pre-start readiness check via `session.pool.resolve`
 * - Worktree / `cwd` + harness / model selector loaded from `session.overview` (or `harness.list`)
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
  type ScreenComponentProps,
} from "@niwa-labs/ui";
import { Alert, Badge, Button, Card, Disclosure, Input, PageHeading, Textarea } from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { formatCountdown, formatServerClock, generateIdempotencyKey } from "./transcript.ts";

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
  readonly models?: readonly { readonly id: string; readonly name?: string; readonly default?: boolean }[];
}

interface SessionOverviewResponse {
  readonly harnesses: readonly OverviewHarness[];
  readonly box?: {
    readonly adapter?: string;
    readonly defaultBox?: unknown;
    readonly profiles?: {
      readonly host?: readonly string[];
      readonly builtIn?: readonly string[];
    };
  };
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
  readonly model?: string;
  readonly cwd?: string;
  readonly prompt?: string;
}

function NewSessionView({ params }: ScreenComponentProps<NewSessionParams>) {
  const client = useNiwa();
  const nav = useNavigation();

  const [harnesses, setHarnesses] = useState<readonly OverviewHarness[]>([]);
  const [overviewLoading, setOverviewLoading] = useState(true);
  const [overviewError, setOverviewError] = useState<string | null>(null);

  const [prompt, setPrompt] = useState(typeof params.prompt === "string" ? params.prompt : "");
  const [cwd, setCwd] = useState(typeof params.cwd === "string" ? params.cwd : "");
  const [harness, setHarness] = useState(typeof params.harness === "string" ? params.harness : "");
  const [model, setModel] = useState(typeof params.model === "string" ? params.model : "");

  // Collapsed advanced options
  const [mode, setMode] = useState("");
  const [contextMode, setContextMode] = useState("");
  const [effort, setEffort] = useState("");
  const [boxPolicy, setBoxPolicy] = useState<"default" | "harness">("default");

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

  // Load harnesses & models via `session.overview` (falling back to `harness.list`).
  useEffect(() => {
    let active = true;
    setOverviewLoading(true);
    setOverviewError(null);
    void (async () => {
      try {
        const res = await client.call<SessionOverviewResponse>("session.overview", { includeModels: true });
        if (!active) return;
        const launchable = res.harnesses.filter((h) => h.control?.start !== false);
        const list = launchable.length > 0 ? launchable : res.harnesses;
        setHarnesses(list);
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
  }, [client, params.harness, params.model]);

  const selectedHarness = useMemo(
    () => harnesses.find((h) => h.name === harness),
    [harnesses, harness],
  );

  // Pre-start readiness check via `session.pool.resolve` whenever `(harness, model)` changes.
  useEffect(() => {
    if (!harness) {
      setReadiness(null);
      return;
    }
    let active = true;
    setReadinessLoading(true);
    setReadinessError(null);
    void client
      .call<PoolResolveResponse>("session.pool.resolve", {
        harness,
        ...(model.trim() ? { model: model.trim() } : {}),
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
  }, [client, harness, model]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!harness || startAction.pending) return;

    const opKey = operationIdRef.current;
    const payload: Record<string, unknown> = {
      harness,
      prompt: prompt.trim(),
      operation: opKey,
      ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
      ...(model.trim() ? { model: model.trim() } : {}),
      ...(mode ? { mode } : {}),
      ...(contextMode ? { context: contextMode } : {}),
      ...(effort.trim() ? { effort: effort.trim() } : {}),
      ...(boxPolicy === "harness" ? { box: "harness" } : {}),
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
                if (startAction.error && !startAction.unknownOutcome) resetIdempotency();
              }}
              onChange={(event) => {
                setPrompt(event.target.value);
                if (startAction.error && !startAction.unknownOutcome) resetIdempotency();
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

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-foreground">Харнесс</span>
              {harnesses.length > 0 ? (
                <select
                  name="harness"
                  aria-label="Харнесс"
                  value={harness}
                  onChange={(event) => {
                    const nextName = event.target.value;
                    setHarness(nextName);
                    const found = harnesses.find((h) => h.name === nextName);
                    setModel(found?.model ?? "");
                  }}
                  className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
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
                  value={harness}
                  onChange={(event) => setHarness(event.target.value)}
                  onValueChange={(value) => setHarness(value)}
                  placeholder={overviewLoading ? "Загружаю харнессы…" : "Идентификатор харнесса"}
                  required
                />
              )}
            </label>

            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-foreground">Модель</span>
              {selectedHarness?.models && selectedHarness.models.length > 0 ? (
                <select
                  name="model"
                  aria-label="Модель"
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                  className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
                >
                  <option value="">По умолчанию ({selectedHarness.model ?? "авто"})</option>
                  {selectedHarness.models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name ?? m.id}
                    </option>
                  ))}
                </select>
              ) : (
                <Input
                  name="model"
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                  onValueChange={(value) => setModel(value)}
                  placeholder={selectedHarness?.model ?? "Модель по умолчанию"}
                />
              )}
            </label>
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
                value={effort}
                onChange={(event) => setEffort(event.target.value)}
                onValueChange={(value) => setEffort(value)}
                placeholder={selectedHarness?.effort ?? "По умолчанию"}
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
              disabled={!harness || startAction.pending || startAction.unknownOutcome}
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
