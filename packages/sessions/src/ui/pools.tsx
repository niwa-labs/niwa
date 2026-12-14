/**
 * Subscription pools, nested lanes, protections, and host operations screen (`sessions.pools`)
 * built on `@niwa-labs/ui` + `@niwa-labs/ui-kit`.
 */

import {
  defineScreen,
  target,
  useAction,
  useLive,
  useNavigation,
  useNiwa,
  type ScreenComponentProps,
  type ViewerSummary,
} from "@niwa-labs/ui";
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  PageHeading,
  StateRing,
  Tabs,
  TabsList,
  TabsTrigger,
  formatAgo,
} from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  POOL_LIST_DEFAULT,
  POOL_OPERATIONS_DEFAULT,
  type OperationResolveDecision,
  type OperationRow,
  type OperationState,
  type OriginKind,
  type PoolGate,
  type PoolLaneItem,
  type PoolListItem,
  type PoolObservation,
  type PoolOperationsTab,
  type PoolProbeOutcome,
  type PoolProtectionItem,
  type PoolSummary,
} from "../contracts.ts";
import {
  CONFIDENCE_LABELS,
  ORIGIN_LABELS,
  PROBE_OUTCOME_LABELS,
  RESOLVE_DECISIONS,
  STATE_LABELS,
  STATE_RING_MAP,
  formatCountdown,
  formatServerClock,
  gateMeta,
  generateIdempotencyKey,
  isConflictError,
  isInvalidCursorError,
  viewerCan,
} from "./transcript.ts";

const TAB_ITEMS: ReadonlyArray<{ id: PoolOperationsTab; label: string }> = [
  { id: "queue", label: "Очередь" },
  { id: "retrying", label: "Повторы" },
  { id: "active", label: "Активные" },
  { id: "resolve", label: "Требуют решения" },
];

const ALL_STATES: readonly OperationState[] = [
  "prepared",
  "queued",
  "reserved",
  "dispatching",
  "running",
  "retry_due",
  "cancelling",
  "uncertain",
  "succeeded",
  "failed",
  "cancelled",
  "expired",
];

const ALL_ORIGINS: readonly OriginKind[] = [
  "owner",
  "workflow",
  "session",
  "agent",
  "host",
  "handler",
  "client",
];

interface PoolListResponse {
  readonly asOf: number;
  readonly rev: number;
  readonly items: readonly PoolListItem[];
  readonly next?: string;
}

interface PoolOperationsResponse {
  readonly asOf: number;
  readonly rev: number;
  readonly items: readonly OperationRow[];
  readonly next?: string;
}

export interface PoolsScreenParams extends Record<string, unknown> {
  readonly pool?: string;
  readonly tab?: PoolOperationsTab;
}

function nowPerfMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

interface DeadlineWatch {
  readonly key: string;
  readonly untilMs: number;
}

function useServerNow(
  serverAsOf: number | undefined,
  deadlines: readonly DeadlineWatch[],
  onDeadlineElapsed: () => void,
): number {
  const anchorRef = useRef<{ serverAsOf: number; perfMs: number } | undefined>(undefined);
  if (serverAsOf !== undefined && anchorRef.current?.serverAsOf !== serverAsOf) {
    anchorRef.current = { serverAsOf, perfMs: nowPerfMs() };
  }

  const computeNow = (): number => {
    const anchor = anchorRef.current;
    if (anchor === undefined) return Date.now();
    return anchor.serverAsOf + Math.max(0, Math.floor(nowPerfMs() - anchor.perfMs));
  };

  const [estimatedNow, setEstimatedNow] = useState<number>(computeNow);
  const refreshedKeysRef = useRef<Set<string>>(new Set());
  const onElapsedRef = useRef(onDeadlineElapsed);
  useEffect(() => {
    onElapsedRef.current = onDeadlineElapsed;
  });

  useEffect(() => {
    if (serverAsOf !== undefined) {
      setEstimatedNow(computeNow());
    }
  }, [serverAsOf]);

  const hasFuture = deadlines.some((d) => d.untilMs > estimatedNow);

  useEffect(() => {
    if (!hasFuture) return;
    const timer = setInterval(() => {
      setEstimatedNow(computeNow());
    }, 1000);
    return () => clearInterval(timer);
  }, [hasFuture]);

  useEffect(() => {
    let shouldRefresh = false;
    for (const d of deadlines) {
      if (d.untilMs <= estimatedNow && !refreshedKeysRef.current.has(d.key)) {
        refreshedKeysRef.current.add(d.key);
        shouldRefresh = true;
      }
    }
    if (shouldRefresh) {
      onElapsedRef.current();
    }
  }, [deadlines, estimatedNow]);

  return estimatedNow;
}

// ---------------------------------------------------------------------------
// Guarded CAS control dialog (exported for reuse by `operations.tsx`)
// ---------------------------------------------------------------------------

export type ControlDialogState =
  | {
      kind: "probe";
      scope: string;
      label: string;
      generation: number;
      untilMs?: number;
      gate: PoolGate;
      key: string;
    }
  | {
      kind: "release";
      scope: string;
      label: string;
      generation: number;
      untilMs?: number;
      key: string;
    }
  | {
      kind: "resolve";
      row: OperationRow;
      key: string;
    };

