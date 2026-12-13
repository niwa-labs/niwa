/**
 * Compact host-wide subscription & retry status link for `<Slot name="shell.status" />`
 * and optional host-wide summary tile for `<Slot name="home.tile" />`.
 */

import {
  PageLink,
  useCall,
  useStreamStatus,
  type HomeTileProps,
  type RecordMatch,
  type StreamStatus,
} from "@niwa-labs/cockpit-sdk";
import { Badge, PageSection } from "@niwa-labs/ui-kit";
import { useEffect, useRef } from "react";

import {
  POOL_REFRESH_RECORD_TYPES,
  sessionPoolSummary,
  type PoolSummary,
} from "../contracts.ts";

/** Live stream filter that refreshes host pool summary & detail queries. */
export const POOL_REFRESH_MATCH: RecordMatch = {
  types: [...POOL_REFRESH_RECORD_TYPES],
};

export interface FormattedPoolStatus {
  readonly slotsText: string;
  readonly unboundedText?: string;
  readonly coolingText?: string;
  readonly retryingText?: string;
  readonly uncertainText?: string;
  readonly label: string;
  readonly ariaLabel: string;
}

/**
 * Format host-wide summary counters into compact status text:
 * `"Слоты X/Y · Ожидают сброса N · Повторы M"` — hiding zero warnings, summing finite
 * parent caps only, and reporting unbounded activity separately without dividing by zero.
 */
export function formatPoolStatusSummary(summary: PoolSummary): FormattedPoolStatus {
  const slotsText =
    summary.capFinite > 0
      ? `Слоты ${summary.activeFinite}/${summary.capFinite}`
      : summary.activeUnbounded > 0
        ? `Активно ${summary.activeUnbounded} (без лимита)`
        : "Слоты 0";

  const unboundedText =
    summary.capFinite > 0 && summary.activeUnbounded > 0
      ? `Без лимита ${summary.activeUnbounded}`
      : undefined;
  const coolingText =
    summary.coolingAccounts > 0 ? `Ожидают сброса ${summary.coolingAccounts}` : undefined;
  const retryingText = summary.retrying > 0 ? `Повторы ${summary.retrying}` : undefined;
  const uncertainText =
    summary.uncertain > 0 ? `Требуют решения ${summary.uncertain}` : undefined;

  const parts = [slotsText, unboundedText, coolingText, retryingText, uncertainText].filter(
    (part): part is string => part !== undefined,
  );
  const label = parts.join(" · ");

  const ariaParts: string[] = [];
  if (summary.capFinite > 0) {
    ariaParts.push(`активных слотов ${summary.activeFinite} из ${summary.capFinite}`);
  } else {
    ariaParts.push("конечные лимиты подписок не заданы");
  }
  if (summary.activeUnbounded > 0) {
    ariaParts.push(`активных операций без лимита ${summary.activeUnbounded}`);
  }
  if (summary.coolingAccounts > 0) {
    ariaParts.push(`подписок ожидают сброса ${summary.coolingAccounts}`);
  }
  if (summary.retrying > 0) {
    ariaParts.push(`операций в повторе ${summary.retrying}`);
  }
  if (summary.uncertain > 0) {
    ariaParts.push(`операций требуют решения ${summary.uncertain}`);
  }

  return {
    slotsText,
    ...(unboundedText === undefined ? {} : { unboundedText }),
    ...(coolingText === undefined ? {} : { coolingText }),
    ...(retryingText === undefined ? {} : { retryingText }),
    ...(uncertainText === undefined ? {} : { uncertainText }),
    label,
    ariaLabel: `Подписки и повторы хоста: ${ariaParts.join(", ")}`,
  };
}

/** Shared bounded host summary query with reconnect resync and stale stream awareness. */
export function usePoolSummaryQuery() {
  const query = useCall(sessionPoolSummary, {}, { refreshOn: POOL_REFRESH_MATCH });
  const stream = useStreamStatus();
  const stale = stream.status === "retrying" || stream.status === "failed";
  const prevStatus = useRef<StreamStatus>(stream.status);

  useEffect(() => {
    const prev = prevStatus.current;
    prevStatus.current = stream.status;
    if (stream.status === "live" && (prev === "retrying" || prev === "failed")) {
      void query.refetch();
    }
  }, [stream.status, query.refetch]);

  return { query, stream, stale };
}

/**
 * Compact keyboard-focusable footer indicator registered in `<Slot name="shell.status" />`.
 * Links directly to `/pools`.
 */
