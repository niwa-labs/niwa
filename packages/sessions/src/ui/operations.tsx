/**
 * Operations inspector & queue screen (`sessions.operations`, owns `"operation"`).
 * Supports single-operation detail (`params.id`) in `full`, `pane`, and `card` layouts,
 * plus full operations list with guarded CAS resolution & cancellation.
 */

import {
  DiscussDraft,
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
  CopyValue,
  EmptyState,
  PageHeading,
  StateRing,
  Tabs,
  TabsList,
  TabsTrigger,
} from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useState } from "react";

import {
  POOL_OPERATIONS_DEFAULT,
  type OperationResolveDecision,
  type OperationRow,
  type OperationState,
  type PoolOperationsTab,
} from "../contracts.ts";
import { ControlDialog, OperationListItem, type ControlDialogState } from "./pools.tsx";
import {
  STATE_LABELS,
  STATE_RING_MAP,
  formatCountdown,
  formatServerClock,
  generateIdempotencyKey,
  isConflictError,
  viewerCan,
} from "./transcript.ts";

interface OperationGetResponse {
  readonly operation: string;
  readonly revision: number;
  readonly state: OperationState;
  readonly attempt: number;
  readonly due?: number;
  readonly reason?: string;
  readonly handle?: {
    readonly session: string;
    readonly operation: string;
    readonly turn?: number;
  };
}

interface PoolOperationsResponse {
  readonly asOf: number;
  readonly rev: number;
  readonly items: readonly OperationRow[];
  readonly next?: string;
}

export interface OperationsScreenParams extends Record<string, unknown> {
  readonly id?: string;
  readonly tab?: PoolOperationsTab;
  readonly pool?: string;
}

const OP_TABS: ReadonlyArray<{ id: PoolOperationsTab; label: string }> = [
  { id: "resolve", label: "Требуют решения" },
  { id: "queue", label: "Очередь" },
  { id: "retrying", label: "Повторы" },
  { id: "active", label: "Активные" },
];