export function ControlDialog({
  dialog,
  estimatedNow,
  stale,
  conflictMessage,
  errorMessage,
  pending,
  onCancel,
  onSubmitProbe,
  onSubmitRelease,
  onSubmitResolve,
}: {
  dialog: ControlDialogState;
  estimatedNow: number;
  stale: boolean;
  conflictMessage: string | undefined;
  errorMessage: string | undefined;
  pending: boolean;
  onCancel: () => void;
  onSubmitProbe?: (reason: string) => void;
  onSubmitRelease?: (reason: string, evidenceRef: string) => void;
  onSubmitResolve: (decision: OperationResolveDecision, reason: string, evidenceRef: string) => void;
}) {
  const [reason, setReason] = useState("");
  const [evidenceRef, setEvidenceRef] = useState("");
  const [decision, setDecision] = useState<OperationResolveDecision>("absent");

  const trimmedReason = reason.trim();
  const trimmedEvidence = evidenceRef.trim();
  const canSubmit =
    !stale &&
    !pending &&
    trimmedReason.length > 0 &&
    (dialog.kind === "probe" || trimmedEvidence.length > 0);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="pool-control-dialog-title"
      data-slot="pool-control-dialog"
      data-kind={dialog.kind}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
    >
      <Card className="w-full max-w-lg border border-border bg-popover p-5 text-popover-foreground shadow-xl">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="pool-control-dialog-title" className="text-base font-semibold text-foreground">
              {dialog.kind === "probe"
                ? `Пробная проверка: ${dialog.label}`
                : dialog.kind === "release"
                  ? `Снять удержание: ${dialog.label}`
                  : `Решение по операции: ${dialog.row.operation}`}
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">
              {dialog.kind === "probe" || dialog.kind === "release" ? (
                <>
                  Область: <code className="font-mono">{dialog.scope}</code> · Поколение{" "}
                  <span className="tabular-nums">{dialog.generation}</span>
                </>
              ) : (
                <>
                  Подписка: <code className="font-mono">{dialog.row.pool}</code>
                  {dialog.row.lane ? ` / ${dialog.row.lane}` : ""} · Ревизия{" "}
                  <span className="tabular-nums">{dialog.row.revision}</span> · Попытка{" "}
                  <span className="tabular-nums">#{dialog.row.attempt}</span>
                </>
              )}
            </p>
          </div>
          <Button type="button" size="xs" variant="ghost" onClick={onCancel} aria-label="Закрыть диалог">
            ✕
          </Button>
        </div>

        <div className="mt-3 space-y-2 rounded-md border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
          {dialog.kind === "probe" && (
            <>
              <p>
                Планировщик проверит следующую готовую FIFO-операцию под текущей блокировкой half-open.
                Порог провайдера, локальные задержки, права и отмены не обходятся; фиктивные платные ходы не создаются.
              </p>
              {dialog.untilMs !== undefined && (
                <p className="tabular-nums text-foreground">
                  Оставшийся порог: <strong>{formatCountdown(dialog.untilMs, estimatedNow).text}</strong>{" "}
                  (до {formatServerClock(dialog.untilMs)})
                </p>
              )}
            </>
          )}
          {dialog.kind === "release" && (
            <>
              <p>
                Удержание оператора снимается только после подтверждённого устранения причины.
                Подписка перейдёт в режим half-open; активные временные пороги провайдера сохранятся.
              </p>
              {dialog.untilMs !== undefined && (
                <p className="tabular-nums text-foreground">
                  Текущий временной порог: <strong>{formatCountdown(dialog.untilMs, estimatedNow).text}</strong>
                </p>
              )}
            </>
          )}
          {dialog.kind === "resolve" && (
            <>
              <p>
                Неопределённая доставка ({dialog.row.delivery ?? "unknown"}) удерживает слот до подтверждения
                фактического результата. Автоматическая повторная отправка запрещена.
              </p>
              {(dialog.row.failureKind || dialog.row.safeCode) && (
                <p className="text-foreground">
                  Причина: {dialog.row.failureKind ?? "—"}
                  {dialog.row.safeCode ? ` (${dialog.row.safeCode})` : ""}
                </p>
              )}
            </>
          )}
        </div>

        {conflictMessage && (
          <Alert data-slot="control-conflict" className="mt-3">
            {conflictMessage}
          </Alert>
        )}
        {errorMessage && !conflictMessage && (
          <Alert data-slot="control-error" className="mt-3">
            {errorMessage}
          </Alert>
        )}
        {stale && (
          <Alert className="mt-3">
            Поток событий переподключается — управление временно заблокировано.
          </Alert>
        )}

        <form
          className="mt-4 space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSubmit) return;
            if (dialog.kind === "probe") onSubmitProbe?.(trimmedReason);
            else if (dialog.kind === "release") onSubmitRelease?.(trimmedReason, trimmedEvidence);
            else onSubmitResolve(decision, trimmedReason, trimmedEvidence);
          }}
        >
          {dialog.kind === "resolve" && (
            <fieldset className="space-y-1.5">
              <legend className="text-xs font-medium text-foreground">Решение</legend>
              <div className="space-y-1.5">
                {RESOLVE_DECISIONS.map((opt) => (
                  <label
                    key={opt.value}
                    className="flex cursor-pointer items-start gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs hover:border-ring"
                  >
                    <input
                      type="radio"
                      name="resolve-decision"
                      value={opt.value}
                      checked={decision === opt.value}
                      onChange={() => setDecision(opt.value)}
                      className="mt-0.5"
                    />
                    <span>
                      <strong className="block text-foreground">{opt.label}</strong>
                      <span className="text-muted-foreground">{opt.description}</span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          {(dialog.kind === "release" || dialog.kind === "resolve") && (
            <label className="block space-y-1 text-xs">
              <span className="font-medium text-foreground">Ссылка на подтверждение (evidenceRef)</span>
              <Input
                name="evidenceRef"
                value={evidenceRef}
                onInput={(event) => setEvidenceRef(event.currentTarget.value)}
                onChange={(event) => setEvidenceRef(event.target.value)}
                onValueChange={(value) => setEvidenceRef(value)}
                placeholder={
                  dialog.kind === "release"
                    ? "Например: audit:billing-restored"
                    : "Например: receipt:turn-42 или audit:absent-verified"
                }
                required
              />
            </label>
          )}

          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">Причина (для журнала аудита)</span>
            <Input
              name="reason"
              value={reason}
              onInput={(event) => setReason(event.currentTarget.value)}
              onChange={(event) => setReason(event.target.value)}
              onValueChange={(value) => setReason(value)}
              placeholder="Кратко укажите основание действия"
              required
            />
          </label>

          <div className="flex items-center justify-between gap-2 pt-1 text-[11px] text-muted-foreground">
            <span className="truncate font-mono" title={dialog.key}>
              key: {dialog.key.slice(0, 28)}
            </span>
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" size="sm" onClick={onCancel} disabled={pending}>
                Отмена
              </Button>
              <Button
                type="submit"
                size="sm"
                variant={dialog.kind === "probe" ? "default" : "destructive"}
                disabled={!canSubmit}
              >
                {pending
                  ? "Выполняю…"
                  : dialog.kind === "probe"
                    ? "Проверить слот"
                    : dialog.kind === "release"
                      ? "Снять удержание"
                      : "Применить решение"}
              </Button>
            </div>
          </div>
        </form>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Pool card & nested lanes / protections
// ---------------------------------------------------------------------------

function ObservationDetails({ observation, estimatedNow }: { observation: PoolObservation; estimatedNow: number }) {
  const remainingText =
    observation.remaining !== undefined && observation.remaining !== null
      ? `${observation.remaining}${observation.unit ? ` ${observation.unit}` : ""}`
      : "Остаток неизвестен";

  return (
    <div
      data-slot="pool-observation"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground tabular-nums"
    >
      <span>
        Наблюдение: <strong className="text-foreground">{observation.source ?? observation.kind}</strong>
      </span>
      <Badge variant="outline" className="text-[11px]">
        {CONFIDENCE_LABELS[observation.confidence]}
      </Badge>
      <span>{remainingText}</span>
      {observation.resetAtMs !== undefined && (
        <span>
          Сброс провайдера: <strong className="text-foreground">{formatServerClock(observation.resetAtMs)}</strong> (
          {formatCountdown(observation.resetAtMs, estimatedNow).text})
        </span>
      )}
      {observation.marginMs !== undefined && observation.marginMs > 0 && (
        <span>Запас часов: +{Math.round(observation.marginMs / 1000)} с</span>
      )}
      <span>Зафиксировано: {formatAgo(observation.observedAt, estimatedNow, "ru")}</span>
    </div>
  );
}

function ProtectionRow({
  item,
  estimatedNow,
  canProbe,
  stale,
  onProbe,
}: {
  item: PoolProtectionItem;
  estimatedNow: number;
  canProbe: boolean;
  stale: boolean;
  onProbe: (scope: string, label: string, generation: number, gate: PoolGate, untilMs?: number) => void;
}) {
  const countdown = item.untilMs !== undefined ? formatCountdown(item.untilMs, estimatedNow) : undefined;
  return (
    <li
      data-slot="pool-protection"
      data-kind={item.kind}
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-card/60 px-3 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        <StateRing state={item.gate === "open" ? "done" : item.gate === "half-open" ? "running" : "waiting"} />
        <span className="font-medium text-foreground">
          {item.kind === "overload" ? "Сглаживание перегрузки" : "Защита от сбоев"}
        </span>
        <Badge variant="outline">{item.family}</Badge>
        <span className="text-muted-foreground tabular-nums">Затронуто сессий: {item.affectedSessions}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2 tabular-nums">
        {countdown && (
          <span className={countdown.expired ? "text-state-running" : "text-state-decision"}>
            {countdown.text}
          </span>
        )}
        {canProbe && item.gate !== "open" && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={stale}
            onClick={() => onProbe(item.scope, `${item.family} (${item.kind})`, item.generation, item.gate, item.untilMs)}
          >
            Проверить
          </Button>
        )}
      </div>
    </li>
  );
}

function LaneRow({
  poolId,
  lane,
  estimatedNow,
  canProbe,
  canRelease,
  stale,
  onProbe,
  onRelease,
}: {
  poolId: string;
  lane: PoolLaneItem;
  estimatedNow: number;
  canProbe: boolean;
  canRelease: boolean;
  stale: boolean;
  onProbe: (scope: string, label: string, generation: number, gate: PoolGate, untilMs?: number) => void;
  onRelease: (scope: string, label: string, generation: number, untilMs?: number) => void;
}) {
  const meta = gateMeta(lane.gate, lane.observation);
  const countdown = lane.untilMs !== undefined ? formatCountdown(lane.untilMs, estimatedNow) : undefined;
  return (
    <li
      data-slot="pool-lane"
      data-lane={lane.id}
      data-gate={lane.gate}
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/80 bg-muted/20 px-3 py-2 text-xs"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <StateRing state={meta.ring} label={meta.label} />
        <span className="font-medium text-foreground">{lane.id}</span>
        <Badge variant={meta.badgeVariant} className={meta.toneClass}>
          {meta.label}
        </Badge>
        <span className="tabular-nums text-foreground">
          {lane.cap !== undefined ? `${lane.active}/${lane.cap}` : `${lane.active} · без лимита`}
        </span>
        <span className="tabular-nums text-muted-foreground">
          Очередь: {lane.queued} · Готовы: {lane.eligible}
          {lane.blocked > 0 ? ` · Заблокированы: ${lane.blocked}` : ""}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2 tabular-nums">
        {countdown && (
          <span className={countdown.expired ? "text-state-running" : meta.toneClass}>
            {countdown.text}
          </span>
        )}
        {canProbe && lane.gate !== "open" && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={stale}
            onClick={() => onProbe(lane.scope, `${poolId} / ${lane.id}`, lane.generation, lane.gate, lane.untilMs)}
          >
            Проверить слот
          </Button>
        )}
        {canRelease && lane.gate === "held" && (
          <Button
            type="button"
            size="xs"
            variant="destructive"
            disabled={stale}
            onClick={() => onRelease(lane.scope, `${poolId} / ${lane.id}`, lane.generation, lane.untilMs)}
          >
            Снять удержание
          </Button>
        )}
      </div>
    </li>
  );
}

function PoolCard({
  pool,
  estimatedNow,
  canProbe,
  canRelease,
  stale,
  onProbe,
  onRelease,
}: {
  pool: PoolListItem;
  estimatedNow: number;
  canProbe: boolean;
  canRelease: boolean;
  stale: boolean;
  onProbe: (scope: string, label: string, generation: number, gate: PoolGate, untilMs?: number) => void;
  onRelease: (scope: string, label: string, generation: number, untilMs?: number) => void;
}) {
  const hasDetails =
    pool.lanes.length > 0 ||
    (pool.protections !== undefined && pool.protections.length > 0) ||
    pool.observation !== undefined;
  const defaultExpanded =
    pool.gate !== "open" ||
    pool.lanes.some((l) => l.gate !== "open" || l.active > 0 || l.queued > 0) ||
    (pool.protections !== undefined && pool.protections.length > 0);
  const [expanded, setExpanded] = useState(defaultExpanded);

  const meta = gateMeta(pool.gate, pool.observation);
  const countdown = pool.untilMs !== undefined ? formatCountdown(pool.untilMs, estimatedNow) : undefined;
  const marginSec =
    pool.observation?.marginMs !== undefined && pool.observation.marginMs > 0
      ? Math.round(pool.observation.marginMs / 1000)
      : undefined;

  return (
    <Card
      data-slot="pool-card"
      data-pool={pool.id}
      data-gate={pool.gate}
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 text-card-foreground"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          {hasDetails && (
            <button
              type="button"
              aria-expanded={expanded}
              aria-label={expanded ? `Свернуть подробности ${pool.id}` : `Раскрыть подробности ${pool.id}`}
              onClick={() => setExpanded((prev) => !prev)}
              className="inline-flex size-6 items-center justify-center rounded-sm border border-border bg-muted/50 text-xs text-muted-foreground hover:text-foreground"
            >
              {expanded ? "▾" : "▸"}
            </button>
          )}
          <StateRing state={meta.ring} label={meta.label} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-foreground">{pool.id}</h3>
              <Badge variant={meta.badgeVariant} className={meta.toneClass}>
                {meta.label}
              </Badge>
              <span className="text-[11px] font-mono text-muted-foreground">g{pool.generation}</span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
              <span className="font-medium text-foreground">
                {pool.cap !== undefined
                  ? `Слоты: ${pool.active}/${pool.cap}`
                  : `Активно: ${pool.active} (без лимита)`}
              </span>
              <span>В очереди: {pool.queued}</span>
              <span>Готовы: {pool.eligible}</span>
              {pool.blocked > 0 && <span className="text-state-waiting">Заблокированы: {pool.blocked}</span>}
              {pool.lanes.length > 0 && <span>Линий: {pool.lanes.length}</span>}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
          {countdown && (
            <div
              data-slot="pool-countdown"
              className="rounded-md border border-border bg-muted/40 px-2.5 py-1 text-right"
            >
              <div className={countdown.expired ? "font-medium text-state-running" : `font-medium ${meta.toneClass}`}>
                {countdown.text}
              </div>
              <div className="text-[11px] text-muted-foreground">
                до {formatServerClock(pool.untilMs!)}
                {marginSec !== undefined ? ` (+${marginSec} с)` : ""}
              </div>
            </div>
          )}
          {canProbe && (pool.gate !== "open" || pool.queued > 0) && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={stale}
              onClick={() => onProbe(pool.scope, pool.id, pool.generation, pool.gate, pool.untilMs)}
            >
              Проверить слот
            </Button>
          )}
          {canRelease && pool.gate === "held" && (
            <Button
              type="button"
              size="xs"
              variant="destructive"
              disabled={stale}
              onClick={() => onRelease(pool.scope, pool.id, pool.generation, pool.untilMs)}
            >
              Снять удержание
            </Button>
          )}
        </div>
      </div>

      {expanded && hasDetails && (
        <div className="space-y-3 border-t border-border/70 pt-3">
          {pool.observation && <ObservationDetails observation={pool.observation} estimatedNow={estimatedNow} />}

          {pool.protections && pool.protections.length > 0 && (
            <div data-slot="pool-protections" className="space-y-1.5">
              <h4 className="text-xs font-medium text-muted-foreground">
                Защита от перегрузки (отдельно от сброса подписки)
              </h4>
              <ul className="m-0 list-none space-y-1.5 p-0">
                {pool.protections.map((prot) => (
                  <ProtectionRow
                    key={prot.scope}
                    item={prot}
                    estimatedNow={estimatedNow}
                    canProbe={canProbe}
                    stale={stale}
                    onProbe={onProbe}
                  />
                ))}
              </ul>
            </div>
          )}

          {pool.lanes.length > 0 && (
            <div data-slot="pool-lanes" className="space-y-1.5">
              <h4 className="text-xs font-medium text-muted-foreground">Линии моделей</h4>
              <ul className="m-0 list-none space-y-1.5 p-0">
                {pool.lanes.map((lane) => (
                  <LaneRow
                    key={lane.scope}
                    poolId={pool.id}
                    lane={lane}
                    estimatedNow={estimatedNow}
                    canProbe={canProbe}
                    canRelease={canRelease}
                    stale={stale}
                    onProbe={onProbe}
                    onRelease={onRelease}
                  />
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Operation list row (exported for reuse by `operations.tsx`)
// ---------------------------------------------------------------------------

export function OperationListItem({
  row,
  estimatedNow,
  canResolveAction,
  stale,
  onResolve,
}: {
  row: OperationRow;
  estimatedNow: number;
  canResolveAction: boolean;
  stale: boolean;
  onResolve: (row: OperationRow) => void;
}) {
  const nav = useNavigation();
  const effectiveCountdown =
    row.effectiveDue !== undefined ? formatCountdown(row.effectiveDue, estimatedNow) : undefined;
  const localCountdown =
    row.localDue !== undefined && row.localDue !== row.effectiveDue
      ? formatCountdown(row.localDue, estimatedNow)
      : undefined;

  return (
    <li
      data-slot="operation-row"
      data-state={row.state}
      data-origin={row.originKind}
      data-pool={row.pool}
      className="flex flex-col gap-1.5 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <StateRing state={STATE_RING_MAP[row.state]} label={STATE_LABELS[row.state]} />
          <button
            type="button"
            className="font-mono text-xs font-semibold text-foreground hover:underline"
            onClick={() => nav.navigate(target.screen("sessions.operations", { id: row.operation }))}
          >
            {row.operation}
          </button>
          <Badge variant={row.state === "uncertain" ? "destructive" : "secondary"}>
            {STATE_LABELS[row.state]}
          </Badge>
          <Badge variant="outline">
            {ORIGIN_LABELS[row.originKind]}
            {row.originLabel ? ` · ${row.originLabel}` : ""}
          </Badge>
          <Badge variant="outline">
            {row.pool}
            {row.lane ? ` / ${row.lane}` : ""}
          </Badge>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
          {row.ticket !== undefined ? (
            <span data-slot="operation-ticket" className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
              FIFO #{row.ticket}
            </span>
          ) : row.state === "retry_due" ? (
            <span data-slot="operation-no-ticket" className="text-muted-foreground">
              Без позиции FIFO до готовности
            </span>
          ) : null}
          <span className="text-muted-foreground">
            Попытка #{row.attempt}
            {row.retryOrdinal !== undefined ? ` · повтор ${row.retryOrdinal}` : ""}
          </span>
          <span className="font-mono text-[11px] text-muted-foreground">r{row.revision}</span>
          {row.canResolve && canResolveAction && (
            <Button
              type="button"
              size="xs"
              variant="destructive"
              disabled={stale}
              onClick={() => onResolve(row)}
            >
              Решить
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-5 text-xs text-muted-foreground tabular-nums">
        {row.session && (
          <button
            type="button"
            className="font-mono text-primary hover:underline"
            onClick={() => nav.navigate(target.entity("session", row.session!))}
          >
            {row.session}
          </button>
        )}
        {row.run && (
          <button
            type="button"
            className="font-mono text-primary hover:underline"
            onClick={() => nav.navigate(target.entity("run", row.run!))}
          >
            {row.run}
          </button>
        )}
        {row.blockedBy && (
          <span data-slot="operation-blocked" className="text-state-waiting">
            Ожидание: {row.blockedBy}
          </span>
        )}
        {row.failureKind && (
          <span className="text-state-decision">
            Сбой: {row.failureKind}
            {row.safeCode ? ` (${row.safeCode})` : ""}
          </span>
        )}
        {row.delivery && <span>Доставка: {row.delivery}</span>}
        {effectiveCountdown && (
          <span data-slot="operation-due" className="text-foreground">
            Готовность: {effectiveCountdown.text}
          </span>
        )}
        {localCountdown && <span>Локальная задержка: {localCountdown.text}</span>}
        <time dateTime={new Date(row.since).toISOString()}>
          Создано: {formatAgo(row.since, estimatedNow, "ru")}
        </time>
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------
// Main `sessions.pools` screen
// ---------------------------------------------------------------------------

function PoolsView({ params }: ScreenComponentProps<PoolsScreenParams>) {
  const client = useNiwa();
  const nav = useNavigation();

  const [viewer, setViewer] = useState<ViewerSummary | null>(null);
  const [viewerReady, setViewerReady] = useState(false);

  useEffect(() => {
    let active = true;
    void client
      .viewer()
      .then((v) => {
        if (active) {
          setViewer(v);
          setViewerReady(true);
        }
      })
      .catch(() => {
        if (active) setViewerReady(true);
      });
    return () => {
      active = false;
    };
  }, [client]);

  const canViewOperations = viewerReady && viewerCan(viewer, "session.pool.operations");
  const canProbe = viewerReady && viewerCan(viewer, "session.pool.probe");
  const canRelease = viewerReady && viewerCan(viewer, "session.pool.release");
  const canResolve = viewerReady && viewerCan(viewer, "session.operation.resolve");

  const [summary, setSummary] = useState<PoolSummary | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const [poolCursors, setPoolCursors] = useState<string[]>([]);
  const poolCursor = poolCursors.at(-1);
  const [poolsData, setPoolsData] = useState<PoolListResponse | null>(null);
  const [poolsLoading, setPoolsLoading] = useState(true);
  const [poolsError, setPoolsError] = useState<string | null>(null);

  const [tab, setTab] = useState<PoolOperationsTab>(params.tab ?? "queue");
  const [poolFilter, setPoolFilter] = useState<string>(params.pool ?? "");
  const [laneFilter, setLaneFilter] = useState<string>("");
  const [originFilter, setOriginFilter] = useState<"" | OriginKind>("");
  const [stateFilter, setStateFilter] = useState<"" | OperationState>("");
  const [opCursors, setOpCursors] = useState<string[]>([]);
  const [cursorResetNotice, setCursorResetNotice] = useState<string | undefined>(undefined);
  const opCursor = opCursors.at(-1);
  const [opsData, setOpsData] = useState<PoolOperationsResponse | null>(null);
  const [opsLoading, setOpsLoading] = useState(false);
  const [opsError, setOpsError] = useState<string | null>(null);

  const loadSummary = useCallback(async () => {
    setSummaryError(null);
    try {
      const res = await client.call<PoolSummary>("session.pool.summary", {});
      setSummary(res);
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : String(err));
    }
  }, [client]);

  const loadPools = useCallback(async () => {
    setPoolsError(null);
    try {
      const res = await client.call<PoolListResponse>("session.pool.list", {
        limit: POOL_LIST_DEFAULT,
        ...(poolCursor ? { cursor: poolCursor } : {}),
      });
      setPoolsData(res);
    } catch (err) {
      if (poolCursor && isInvalidCursorError(err)) {
        setPoolCursors([]);
        return;
      }
      setPoolsError(err instanceof Error ? err.message : String(err));
    } finally {
      setPoolsLoading(false);
    }
  }, [client, poolCursor]);

  const loadOperations = useCallback(async () => {
    if (!canViewOperations) return;
    setOpsError(null);
    setOpsLoading(true);
    try {
      const res = await client.call<PoolOperationsResponse>("session.pool.operations", {
        tab,
        limit: POOL_OPERATIONS_DEFAULT,
        ...(poolFilter ? { pool: poolFilter } : {}),
        ...(laneFilter ? { lane: laneFilter } : {}),
        ...(originFilter ? { origin: originFilter } : {}),
        ...(stateFilter ? { state: stateFilter } : {}),
        ...(opCursor ? { cursor: opCursor } : {}),
      });
      setOpsData(res);
    } catch (err) {
      if (opCursor && isInvalidCursorError(err)) {
        setOpCursors([]);
        setCursorResetNotice("Страница устарела из-за обновления состояния — показана первая страница.");
        return;
      }
      setOpsError(err instanceof Error ? err.message : String(err));
    } finally {
      setOpsLoading(false);
    }
  }, [client, canViewOperations, tab, poolFilter, laneFilter, originFilter, stateFilter, opCursor]);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  useEffect(() => {
    void loadPools();
  }, [loadPools]);

  useEffect(() => {
    void loadOperations();
  }, [loadOperations]);

  const refetchAll = useCallback(() => {
    void loadSummary();
    void loadPools();
    if (canViewOperations) void loadOperations();
  }, [loadSummary, loadPools, loadOperations, canViewOperations]);

  const [disconnected, setDisconnected] = useState(false);
  const live = useLive("session.*", {
    onEvent: (notice) => {
      if (notice.revoked) {
        setDisconnected(true);
        return;
      }
      setDisconnected(false);
      refetchAll();
    },
  });
  const stale = disconnected || (live.stale && !live.connected);

  const selectTab = (next: PoolOperationsTab) => {
    setTab(next);
    setOpCursors([]);
    setCursorResetNotice(undefined);
  };
  const selectPool = (next: string) => {
    setPoolFilter(next);
    setLaneFilter("");
    setOpCursors([]);
    setCursorResetNotice(undefined);
  };
  const selectLane = (next: string) => {
    setLaneFilter(next);
    setOpCursors([]);
    setCursorResetNotice(undefined);
  };
  const selectOrigin = (next: "" | OriginKind) => {
    setOriginFilter(next);
    setOpCursors([]);
    setCursorResetNotice(undefined);
  };
  const selectState = (next: "" | OperationState) => {
    setStateFilter(next);
    setOpCursors([]);
    setCursorResetNotice(undefined);
  };
  const clearFilters = () => {
    setPoolFilter("");
    setLaneFilter("");
    setOriginFilter("");
    setStateFilter("");
    setOpCursors([]);
    setCursorResetNotice(undefined);
  };

  const latestAsOf = useMemo(() => {
    const times = [summary?.asOf, poolsData?.asOf, opsData?.asOf].filter(
      (value): value is number => typeof value === "number",
    );
    return times.length > 0 ? Math.max(...times) : undefined;
  }, [summary?.asOf, poolsData?.asOf, opsData?.asOf]);

  const activeDeadlines = useMemo<DeadlineWatch[]>(() => {
    const out: DeadlineWatch[] = [];
    for (const pool of poolsData?.items ?? []) {
      if (pool.untilMs !== undefined) {
        out.push({ key: `pool:${pool.scope}:${pool.generation}:${pool.untilMs}`, untilMs: pool.untilMs });
      }
      for (const lane of pool.lanes) {
        if (lane.untilMs !== undefined) {
          out.push({ key: `lane:${lane.scope}:${lane.generation}:${lane.untilMs}`, untilMs: lane.untilMs });
        }
      }
      for (const prot of pool.protections ?? []) {
        if (prot.untilMs !== undefined) {
          out.push({ key: `prot:${prot.scope}:${prot.generation}:${prot.untilMs}`, untilMs: prot.untilMs });
        }
      }
    }
    for (const op of opsData?.items ?? []) {
      if (op.effectiveDue !== undefined) {
        out.push({ key: `op:${op.operation}:${op.revision}:${op.effectiveDue}`, untilMs: op.effectiveDue });
      }
    }
    return out;
  }, [poolsData?.items, opsData?.items]);

  const estimatedNow = useServerNow(latestAsOf, activeDeadlines, refetchAll);

  const laneOptions = useMemo(() => {
    const pools = poolsData?.items ?? [];
    const relevant = poolFilter ? pools.filter((p) => p.id === poolFilter) : pools;
    return [...new Set(relevant.flatMap((p) => p.lanes.map((l) => l.id)))];
  }, [poolsData?.items, poolFilter]);

  const probeAction = useAction<
    { scope: string; expectedGeneration: number; key: string; reason: string },
    { state: PoolProbeOutcome; eligibleAt?: number; generation: number }
  >("session.pool.probe");
  const releaseAction = useAction<
    { scope: string; expectedGeneration: number; key: string; reason: string; evidenceRef: string },
    { state: PoolGate; generation: number }
  >("session.pool.release");
  const resolveAction = useAction<
    {
      operation: string;
      expectedRev: number;
      key: string;
      reason: string;
      evidenceRef: string;
      decision: OperationResolveDecision;
    },
    { state: OperationState; revision: number }
  >("session.operation.resolve");

  const [dialog, setDialog] = useState<ControlDialogState | undefined>(undefined);
  const [controlFeedback, setControlFeedback] = useState<string | undefined>(undefined);
  const [dialogConflict, setDialogConflict] = useState<string | undefined>(undefined);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);

  const openProbeDialog = (scope: string, label: string, generation: number, gate: PoolGate, untilMs?: number) => {
    probeAction.reset();
    setDialogConflict(undefined);
    setDialogError(undefined);
    setControlFeedback(undefined);
    setDialog({
      kind: "probe",
      scope,
      label,
      generation,
      gate,
      ...(untilMs === undefined ? {} : { untilMs }),
      key: generateIdempotencyKey("probe"),
    });
  };

  const openReleaseDialog = (scope: string, label: string, generation: number, untilMs?: number) => {
    releaseAction.reset();
    setDialogConflict(undefined);
    setDialogError(undefined);
    setControlFeedback(undefined);
    setDialog({
      kind: "release",
      scope,
      label,
      generation,
      ...(untilMs === undefined ? {} : { untilMs }),
      key: generateIdempotencyKey("release"),
    });
  };

  const openResolveDialog = (row: OperationRow) => {
    resolveAction.reset();
    setDialogConflict(undefined);
    setDialogError(undefined);
    setControlFeedback(undefined);
    setDialog({
      kind: "resolve",
      row,
      key: generateIdempotencyKey("resolve"),
    });
  };

  const handleControlFailure = (error: unknown) => {
    if (isConflictError(error)) {
      setDialogConflict(
        "Состояние изменилось (устаревшее поколение или ревизия). Актуальные данные обновляются — проверьте значения и повторите при необходимости.",
      );
      setDialogError(undefined);
      refetchAll();
      return;
    }
    setDialogConflict(undefined);
    setDialogError(error instanceof Error ? error.message : String(error));
  };

  const handleSubmitProbe = async (reason: string) => {
    if (dialog?.kind !== "probe") return;
    setDialogConflict(undefined);
    setDialogError(undefined);
    try {
      const result = await probeAction.call(
        {
          scope: dialog.scope,
          expectedGeneration: dialog.generation,
          key: dialog.key,
          reason,
        },
        { operationId: dialog.key },
      );
      const detail =
        result.state === "too-early" && result.eligibleAt !== undefined
          ? `${PROBE_OUTCOME_LABELS[result.state]} Доступно с ${formatServerClock(result.eligibleAt)}.`
          : PROBE_OUTCOME_LABELS[result.state];
      setControlFeedback(`${dialog.label}: ${detail}`);
      setDialog(undefined);
      refetchAll();
    } catch (error) {
      handleControlFailure(error);
    }
  };

  const handleSubmitRelease = async (reason: string, evidenceRef: string) => {
    if (dialog?.kind !== "release") return;
    setDialogConflict(undefined);
    setDialogError(undefined);
    try {
      const result = await releaseAction.call(
        {
          scope: dialog.scope,
          expectedGeneration: dialog.generation,
          key: dialog.key,
          reason,
          evidenceRef,
        },
        { operationId: dialog.key },
      );
      setControlFeedback(`${dialog.label}: удержание снято, состояние — ${result.state} (g${result.generation}).`);
      setDialog(undefined);
      refetchAll();
    } catch (error) {
      handleControlFailure(error);
    }
  };

  const handleSubmitResolve = async (
    decision: OperationResolveDecision,
    reason: string,
    evidenceRef: string,
  ) => {
    if (dialog?.kind !== "resolve") return;
    setDialogConflict(undefined);
    setDialogError(undefined);
    try {
      const result = await resolveAction.call(
        {
          operation: dialog.row.operation,
          expectedRev: dialog.row.revision,
          key: dialog.key,
          reason,
          evidenceRef,
          decision,
        },
        { operationId: dialog.key },
      );
      setControlFeedback(
        `Операция ${dialog.row.operation}: решение применено, новое состояние — ${STATE_LABELS[result.state]} (r${result.revision}).`,
      );
      setDialog(undefined);
      refetchAll();
    } catch (error) {
      handleControlFailure(error);
    }
  };

  const hasAnyFilter = Boolean(poolFilter || laneFilter || originFilter || stateFilter);
  const controlPending = probeAction.pending || releaseAction.pending || resolveAction.pending;

  return (
    <article
      data-slot="pools-page"
      data-stale={stale ? "true" : undefined}
      className="desk-page flex min-w-0 flex-col gap-5"
    >
      <PageHeading title="Подписки и повторы">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
          {latestAsOf !== undefined && (
            <span data-slot="pools-as-of">
              По состоянию на {formatServerClock(latestAsOf)}
              {summary ? ` · r${summary.rev}` : ""}
            </span>
          )}
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => nav.navigate(target.screen("sessions.operations"))}
          >
            Все операции
          </Button>
          <Button type="button" size="xs" variant="outline" onClick={refetchAll}>
            Обновить
          </Button>
        </div>
      </PageHeading>

      {stale && (
        <Alert data-slot="pools-stale-banner" className="bg-muted text-state-waiting">
          Соединение с потоком событий нестабильно — счётчики могут быть устаревшими, управление временно отключено.
        </Alert>
      )}

      {controlFeedback && (
        <div
          role="status"
          data-slot="control-feedback"
          className="flex items-center justify-between gap-2 rounded-md border border-border bg-accent/40 px-3 py-2 text-xs text-foreground"
        >
          <span>{controlFeedback}</span>
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground"
            onClick={() => setControlFeedback(undefined)}
            aria-label="Скрыть уведомление"
          >
            ✕
          </button>
        </div>
      )}

      <section
        aria-label="Сводка подписок и повторов"
        data-slot="pools-summary"
        className={stale ? "grid grid-cols-2 gap-3 opacity-60 md:grid-cols-4" : "grid grid-cols-2 gap-3 md:grid-cols-4"}
      >
        <Card className="rounded-lg border border-border bg-card p-3.5 tabular-nums">
          <div className="text-xs text-muted-foreground">Активные слоты</div>
          <div data-slot="summary-slots" className="mt-1 text-xl font-semibold text-foreground">
            {summary
              ? summary.capFinite > 0
                ? `${summary.activeFinite}/${summary.capFinite}`
                : summary.activeUnbounded > 0
                  ? `${summary.activeUnbounded}`
                  : "0"
              : "—"}
          </div>
          {summary && summary.capFinite === 0 && (
            <div className="mt-0.5 text-[11px] text-muted-foreground">Конечные лимиты не заданы</div>
          )}
          {summary && summary.activeUnbounded > 0 && (
            <div data-slot="summary-unbounded" className="mt-0.5 text-[11px] text-muted-foreground">
              Без лимита: {summary.activeUnbounded}
            </div>
          )}
        </Card>

        <Card className="rounded-lg border border-border bg-card p-3.5 tabular-nums">
          <div className="text-xs text-muted-foreground">Ожидают сброса</div>
          <div
            data-slot="summary-cooling"
            className={
              summary && summary.coolingAccounts > 0
                ? "mt-1 text-xl font-semibold text-state-waiting"
                : "mt-1 text-xl font-semibold text-foreground"
            }
          >
            {summary ? summary.coolingAccounts : "—"}
          </div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">Подписок на паузе</div>
        </Card>

        <Card className="rounded-lg border border-border bg-card p-3.5 tabular-nums">
          <div className="text-xs text-muted-foreground">Повторы</div>
          <div
            data-slot="summary-retrying"
            className={
              summary && summary.retrying > 0
                ? "mt-1 text-xl font-semibold text-state-running"
                : "mt-1 text-xl font-semibold text-foreground"
            }
          >
            {summary ? summary.retrying : "—"}
          </div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">Операций в повторе</div>
        </Card>

        <Card className="rounded-lg border border-border bg-card p-3.5 tabular-nums">
          <div className="text-xs text-muted-foreground">Требуют решения</div>
          <div
            data-slot="summary-uncertain"
            className={
              summary && summary.uncertain > 0
                ? "mt-1 text-xl font-semibold text-state-failed"
                : "mt-1 text-xl font-semibold text-foreground"
            }
          >
            {summary ? summary.uncertain : "—"}
          </div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">Неопределённая доставка</div>
        </Card>
      </section>

      {summaryError && <Alert>Не удалось загрузить сводку подписок: {summaryError}</Alert>}

      <section aria-label="Подписки и линии" data-slot="pools-list-section" className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Подписки и линии</h2>
          {poolsData && (
            <span className="text-xs text-muted-foreground tabular-nums">
              Всего показано: {poolsData.items.length}
            </span>
          )}
        </div>

        {poolsLoading && !poolsData ? (
          <p role="status" className="text-sm text-muted-foreground">
            Загружаю подписки…
          </p>
        ) : poolsError ? (
          <Alert>Не удалось загрузить список подписок: {poolsError}</Alert>
        ) : !poolsData || poolsData.items.length === 0 ? (
          <EmptyState title="Подписки не настроены">
            <p className="text-sm text-muted-foreground">
              Лимиты и области подписок появятся здесь после настройки квот хоста или активных сессий.
            </p>
          </EmptyState>
        ) : (
          <div className={stale ? "space-y-3 opacity-60" : "space-y-3"}>
            {poolsData.items.map((pool) => (
              <PoolCard
                key={pool.scope}
                pool={pool}
                estimatedNow={estimatedNow}
                canProbe={canProbe}
                canRelease={canRelease}
                stale={stale}
                onProbe={openProbeDialog}
                onRelease={openReleaseDialog}
              />
            ))}
          </div>
        )}

        {(poolCursor || poolsData?.next) && (
          <nav className="flex items-center gap-2" aria-label="Страницы списка подписок">
            {poolCursor && (
              <Button type="button" size="xs" variant="outline" onClick={() => setPoolCursors((c) => c.slice(0, -1))}>
                ← Предыдущие подписки
              </Button>
            )}
            {poolsData?.next && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setPoolCursors((c) => [...c, poolsData.next!])}
              >
                Следующие подписки →
              </Button>
            )}
          </nav>
        )}
      </section>

      <section aria-label="Операции хоста" data-slot="pools-operations-section" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Операции всех потребителей</h2>
          {canViewOperations && opsData && (
            <span className="text-xs text-muted-foreground tabular-nums">
              Показано: {opsData.items.length}
            </span>
          )}
        </div>

        {viewerReady && !canViewOperations ? (
          <Card
            data-slot="operations-restricted"
            className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground"
          >
            У вашей роли доступ только к сводным показателям подписок. Детальный список операций и идентификаторы скрыты.
          </Card>
        ) : (
          <>
            <Tabs value={tab} onValueChange={(next) => selectTab(next as PoolOperationsTab)}>
              <TabsList>
                {TAB_ITEMS.map((item) => (
                  <TabsTrigger key={item.id} value={item.id} data-tab={item.id}>
                    <span>{item.label}</span>
                    {item.id === "resolve" && summary && summary.uncertain > 0 && (
                      <Badge variant="destructive" className="ml-1 px-1.5 text-[11px] tabular-nums">
                        {summary.uncertain}
                      </Badge>
                    )}
                    {item.id === "retrying" && summary && summary.retrying > 0 && (
                      <Badge variant="secondary" className="ml-1 px-1.5 text-[11px] tabular-nums">
                        {summary.retrying}
                      </Badge>
                    )}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>

            <div data-slot="pool-filters" className="flex flex-wrap items-center gap-2 text-xs">
              <select
                aria-label="Фильтр по подписке"
                value={poolFilter}
                onChange={(event) => selectPool(event.target.value)}
                className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
              >
                <option value="">Все подписки</option>
                {(poolsData?.items ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.id}
                  </option>
                ))}
              </select>

              <select
                aria-label="Фильтр по линии"
                value={laneFilter}
                onChange={(event) => selectLane(event.target.value)}
                className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
              >
                <option value="">Все линии</option>
                {laneOptions.map((lane) => (
                  <option key={lane} value={lane}>
                    {lane}
                  </option>
                ))}
              </select>

              <select
                aria-label="Фильтр по источнику"
                value={originFilter}
                onChange={(event) => selectOrigin(event.target.value as "" | OriginKind)}
                className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
              >
                <option value="">Все источники</option>
                {ALL_ORIGINS.map((origin) => (
                  <option key={origin} value={origin}>
                    {ORIGIN_LABELS[origin]}
                  </option>
                ))}
              </select>

              <select
                aria-label="Фильтр по состоянию"
                value={stateFilter}
                onChange={(event) => selectState(event.target.value as "" | OperationState)}
                className="rounded-md border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
              >
                <option value="">Все состояния</option>
                {ALL_STATES.map((state) => (
                  <option key={state} value={state}>
                    {STATE_LABELS[state]}
                  </option>
                ))}
              </select>

              {hasAnyFilter && (
                <Button type="button" size="xs" variant="ghost" onClick={clearFilters}>
                  Сбросить фильтры
                </Button>
              )}
            </div>

            {cursorResetNotice && (
              <p role="status" className="text-xs text-muted-foreground">
                {cursorResetNotice}
              </p>
            )}

            {opsLoading && !opsData ? (
              <p role="status" className="text-sm text-muted-foreground">
                Загружаю операции…
              </p>
            ) : opsError ? (
              <Alert>Не удалось загрузить операции: {opsError}</Alert>
            ) : !opsData || opsData.items.length === 0 ? (
              <EmptyState title="Операций нет">
                <p className="text-sm text-muted-foreground">
                  Для выбранной вкладки и фильтров сейчас нет активных операций.
                </p>
              </EmptyState>
            ) : (
              <ul
                data-slot="operations-list"
                className={
                  stale
                    ? "m-0 list-none divide-y rounded-lg border border-border bg-card px-4 opacity-60"
                    : "m-0 list-none divide-y rounded-lg border border-border bg-card px-4"
                }
              >
                {opsData.items.map((row) => (
                  <OperationListItem
                    key={row.operation}
                    row={row}
                    estimatedNow={estimatedNow}
                    canResolveAction={canResolve}
                    stale={stale}
                    onResolve={openResolveDialog}
                  />
                ))}
              </ul>
            )}

            {(opCursor || opsData?.next) && (
              <nav className="flex items-center gap-2" aria-label="Страницы списка операций">
                {opCursor && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => setOpCursors((c) => c.slice(0, -1))}
                  >
                    ← Предыдущие операции
                  </Button>
                )}
                {opsData?.next && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => setOpCursors((c) => [...c, opsData.next!])}
                  >
                    Следующие операции →
                  </Button>
                )}
              </nav>
            )}
          </>
        )}
      </section>

      {dialog && (
        <ControlDialog
          dialog={dialog}
          estimatedNow={estimatedNow}
          stale={stale}
          conflictMessage={dialogConflict}
          errorMessage={dialogError}
          pending={controlPending}
          onCancel={() => {
            setDialog(undefined);
            setDialogConflict(undefined);
            setDialogError(undefined);
          }}
          onSubmitProbe={(reason) => void handleSubmitProbe(reason)}
          onSubmitRelease={(reason, evidenceRef) => void handleSubmitRelease(reason, evidenceRef)}
          onSubmitResolve={(decision, reason, evidenceRef) =>
            void handleSubmitResolve(decision, reason, evidenceRef)
          }
        />
      )}
    </article>
  );
}

export const PoolsScreen = defineScreen<PoolsScreenParams>({
  id: "sessions.pools",
  title: "Подписки и повторы",
  layouts: ["full", "pane"],
  component: PoolsView,
});
