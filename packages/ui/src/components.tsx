import { CriticalPathStrip, ProgressTree } from "./progress.tsx";
import { NiwaSpinner } from "@niwa-labs/ui-kit";
import { Component, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import {
  formatTarget,
  target,
  type Measure,
  type Severity,
  type Ref,
  type Target,
} from "@niwa-labs/surface/contract";
import type { DiscussDraftProps, GlanceViewProps } from "./types.ts";
import { UiContext, useGlance } from "./hooks.tsx";

const severityNames = {
  urgent: "! Срочно",
  act: "◆ Нужен ответ",
  notice: "△ Внимание",
  info: "i Сведения",
  quiet: "○ Спокойно",
};
export function StatusPill({ severity, children }: { severity: Severity; children?: ReactNode }) {
  return (
    <span className="nw-status" data-severity={severity}>
      {severityNames[severity]}
      {children && <> · {children}</>}
    </span>
  );
}
export function formatMeasure(m: Measure, now = Date.now()) {
  const label = "label" in m && m.label ? m.label + " " : "";
  switch (m.kind) {
    case "count":
      return label + m.value + (m.total === undefined ? "" : " / " + m.total);
    case "phase":
      return m.name + (m.step === undefined ? "" : " " + m.step + (m.total === undefined ? "" : " / " + m.total));
    case "capacity":
      return (
        label +
        m.used +
        " / " +
        (m.limit === null || m.limit === Infinity ? "∞" : Number.isFinite(m.limit) ? m.limit : "?") +
        " " +
        m.unit
      );
    case "money":
      return label + "$" + m.amount;
    case "time": {
      const delta = m.at - now,
        abs = Math.abs(delta);
      const diff =
        abs < 60000
          ? Math.ceil(abs / 1000) + " с"
          : abs < 3600000
            ? Math.ceil(abs / 60000) + " мин"
            : Math.floor(abs / 3600000) + " ч " + Math.floor((abs % 3600000) / 60000) + " мин";
      const prefix =
        label || { due: "Срок ", cooldown: "Повтор ", reset: "Сброс ", fire: "Запуск ", since: "" }[m.meaning];
      return prefix + (delta > 0 ? "через " + diff : diff + " назад");
    }
  }
}
export function MeasureChip({ measure: m }: { measure: Measure }) {
  const [now, set] = useState(Date.now);
  useEffect(() => {
    if (m.kind !== "time") return;
    const id = setInterval(() => set(Date.now()), 1000);
    return () => clearInterval(id);
  }, [m.kind]);
  const max = m.kind === "capacity" ? m.limit : m.kind === "phase" ? m.total : null;
  const value = m.kind === "capacity" ? m.used : m.kind === "phase" ? m.step : null;
  return (
    <span className="nw-measure" title={m.kind === "time" ? new Date(m.at).toLocaleString() : undefined}>
      {formatMeasure(m, now)}
      {max != null && max > 0 && Number.isFinite(max) && value != null && (
        <progress value={value} max={max} aria-label={formatMeasure(m, now)} />
      )}
    </span>
  );
}
export function EntityHeader({
  title,
  subtitle,
  children,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="nw-header">
      <div>
        <h2>{title}</h2>
        <small>{subtitle}</small>
      </div>
      {children}
    </header>
  );
}
export function EmptyState({
  title,
  children,
  action,
}: {
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="nw-empty">
      <strong>{title}</strong>
      <div>{children}</div>
      {action}
    </div>
  );
}
function QueryGlance(props: GlanceViewProps) {
  const result = useGlance({ placement: props.placement, view: props.view, scope: props.scope });
  return (
    <>
      {result.error && (
        <p role="alert">
          {result.data ? "Устарело · " : "Недоступно · "}
          {result.error.message} <button onClick={result.refetch}>Повторить</button>
        </p>
      )}
      {result.data ? (
        <GlanceView {...props} doc={result.data} onRetry={result.refetch} />
      ) : result.loading ? (
        <p role="status"><NiwaSpinner aria-hidden /> Обновляем сводку…</p>
      ) : null}
    </>
  );
}
export function GlanceView(props: GlanceViewProps) {
  const ctx = useContext(UiContext);
  const { doc, className, onOpen, layout = "full", maxItems, onRetry } = props;
  const [expanded, set] = useState<string[]>([]);
  if (!doc && (props.view || props.placement)) return <QueryGlance {...props} />;
  const open = onOpen ?? ctx?.nav.navigate;
  const retry = onRetry ?? (doc && open ? () => open(target.view(doc.view)) : undefined);
  const empty = (
    <EmptyState
      title={doc?.scope.reason ?? "Пока нет событий"}
      action={retry && <button onClick={retry}>Обновить сводку</button>}
    >
      Выберите другой проект или проверьте позже.
    </EmptyState>
  );
  let left = maxItems ?? (layout === "card" ? 3 : Infinity);
  return (
    <div className={className} data-niwa-glance={doc?.view ?? "empty"} data-density={layout}>
      {!doc?.sections.length
        ? empty
        : doc.sections.map((s) => {
            const visible =
              s.status === "unavailable"
                ? []
                : s.items.slice(
                    0,
                    expanded.includes(s.id) ? Infinity : Math.min(left, layout === "pane" ? 8 : Infinity),
                  );
            left = Math.max(0, left - visible.length);
            const more = (s.total ?? s.items.length) - visible.length;
            const canExpand = visible.length < s.items.length;
            return (
              <section key={s.id} data-status={s.status}>
                <header>
                  <h3>{s.title ?? s.id}</h3>
                  <span>{s.total ?? "?"}</span>
                </header>
                {s.status === "stale" && (
                  <p role="status">
                    △ Устарело · проверено {new Date(s.observedAt ?? doc.asOf).toLocaleString()} {s.error}
                  </p>
                )}
                {s.status === "unavailable" ? (
                  <p role="alert">
                    ! Недоступно · {s.error ?? "Нет связи с источником"}{" "}
                    {retry && <button onClick={retry}>Повторить</button>}
                  </p>
                ) : (
                  <>
                    {!s.items.length && empty}
                    <ul>
                      {visible.map((item) => (
                        <li key={item.id}>
                          <button
                            type="button"
                            className="nw-row"
                            id={"glance-" + s.id + "-" + item.id}
                            disabled={!open}
                            onClick={() => open?.(item.open)}
                          >
                            <StatusPill severity={item.severity} />
                            <span>
                              <strong>
                                {layout === "full" ? item.title || item.short : item.short || item.title}
                              </strong>
                              {layout !== "card" && <small>{item.subtitle}</small>}
                            </span>
                            <span className="nw-facts">
                              {item.measures.map((m, i) => (
                                <MeasureChip key={m.kind + i} measure={m} />
                              ))}
                            </span>
                            {item.progress && <CriticalPathStrip progress={item.progress} layout={layout} />}
                          </button>
                          {layout !== "card" && !!item.progress?.tree.length && (
                            <details className="activity">
                              <summary>Ветви выполнения</summary>
                              <ProgressTree progress={item.progress} showSummary={false} />
                            </details>
                          )}
                        </li>
                      ))}
                    </ul>
                    {(more > 0 || (s.more && s.total === null)) && (
                      <button
                        disabled={!canExpand && (!s.more || !open)}
                        className="nw-link"
                        onClick={() => (s.more && open ? open(s.more) : set([...expanded, s.id]))}
                      >
                        Ещё {s.total === null ? "" : more} →
                      </button>
                    )}
                  </>
                )}
              </section>
            );
          })}
    </div>
  );
}
export function draftLinks(refs: readonly Ref[] = [], to?: Target) {
  return [
    ...new Set([...(to ? [formatTarget(to)] : []), ...refs.map((ref) => formatTarget({ type: "entity", ref }))]),
  ];
}
export function DiscussDraft({ draft, open = true, onSend, onClose }: DiscussDraftProps) {
  const [text, set] = useState(draft.text ?? "");
  const [message, notify] = useState("");
  const lock = useRef(false);
  const [busy, wait] = useState(false);
  const links = draftLinks(draft.refs, draft.target);
  const session = draft.recipient?.kind === "session";
  const canSend = !!onSend && (!session || !!draft.recipient?.id);
  if (!open) return null;
  async function submit() {
    if (lock.current) return;
    lock.current = true;
    wait(true);
    try {
      if (canSend) await onSend?.({ ...draft, text });
      else await navigator.clipboard.writeText([text, ...links].join("\n"));
      notify(canSend ? "Отправлено" : "Скопировано");
      if (canSend) onClose?.();
    } catch (e) {
      notify(canSend ? String(e) : "Выделите текст и ссылки и скопируйте вручную");
    } finally {
      lock.current = false;
      wait(false);
    }
  }
  return (
    <section data-niwa-discuss-draft="true" className="nw-panel">
      <h3>Обсудить с агентом</h3>
      <p>
        Получатель ·{" "}
        {session
          ? "Сессия Niwa · " + (draft.recipient?.id ?? "не выбрана") + " (session.send)"
          : "Текущий чат харнесса"}
      </p>
      <textarea rows={5} aria-label="Текст сообщения" value={text} onChange={(e) => set(e.target.value)} />
      {links.map((link) => (
        <code key={link}>{link}</code>
      ))}
      <p role="status">{busy && <NiwaSpinner aria-hidden />}{message}</p>
      <button disabled={busy || (!text.trim() && !links.length)} onClick={submit}>
        {canSend ? "Отправить" : "Скопировать с контекстом"}
      </button>
      {onClose && <button onClick={onClose}>Отмена</button>}
    </section>
  );
}
export class ScreenErrorBoundary extends Component<
  { children: ReactNode; fallback?: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? (this.props.fallback ?? <p role="alert">Экран недоступен</p>) : this.props.children;
  }
}
export function NewItemsBuffer<T>({
  items,
  identify,
  children,
}: {
  items: readonly T[];
  identify: (item: T) => string;
  children: (items: readonly T[]) => ReactNode;
}) {
  const [order, set] = useState(() => items.map(identify));
  const rows = new Map(items.map((item) => [identify(item), item]));
  const visible = order.flatMap((id) => (rows.has(id) ? [rows.get(id)!] : []));
  const count = items.length - visible.length;
  return (
    <div className="nw-buffer">
      {count > 0 && (
        <button className="nw-new" onClick={() => set(items.map(identify))}>
          Новые · {count}
        </button>
      )}
      {children(visible)}
    </div>
  );
}
export function CommandConfirm({
  target,
  effect,
  version,
  onConfirm,
  onCancel,
  disabled,
}: {
  target: string;
  effect: string;
  version: string | number;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
  disabled?: boolean;
}) {
  const lock = useRef(false);
  const [busy, set] = useState(false);
  const [error, fail] = useState("");
  return (
    <section className="nw-panel">
      <h3>Подтвердите действие</h3>
      <p>{target}</p>
      <p>{effect}</p>
      <code>Только для версии {version}</code>
      <p role="alert">{error}</p>
      <button disabled={busy} onClick={onCancel}>
        Отмена
      </button>
      <button
        disabled={disabled || busy || !target || !effect || version === ""}
        onClick={async () => {
          if (lock.current) return;
          lock.current = true;
          set(true);
          try {
            await onConfirm();
          } catch (e) {
            fail(String(e));
            lock.current = false;
            set(false);
          }
        }}
      >
        Подтвердить
      </button>
    </section>
  );
}