export function PoolStatus() {
  const { query, stale } = usePoolSummaryQuery();
  const formatted = query.data ? formatPoolStatusSummary(query.data) : undefined;

  return (
    <span
      data-slot="pool-status"
      data-stale={stale ? "true" : undefined}
      className={stale ? "inline-flex items-center opacity-60 transition-opacity" : "inline-flex items-center"}
      title={
        stale
          ? "Поток событий переподключается — показатели подписок могут быть устаревшими"
          : formatted?.ariaLabel ?? "Подписки и повторы хоста"
      }
    >
      <PageLink
        to="/pools"
        className="inline-flex min-w-0 items-center gap-1.5 rounded-sm px-1.5 py-0.5 text-xs tabular-nums text-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        {query.isPending && !formatted ? (
          <span className="text-muted-foreground">Слоты…</span>
        ) : query.isError && !formatted ? (
          <span className="text-destructive">Подписки: ошибка</span>
        ) : formatted ? (
          <>
            <span className="sr-only">{formatted.ariaLabel}</span>
            <span aria-hidden="true" className="inline-flex flex-wrap items-center gap-x-1">
              <span data-slot="pool-status-slots" className="font-medium text-foreground">
                {formatted.slotsText}
              </span>
              {formatted.unboundedText && (
                <>
                  <span className="text-muted-foreground"> · </span>
                  <span data-slot="pool-status-unbounded" className="text-muted-foreground">
                    {formatted.unboundedText}
                  </span>
                </>
              )}
              {formatted.coolingText && (
                <>
                  <span className="text-muted-foreground"> · </span>
                  <span data-slot="pool-status-cooling" className="font-medium text-state-waiting">
                    {formatted.coolingText}
                  </span>
                </>
              )}
              {formatted.retryingText && (
                <>
                  <span className="text-muted-foreground"> · </span>
                  <span data-slot="pool-status-retrying" className="font-medium text-state-running">
                    {formatted.retryingText}
                  </span>
                </>
              )}
              {formatted.uncertainText && (
                <>
                  <span className="text-muted-foreground"> · </span>
                  <span data-slot="pool-status-uncertain" className="font-medium text-state-failed">
                    {formatted.uncertainText}
                  </span>
                </>
              )}
            </span>
          </>
        ) : null}
      </PageLink>
    </span>
  );
}

/**
 * Optional host-wide summary tile registered in `<Slot name="home.tile" />`.
 * Explicitly independent of home project filters (shows host-wide subscription state).
 */
export function PoolsTile(_props: HomeTileProps) {
  const { query, stale } = usePoolSummaryQuery();
  const data = query.data;
  const formatted = data ? formatPoolStatusSummary(data) : undefined;

  return (
    <PageSection title="Подписки и повторы">
      <div
        data-slot="pools-tile"
        data-stale={stale ? "true" : undefined}
        className={stale ? "flex flex-col gap-2 opacity-65" : "flex flex-col gap-2"}
      >
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>Весь хост</span>
          {stale && (
            <Badge variant="outline" className="text-[11px] text-state-waiting">
              Переподключение…
            </Badge>
          )}
        </div>
        {query.error && !data ? (
          <p role="alert" className="text-sm text-destructive">
            {query.error.message}
          </p>
        ) : !data || !formatted ? (
          <p className="text-sm text-muted-foreground">Загружаю сводку подписок…</p>
        ) : (
          <dl className="grid grid-cols-2 gap-2 text-xs tabular-nums">
            <div className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5">
              <dt className="text-muted-foreground">Слоты</dt>
              <dd className="mt-0.5 text-sm font-semibold text-foreground">
                {data.capFinite > 0 ? `${data.activeFinite}/${data.capFinite}` : "—"}
              </dd>
              {data.activeUnbounded > 0 && (
                <div className="text-[11px] text-muted-foreground">+{data.activeUnbounded} без лимита</div>
              )}
            </div>
            <div className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5">
              <dt className="text-muted-foreground">Ожидают сброса</dt>
              <dd className={data.coolingAccounts > 0 ? "mt-0.5 text-sm font-semibold text-state-waiting" : "mt-0.5 text-sm font-semibold text-foreground"}>
                {data.coolingAccounts}
              </dd>
            </div>
            <div className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5">
              <dt className="text-muted-foreground">Повторы</dt>
              <dd className={data.retrying > 0 ? "mt-0.5 text-sm font-semibold text-state-running" : "mt-0.5 text-sm font-semibold text-foreground"}>
                {data.retrying}
              </dd>
            </div>
            <div className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5">
              <dt className="text-muted-foreground">Требуют решения</dt>
              <dd className={data.uncertain > 0 ? "mt-0.5 text-sm font-semibold text-state-failed" : "mt-0.5 text-sm font-semibold text-foreground"}>
                {data.uncertain}
              </dd>
            </div>
          </dl>
        )}
        <PageLink to="/pools" className="text-xs font-medium text-primary hover:underline">
          Подписки и повторы →
        </PageLink>
      </div>
    </PageSection>
  );
}