function OperationDetailView({
  id,
  layout,
  viewer,
}: {
  id: string;
  layout: "full" | "pane" | "card";
  viewer: ViewerSummary | null;
}) {
  const client = useNiwa();
  const nav = useNavigation();

  const [detail, setDetail] = useState<OperationGetResponse | null>(null);
  const [poolRow, setPoolRow] = useState<OperationRow | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [discussOpen, setDiscussOpen] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [dialog, setDialog] = useState<ControlDialogState | undefined>(undefined);
  const [dialogConflict, setDialogConflict] = useState<string | undefined>(undefined);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);

  const canResolve = viewerCan(viewer, "session.operation.resolve");
  const canCancel = viewerCan(viewer, "session.operation.cancel");

  const cancelAction = useAction<
    { operation: string; reason: string; session?: string },
    { state: OperationState }
  >("session.operation.cancel");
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

  const load = useCallback(async () => {
    setError(null);
    try {
      const op = await client.call<OperationGetResponse>("session.operation.get", { operation: id });
      setDetail(op);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось загрузить операцию.");
    }
    if (viewerCan(viewer, "session.pool.operations")) {
      try {
        const res = await client.call<PoolOperationsResponse>("session.pool.operations", {
          limit: 100,
        });
        setPoolRow(res.items.find((r) => r.operation === id) ?? null);
      } catch {
        // Pool row enrichment is optional.
      }
    }
    setLoading(false);
  }, [client, id, viewer]);

  useEffect(() => {
    setLoading(true);
    void load();
  }, [load]);

  useLive("session.*", {
    onEvent: () => void load(),
  });

  if (loading && detail === null) {
    return (
      <p role="status" className="p-4 text-sm text-muted-foreground">
        Загружаю операцию…
      </p>
    );
  }

  if (error !== null && detail === null) {
    return (
      <div className="flex flex-col gap-2 p-4">
        <Alert>{error}</Alert>
        <Button type="button" size="sm" variant="outline" onClick={() => nav.navigate(target.screen("sessions.operations"))}>
          Все операции
        </Button>
      </div>
    );
  }

  const state: OperationState = detail?.state ?? poolRow?.state ?? "queued";
  const revision = detail?.revision ?? poolRow?.revision ?? 1;
  const attempt = detail?.attempt ?? poolRow?.attempt ?? 0;
  const sessionId = detail?.handle?.session ?? poolRow?.session;
  const due = detail?.due ?? poolRow?.effectiveDue;
  const canResolveNow = state === "uncertain" && canResolve;
  const isTerminal = state === "succeeded" || state === "failed" || state === "cancelled" || state === "expired";

  const openResolve = () => {
    resolveAction.reset();
    setDialogConflict(undefined);
    setDialogError(undefined);
    const row: OperationRow = poolRow ?? {
      operation: id,
      revision,
      originKind: "host",
      pool: "default",
      state,
      attempt,
      since: Date.now(),
      canResolve: true,
    };
    setDialog({
      kind: "resolve",
      row,
      key: generateIdempotencyKey("resolve"),
    });
  };

  const handleResolve = async (decision: OperationResolveDecision, reason: string, evidenceRef: string) => {
    if (dialog?.kind !== "resolve") return;
    setDialogConflict(undefined);
    setDialogError(undefined);
    try {
      const res = await resolveAction.call(
        {
          operation: id,
          expectedRev: dialog.row.revision,
          key: dialog.key,
          reason,
          evidenceRef,
          decision,
        },
        { operationId: dialog.key },
      );
      setFeedback(`Решение применено: ${STATE_LABELS[res.state]} (r${res.revision}).`);
      setDialog(undefined);
      void load();
    } catch (err) {
      if (isConflictError(err)) {
        setDialogConflict("Ревизия операции устарела. Данные обновлены — проверьте и повторите.");
        void load();
      } else {
        setDialogError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleCancel = async () => {
    setFeedback(null);
    try {
      const res = await cancelAction.call({
        operation: id,
        reason: "Cancelled by operator",
        ...(sessionId ? { session: sessionId } : {}),
      });
      setFeedback(`Операция переведена в состояние «${STATE_LABELS[res.state]}».`);
      void load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  if (layout === "card") {
    return (
      <Card data-slot="operation-card" className="flex flex-col gap-2 p-3 text-xs">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <StateRing state={STATE_RING_MAP[state]} label={STATE_LABELS[state]} />
            <code className="font-semibold">{id}</code>
            <Badge variant={state === "uncertain" ? "destructive" : "secondary"}>{STATE_LABELS[state]}</Badge>
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => nav.navigate(target.entity("operation", id))}
          >
            Открыть
          </Button>
        </div>
        {detail?.reason && <p className="text-muted-foreground">{detail.reason}</p>}
      </Card>
    );
  }

  return (
    <article data-slot="operation-detail" className="flex min-w-0 flex-col gap-4">
      <PageHeading title={`Операция ${id}`}>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => nav.navigate(target.screen("sessions.operations"))}
          >
            ← Операции
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => nav.navigate(target.screen("sessions.pools"))}
          >
            Пулы
          </Button>
          <Button type="button" size="xs" variant="ghost" onClick={() => setDiscussOpen((v) => !v)}>
            Обсудить
          </Button>
        </div>
      </PageHeading>

      {feedback && (
        <p role="status" className="rounded-md border bg-accent/40 px-3 py-2 text-xs">
          {feedback}
        </p>
      )}
      {error && <Alert>{error}</Alert>}

      {discussOpen && (
        <DiscussDraft
          open={discussOpen}
          draft={{
            target: target.entity("operation", id),
            refs: [{ kind: "operation", id }],
            text: `Сверь операцию ${id} (состояние: ${STATE_LABELS[state]}, попытка #${attempt})`,
          }}
          onSend={async (draft) => {
            await client.ui.discuss(draft);
            setDiscussOpen(false);
          }}
          onClose={() => setDiscussOpen(false)}
        />
      )}

      <Card className="flex flex-col gap-3 p-4 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <StateRing state={STATE_RING_MAP[state]} label={STATE_LABELS[state]} />
          <Badge variant={state === "uncertain" ? "destructive" : "secondary"}>{STATE_LABELS[state]}</Badge>
          <CopyValue value={id} name="Скопировать идентификатор операции" />
          <span className="font-mono text-muted-foreground">r{revision}</span>
          <span className="text-muted-foreground">Попытка #{attempt}</span>
        </div>

        <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {poolRow && (
            <div>
              <dt className="text-muted-foreground">Пул</dt>
              <dd className="font-medium text-foreground">
                {poolRow.pool}
                {poolRow.lane ? ` / ${poolRow.lane}` : ""}
              </dd>
            </div>
          )}
          {sessionId && (
            <div>
              <dt className="text-muted-foreground">Сессия</dt>
              <dd>
                <button
                  type="button"
                  className="font-mono text-primary hover:underline"
                  onClick={() => nav.navigate(target.entity("session", sessionId))}
                >
                  {sessionId}
                </button>
              </dd>
            </div>
          )}
          {poolRow?.run && (
            <div>
              <dt className="text-muted-foreground">Запуск</dt>
              <dd>
                <button
                  type="button"
                  className="font-mono text-primary hover:underline"
                  onClick={() => nav.navigate(target.entity("run", poolRow.run!))}
                >
                  {poolRow.run}
                </button>
              </dd>
            </div>
          )}
          {due !== undefined && (
            <div>
              <dt className="text-muted-foreground">Ожидаемое время</dt>
              <dd className="tabular-nums">
                {formatServerClock(due)} ({formatCountdown(due, Date.now()).text})
              </dd>
            </div>
          )}
          {poolRow?.blockedBy && (
            <div>
              <dt className="text-muted-foreground">Ожидание области</dt>
              <dd className="font-mono">{poolRow.blockedBy}</dd>
            </div>
          )}
          {poolRow?.delivery && (
            <div>
              <dt className="text-muted-foreground">Доставка</dt>
              <dd>{poolRow.delivery}</dd>
            </div>
          )}
        </dl>

        {detail?.reason && <p className="text-muted-foreground">Причина: {detail.reason}</p>}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          {canResolveNow && (
            <Button type="button" size="sm" variant="destructive" onClick={openResolve}>
              Сверить и решить
            </Button>
          )}
          {canCancel && !isTerminal && state !== "uncertain" && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={cancelAction.pending}
              onClick={() => void handleCancel()}
            >
              {cancelAction.pending ? "Отменяю…" : "Отменить операцию"}
            </Button>
          )}
        </div>
      </Card>

      {dialog && (
        <ControlDialog
          dialog={dialog}
          estimatedNow={Date.now()}
          stale={false}
          conflictMessage={dialogConflict}
          errorMessage={dialogError}
          pending={resolveAction.pending}
          onCancel={() => setDialog(undefined)}
          onSubmitResolve={(decision, reason, evidenceRef) =>
            void handleResolve(decision, reason, evidenceRef)
          }
        />
      )}
    </article>
  );
}

