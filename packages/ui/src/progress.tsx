import { useId, useState } from "react";
import {
  MAX_PROGRESS_DEPTH,
  computeForecastPrefill,
  type EstimateSource,
  type ProgressSummary,
  type ProgressNode,
  type ProgressNodeState,
  type ScreenLayout,
} from "@niwa-labs/surface/contract";

const states: Record<ProgressNodeState, string> = {
  done: "✓ Готово",
  active: "● В работе",
  waiting: "◷ Ожидает",
  blocked: "! Заблокировано",
  failed: "× Ошибка",
  skipped: "– Пропущено",
};

function Bound({ done, total }: Pick<ProgressNode, "done" | "total">) {
  if (total === undefined || total <= 0 || done === undefined) return null;
  return (
    <span className="cpm-bound">
      <progress value={done} max={total} aria-label="Выполнено" />
      {done}/{total}
    </span>
  );
}

function Forecast({
  actual,
  estimate,
  unit,
  done,
  source,
}: {
  actual?: number;
  estimate?: number;
  unit: "вызовов" | "р.";
  done: boolean;
  source?: EstimateSource;
}) {
  const value = computeForecastPrefill({ actual: actual ?? 0, estimate, done });
  if (!value) return null;
  const origin = source === "plan" ? "по плану" : source === "history" ? "по истории" : "";
  const label =
    actual === undefined
      ? "~" + value.estimate
      : value.overrun
        ? "! " + value.actual + "/~" + value.estimate
        : "~" + value.actual + "/" + value.estimate;
  return (
    <span
      className="cpm-forecast"
      data-overrun={value.overrun || undefined}
      title={[value.overrun ? "Оценка превышена" : "Оценка", origin].filter(Boolean).join(" ")}
    >
      {actual !== undefined && !value.overrun && (
        <span className="cpm-track" aria-hidden="true">
          <span data-complete={done} style={{ width: value.ratio * 100 + "%" }} />
        </span>
      )}
      <span>
        {label} {unit}
      </span>
      {value.overrun && <strong>+{value.actual - value.estimate}</strong>}
    </span>
  );
}

function Forecasts({ value }: { value: ProgressSummary | ProgressNode }) {
  const summary = "unit" in value;
  const done = summary
    ? value.total !== undefined && value.total > 0 && value.done !== undefined && value.done >= value.total
    : value.state === "done";
  // A run's round estimate covers all work, including branches outside the critical path.
  const rounds = summary ? (value.unit === "rounds" ? value.totalWork : undefined) : (value.rounds ?? 0);
  return (
    <>
      <Forecast
        actual={value.toolCalls ?? 0}
        estimate={value.estimatedCalls}
        unit="вызовов"
        done={done}
        source={value.estimateSource}
      />
      <Forecast
        actual={rounds}
        estimate={value.estimatedRounds}
        unit="р."
        done={done}
        source={value.estimateSource}
      />
    </>
  );
}

export function CriticalPathStrip({
  progress: p,
  layout = "full",
}: {
  progress: ProgressSummary;
  layout?: ScreenLayout;
}) {
  const lower = p.unit === "lower-bound";
  const sign = lower ? "≥" : "=";
  const bn = p.bottleneck;
  return (
    <span className="cpm-strip" data-layout={layout}>
      <span className="cpm-values">
        <span title="Длина критического пути">
          C{sign}
          {p.criticalSteps} {p.unit}
        </span>
        <span title="Суммарная работа">
          W{sign}
          {p.totalWork}
        </span>
        <span title="Средний параллелизм">P={lower || p.parallelism === null ? "—" : p.parallelism + "×"}</span>
        {p.toolCalls !== undefined && !p.estimatedCalls && (
          <span title="Вызовы инструментов">{p.toolCalls} calls</span>
        )}
      </span>
      <Bound {...p} />
      <Forecasts value={p} />
      {bn && (
        <span className="cpm-limit">
          ◆ Узкое место · {bn.title}
          {bn.owner && " @" + bn.owner}
        </span>
      )}
    </span>
  );
}

function Branch({ node, depth }: { node: ProgressNode; depth: number }) {
  const [expanded, setExpanded] = useState(true);
  const group = useId();
  const children = depth < MAX_PROGRESS_DEPTH ? node.children : undefined;
  const label = (
    <>
      {node.critical && (
        <span className="cpm-star" aria-label="Критический путь">
          ★
        </span>
      )}
      <strong>{node.title}</strong>
    </>
  );
  return (
    <li data-critical={node.critical || undefined} data-state={node.state}>
      <div className="cpm-branch">
        {children?.length ? (
          <button
            type="button"
            aria-controls={group}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <span aria-hidden="true">{expanded ? "▾" : "▸"}</span> {label}
          </button>
        ) : (
          <span>{label}</span>
        )}
        <span className="cpm-state">{states[node.state]}</span>
        <Bound {...node} />
        <Forecasts value={node} />
        <span className="cpm-values">
          {node.rounds !== undefined && !node.estimatedRounds && <span>{node.rounds}r</span>}
          {node.toolCalls !== undefined && !node.estimatedCalls && <span>{node.toolCalls} calls</span>}
          {node.activeTool && <code>{node.activeTool}</code>}
          {node.owner && <span>@{node.owner}</span>}
        </span>
      </div>
      {!!children?.length && (
        <ul id={group} hidden={!expanded}>
          {children.map((child) => (
            <Branch node={child} depth={depth + 1} key={child.id} />
          ))}
        </ul>
      )}
    </li>
  );
}

export function ProgressTree({
  progress,
  showSummary = true,
}: {
  progress: ProgressSummary;
  showSummary?: boolean;
}) {
  return (
    <div className="cpm-tree">
      {showSummary && <CriticalPathStrip progress={progress} />}
      {progress.tree.length > 0 && (
        <ul aria-label="Ветви выполнения">
          {progress.tree.map((node) => (
            <Branch key={node.id} node={node} depth={1} />
          ))}
        </ul>
      )}
    </div>
  );
}