function OperationsScreenView({ params, layout }: ScreenComponentProps<OperationsScreenParams>) {
  const client = useNiwa();
  const nav = useNavigation();

  const [viewer, setViewer] = useState<ViewerSummary | null>(null);
  useEffect(() => {
    let active = true;
    void client
      .viewer()
      .then((v) => {
        if (active) setViewer(v);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [client]);

  if (typeof params.id === "string" && params.id.trim().length > 0) {
    return <OperationDetailView id={params.id} layout={layout} viewer={viewer} />;
  }

  return <OperationsQueueView params={params} viewer={viewer} onOpenPools={() => nav.navigate(target.screen("sessions.pools"))} />;
}

function OperationsQueueView({
  params,
  viewer,
  onOpenPools,
}: {
  params: OperationsScreenParams;
  viewer: ViewerSummary | null;
  onOpenPools: () => void;
}) {
  const client = useNiwa();
  const [tab, setTab] = useState<PoolOperationsTab>(params.tab ?? "resolve");
  const [data, setData] = useState<PoolOperationsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<ControlDialogState | undefined>(undefined);
  const [dialogConflict, setDialogConflict] = useState<string | undefined>(undefined);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);
  const [feedback, setFeedback] = useState<string | undefined>(undefined);

  const canResolve = viewerCan(viewer, "session.operation.resolve");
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

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await client.call<PoolOperationsResponse>("session.pool.operations", {
        tab,
        limit: POOL_OPERATIONS_DEFAULT,
        ...(params.pool ? { pool: params.pool } : {}),
      });
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, tab, params.pool]);

  useEffect(() => {
    setLoading(true);
    void load();
  }, [load]);

  useLive("session.*", {
    onEvent: () => void load(),
  });

  const handleResolve = async (decision: OperationResolveDecision, reason: string, evidenceRef: string) => {
    if (dialog?.kind !== "resolve") return;
    setDialogConflict(undefined);
    setDialogError(undefined);
    try {
      const res = await resolveAction.call(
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
      setFeedback(`Операция ${dialog.row.operation}: ${STATE_LABELS[res.state]} (r${res.revision}).`);
      setDialog(undefined);
      void load();
    } catch (err) {
      if (isConflictError(err)) {
        setDialogConflict("Состояние изменилось. Обновляем список операций.");
        void load();
      } else {
        setDialogError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  return (
    <div data-slot="operations-screen" className="flex min-w-0 flex-col gap-4">
      <PageHeading title="Операции">
        <Button type="button" size="xs" variant="outline" onClick={onOpenPools}>
          Подписки и пулы
        </Button>
      </PageHeading>

      {feedback && (
        <p role="status" className="rounded-md border bg-accent/40 px-3 py-2 text-xs">
          {feedback}
        </p>
      )}

      <Tabs value={tab} onValueChange={(next) => setTab(next as PoolOperationsTab)}>
        <TabsList>
          {OP_TABS.map((item) => (
            <TabsTrigger key={item.id} value={item.id} data-tab={item.id}>
              {item.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {loading && data === null ? (
        <p role="status" className="text-sm text-muted-foreground">
          Загружаю операции…
        </p>
      ) : error ? (
        <Alert>{error}</Alert>
      ) : !data || data.items.length === 0 ? (
        <EmptyState title="Операций нет">
          <p className="text-sm text-muted-foreground">Для выбранной вкладки сейчас нет операций.</p>
        </EmptyState>
      ) : (
        <ul className="m-0 list-none divide-y rounded-lg border border-border bg-card px-4">
          {data.items.map((row) => (
            <OperationListItem
              key={row.operation}
              row={row}
              estimatedNow={data.asOf}
              canResolveAction={canResolve}
              stale={false}
              onResolve={(r) => {
                resolveAction.reset();
                setDialogConflict(undefined);
                setDialogError(undefined);
                setDialog({ kind: "resolve", row: r, key: generateIdempotencyKey("resolve") });
              }}
            />
          ))}
        </ul>
      )}

      {dialog && (
        <ControlDialog
          dialog={dialog}
          estimatedNow={data?.asOf ?? Date.now()}
          stale={false}
          conflictMessage={dialogConflict}
          errorMessage={dialogError}
          pending={resolveAction.pending}
          onCancel={() => setDialog(undefined)}
          onSubmitResolve={(decision, reason, evidenceRef) =>
            void handleResolve(decision, reason, evidenceRef)
          }
        />
      )}
    </div>
  );
}

export const OperationsScreen = defineScreen<OperationsScreenParams>({
  id: "sessions.operations",
  title: "Операции",
  layouts: ["full", "pane", "card"],
  component: OperationsScreenView,
});
