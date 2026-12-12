import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isSettled, WORK_STATE_LABEL, type WorkState } from "./state.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip.tsx";

/** Motion describes what is happening now. Settled work carries no activity. */
export type Activity = "working" | "human" | "timer" | "paused" | "starting";

/** Visual layout direction for workflow execution tracks. */
export type ExecutionTrackOrientation = "horizontal" | "vertical";

export function ActivityLabel({ activity, children }: { activity?: Activity | undefined; children: ReactNode }) {
  return (
    <span className="nw-activity" data-activity={activity}>
      {children}
    </span>
  );
}

export interface ExecutionStep {
  id: string;
  title: ReactNode;
  kind: "agent" | "question" | "timer" | "wait" | "action";
  state: WorkState;
  activity?: Activity | undefined;
  detail?: string | undefined;
  branch?: string | undefined;
  start: number;
  end?: number | undefined;
  due?: number | undefined;
  boxed?: boolean | undefined;
}

type RailInk = "faint" | "strong" | "march";

function railInkTo(nextState: WorkState | undefined): RailInk {
  if (nextState === undefined || nextState === "pending") return "faint";
  if (nextState === "running") return "march";
  return "strong";
}

function miniStateToWork(state: "done" | "current" | "ahead"): WorkState {
  return state === "ahead" ? "pending" : state === "current" ? "running" : "done";
}

function hasParallelSteps(steps: readonly ExecutionStep[]): boolean {
  if (steps.length < 2) return false;
  let latestEnd = -Infinity;
  return [...steps]
    .sort((a, b) => a.start - b.start)
    .some((step) => {
      if (latestEnd > step.start) return true;
      latestEnd = Math.max(latestEnd, step.end ?? Infinity);
      return false;
    });
}

function settledCount(steps: readonly ExecutionStep[]): number {
  let count = 0;
  for (const step of steps) {
    if (isSettled(step.state)) count += 1;
  }
  return count;
}

export function MiniPhaseTrack({
  phases,
}: {
  phases: readonly { title: string; state: "done" | "current" | "ahead"; activity?: Activity | undefined }[];
}) {
  return (
    <span className="nw-mini" aria-label="Фазы">
      {phases.map((p, index) => {
        const ink: RailInk =
          p.state === "ahead" ? "faint" : p.state === "current" ? "march" : "strong";
        return (
          <span key={p.title} className="nw-mini-item" data-state={p.state}>
            {index > 0 ? (
              <span aria-hidden="true" className="nw-mini-rail" data-rail-ink={ink} />
            ) : null}
            <i
              data-state={p.state}
              data-activity={p.activity}
              aria-label={WORK_STATE_LABEL[miniStateToWork(p.state)]}
            />
            <span className="nw-mini-label">{p.title}</span>
          </span>
        );
      })}
    </span>
  );
}

export interface ExecutionPhase {
  id: string;
  title: string;
  detail?: string | undefined;
  state: WorkState;
  activity?: Activity | undefined;
  steps: ExecutionStep[];
  timeline?: ExecutionMoment[] | undefined;
}

export interface ExecutionMoment {
  id: string;
  at: string;
  step?: ExecutionStep | undefined;
  heading?: ReactNode;
  session?: { id: string; boundary?: "start" | "end" | "continuation" | "reference" | undefined } | undefined;
}

const marks: Record<WorkState, string> = {
  pending: "○",
  running: "●",
  waiting: "Ⅱ",
  done: "✓",
  failed: "!",
  unknown: "?",
  stopped: "×",
  skipped: "↷",
  reused: "↺",
};

function Node({ phase }: { phase: ExecutionPhase }) {
  return (
    <i
      className="nw-node"
      data-state={phase.state}
      data-activity={phase.activity}
      aria-label={WORK_STATE_LABEL[phase.state]}
    >
      {phase.activity === "timer" ? "◷" : phase.activity === "human" ? "?" : marks[phase.state]}
    </i>
  );
}

export function PhaseSequence({ phases }: { phases: ExecutionPhase[] }) {
  return (
    <ol className="nw-sequence" aria-label="План фаз">
      {phases.map((p, index) => (
        <li key={p.id} title={p.detail} data-rail-ink={railInkTo(phases[index + 1]?.state)}>
          <Node phase={p} />
          <div>
            <ActivityLabel activity={p.activity}>{p.title}</ActivityLabel>
            {p.detail && <small>{p.detail}</small>}
          </div>
        </li>
      ))}
    </ol>
  );
}

const time = (at: number) => new Date(at).toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit" });

function Countdown({ at }: { at: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(clock);
  }, []);
  const s = Math.max(0, Math.ceil((at - now) / 1000));
  return (
    <time className="nw-countdown" dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString()}>
      {" "}
      · {s >= 3600 && Math.floor(s / 3600) + " ч "}
      {s >= 60 && (Math.floor(s / 60) % 60) + " мин "}
      {s % 60} с
    </time>
  );
}

export function WorkflowAgentMarker({ boxed }: { boxed?: boolean | undefined }) {
  const mode = boxed === true ? "boxed" : boxed === false ? "plain" : "unknown";
  const label = {
    boxed: "Агент · в песочнице",
    plain: "Агент · без песочницы",
    unknown: "Агент · нет данных об изоляции",
  }[mode];
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span />}
        className="nw-agent-marker"
        data-slot="workflow-agent-marker"
        data-mode={mode}
        tabIndex={0}
        role="img"
        aria-label={label}
      >
        A
        {mode !== "boxed" && (
          <small className="nw-agent-isolation-sign" aria-hidden="true">
            {mode === "plain" ? "↗" : "?"}
          </small>
        )}
      </TooltipTrigger>
      <TooltipContent role="tooltip">{label}</TooltipContent>
    </Tooltip>
  );
}

function Branch({
  step,
  full,
  first,
  last,
  technical = false,
  as: Tag = "li",
}: {
  step: ExecutionStep;
  full: boolean;
  first: number;
  last: number;
  technical?: boolean;
  as?: "li" | "div";
}) {
  const icon = { agent: "A", question: "?", timer: "◷", wait: "◷", action: "⌘" }[step.kind];
  return (
    <Tag className="nw-branch" data-kind={step.kind} data-state={step.state} data-activity={step.activity}>
      <div className="nw-step">
        {step.kind === "agent" && !technical ? (
          <WorkflowAgentMarker boxed={step.boxed} />
        ) : (
          <i aria-hidden>{technical ? "·" : icon}</i>
        )}
        <span className="nw-step-title">
          {step.title}
          {step.activity === "timer" && step.due !== undefined && <Countdown at={step.due} />}
        </span>
        <em aria-label={WORK_STATE_LABEL[step.state]}>
          {step.activity === "working" ? "" : step.state === "running" ? "…" : marks[step.state]}
        </em>
      </div>
      {step.detail && (full || step.kind === "agent") && (
        <small className="nw-prompt">{full ? step.detail : step.detail.slice(0, 64)}</small>
      )}
      {full && (
        <>
          {last > first && (
            <div className="nw-duration" aria-hidden>
              <i
                style={{
                  left: ((step.start - first) / (last - first)) * 100 + "%",
                  width: (((step.end ?? last) - step.start) / (last - first)) * 100 + "%",
                }}
              />
            </div>
          )}
          <small className="nw-step-meta">
            {step.branch && "Ветка " + step.branch + " · "}
            {time(step.start)}
            {step.end !== undefined && " – " + time(step.end)}
          </small>
        </>
      )}
    </Tag>
  );
}

export function WorkflowTimeline({ moments }: { moments: ExecutionMoment[] }) {
  const reserved: Array<string | undefined> = [];
  const active = new Set<string>();
  const lastUse = new Map(moments.flatMap((moment, index) => (moment.session ? [[moment.session.id, index] as const] : [])));
  const visible = () => reserved.map((id) => id !== undefined && active.has(id));
  const rows = moments.map((moment, index) => {
    const before = visible();
    const session = moment.session;
    let lane = -1;
    if (session) {
      lane = reserved.indexOf(session.id);
      if (lane === -1) {
        lane = reserved.indexOf(undefined);
        if (lane === -1) lane = reserved.length;
        reserved[lane] = session.id;
      }
      if (session.boundary === "start" || session.boundary === "continuation") active.add(session.id);
      if (session.boundary === "end") active.delete(session.id);
    }
    const after = visible();
    if (session && lastUse.get(session.id) === index && !active.has(session.id)) reserved[lane] = undefined;
    return { moment, lane, before, after };
  });
  const columns = Math.max(0, ...rows.map(({ lane, before, after }) => Math.max(lane + 1, before.length, after.length)));
  const clock = new Intl.DateTimeFormat("ru", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return (
    <ol className="nw-timeline" aria-label="Хронология действий сценария">
      {rows.map(({ moment, lane, before, after }) => {
        const date = new Date(moment.at);
        return (
          <li key={moment.id} className="nw-moment" data-session={moment.session?.id} data-boundary={moment.session?.boundary}>
            <time dateTime={moment.at} title={date.toLocaleString("ru")}>
              {clock.format(date)}
            </time>
            <span className="nw-moment-rails" aria-hidden="true">
              <span className="nw-moment-axis" data-mark={lane === -1 || undefined} />
              {Array.from({ length: columns }, (_, i) => (
                <span
                  key={i}
                  className="nw-moment-lane"
                  data-before={before[i] || undefined}
                  data-after={after[i] || undefined}
                  data-mark={i === lane || undefined}
                  data-join={(i <= lane && !!moment.session?.boundary) || undefined}
                >
                  {i === lane && <i />}
                </span>
              ))}
            </span>
            <TimelineMomentContent moment={moment} />
          </li>
        );
      })}
    </ol>
  );
}

function TimelineMomentContent({ moment }: { moment: ExecutionMoment }) {
  return (
    <div className="nw-moment-content" data-track-kind={moment.session ? "session" : "workflow"}>
      {moment.heading}
      {moment.step && <Branch as="div" step={moment.step} full={false} first={0} last={0} technical={!!moment.session} />}
    </div>
  );
}

function PhaseSteps({
  steps,
  detail,
  observedAt,
}: {
  steps: ExecutionStep[];
  detail: boolean;
  observedAt?: number | undefined;
}) {
  if (!steps.length) return null;
  const first = steps.reduce((start, step) => Math.min(start, step.start), Infinity);
  const last = steps.reduce((end, step) => Math.max(end, step.end ?? observedAt ?? step.start), first);
  const parallel = detail && hasParallelSteps(steps);
  return (
    <>
      {parallel && <small className="nw-fork">⑂ Параллельные ветки</small>}
      <ul className="nw-branches">
        {steps.map((step) => (
          <Branch key={step.id} step={step} full={detail} first={first} last={last} />
        ))}
      </ul>
    </>
  );
}

/** Maximum clickable status lamps displayed on a horizontal scroll ledge before `+n`. */
const LEDGE_MAX_LAMPS = 5;

function HorizontalLedge({
  side,
  indexes,
  phases,
  onSelect,
}: {
  side: "left" | "right";
  indexes: readonly number[];
  phases: readonly ExecutionPhase[];
  onSelect: (index: number) => void;
}) {
  if (indexes.length === 0) return null;
  const shown = side === "left" ? indexes.slice(-LEDGE_MAX_LAMPS) : indexes.slice(0, LEDGE_MAX_LAMPS);
  const more = indexes.length - shown.length;
  return (
    <div
      className={`nw-ledge nw-ledge-${side}`}
      data-slot={`track-ledge-${side}`}
      role="group"
      aria-label={side === "left" ? `Предыдущие фазы (${String(indexes.length)})` : `Следующие фазы (${String(indexes.length)})`}
    >
      {side === "left" && more > 0 ? <span className="nw-ledge-more">+{more}</span> : null}
      {shown.map((index, pos) => {
        const phase = phases[index]!;
        const label = `${phase.title} · ${WORK_STATE_LABEL[phase.state]}`;
        return (
          <span key={phase.id} className="nw-ledge-item">
            {pos > 0 ? <span aria-hidden="true" className="nw-ledge-seg" data-rail-ink={railInkTo(phase.state)} /> : null}
            <button
              type="button"
              className="nw-ledge-lamp-btn"
              aria-label={label}
              title={label}
              onClick={() => onSelect(index)}
            >
              <span aria-hidden="true" className="nw-spine-lamp nw-ledge-lamp" data-lamp={phase.state} data-activity={phase.activity} />
            </button>
          </span>
        );
      })}
      {side === "right" && more > 0 ? <span className="nw-ledge-more">+{more}</span> : null}
    </div>
  );
}

function useHorizontalFold(
  scrollerRef: React.RefObject<HTMLOListElement | null>,
  count: number,
): { left: number[]; right: number[]; scrollToPhase: (index: number) => void } {
  const [fold, setFold] = useState<{ left: number[]; right: number[] }>({ left: [], right: [] });

  const recompute = useCallback(() => {
    const el = scrollerRef.current;
    if (!el || el.clientWidth <= 0 || el.scrollWidth <= el.clientWidth + 2) {
      setFold((prev) => (prev.left.length === 0 && prev.right.length === 0 ? prev : { left: [], right: [] }));
      return;
    }
    const items = el.children;
    const viewLeft = el.scrollLeft + 10;
    const viewRight = el.scrollLeft + el.clientWidth - 10;
    const left: number[] = [];
    const right: number[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const child = items[i] as HTMLElement | undefined;
      if (!child) continue;
      const start = child.offsetLeft;
      const end = start + child.offsetWidth;
      if (end < viewLeft) left.push(i);
      else if (start > viewRight) right.push(i);
    }
    setFold((prev) => {
      if (
        prev.left.length === left.length &&
        prev.right.length === right.length &&
        prev.left.every((v, i) => v === left[i]) &&
        prev.right.every((v, i) => v === right[i])
      ) {
        return prev;
      }
      return { left, right };
    });
  }, [scrollerRef]);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return undefined;
    recompute();
    const onScroll = () => recompute();
    el.addEventListener("scroll", onScroll, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(recompute);
      observer.observe(el);
    }
    return () => {
      el.removeEventListener("scroll", onScroll);
      observer?.disconnect();
    };
  }, [recompute, scrollerRef, count]);

  const scrollToPhase = useCallback(
    (index: number) => {
      const el = scrollerRef.current;
      const child = el?.children[index] as HTMLElement | undefined;
      if (!el || !child) return;
      const reduced =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const target = Math.max(0, child.offsetLeft - (el.clientWidth - child.offsetWidth) / 2);
      el.scrollTo({ left: target, behavior: reduced ? "auto" : "smooth" });
    },
    [scrollerRef],
  );

  return { left: fold.left, right: fold.right, scrollToPhase };
}

/**
 * Vertical workflow spine: phases arranged top-to-bottom along a continuous rail with status lamps,
 * lit control-flow gradients into active phases, collapsible sections, and compact step summaries.
 */
export function VerticalPhaseSpine({
  phases,
  looseSteps = [],
  looseTimeline,
  detail = false,
  observedAt,
}: {
  phases: readonly ExecutionPhase[];
  looseSteps?: ExecutionStep[];
  looseTimeline?: ExecutionMoment[] | undefined;
  detail?: boolean;
  observedAt?: number | undefined;
}) {
  const autoOpenIds = useMemo(() => {
    const ids = new Set<string>();
    for (const phase of phases) {
      if (
        phase.state === "running" ||
        phase.state === "waiting" ||
        phase.state === "failed" ||
        (phase.timeline !== undefined && phase.timeline.length > 0)
      ) {
        ids.add(phase.id);
      }
    }
    // If nothing is live and no chronological timeline is attached, open the most relevant phase
    // (or all phases when there are at most 3) so the spine is immediately informative.
    if (ids.size === 0) {
      if (phases.length <= 3) {
        for (const phase of phases) {
          if (phase.steps.length > 0 || phase.state !== "pending") ids.add(phase.id);
        }
      } else {
        const lastWithSteps = [...phases].reverse().find((phase) => phase.steps.length > 0);
        if (lastWithSteps !== undefined) ids.add(lastWithSteps.id);
      }
    }
    return ids;
  }, [phases]);

  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(() => new Map());

  const isExpanded = (id: string): boolean => toggled.get(id) ?? autoOpenIds.has(id);
  const togglePhase = (id: string) => {
    setToggled((prev) => {
      const next = new Map(prev);
      next.set(id, !(prev.get(id) ?? autoOpenIds.has(id)));
      return next;
    });
  };

  return (
    <div
      className="nw-track nw-spine-root"
      data-slot="vertical-phase-spine"
      data-detail={detail ? "true" : "false"}
      data-orientation="vertical"
    >
      {phases.length > 0 && (
        <ol className="nw-spine" aria-label="Ход выполнения">
          {phases.map((phase, index) => {
            const expanded = isExpanded(phase.id);
            const aboveInk = index > 0 ? railInkTo(phase.state) : undefined;
            const belowInk = index < phases.length - 1 ? railInkTo(phases[index + 1]!.state) : undefined;
            const total = phase.steps.length;
            const settled = settledCount(phase.steps);
            const parallel = hasParallelSteps(phase.steps);
            const clusterShown = phase.steps.slice(0, 4);
            const clusterMore = Math.max(0, total - clusterShown.length);
            return (
              <li
                key={phase.id}
                className="nw-spine-section"
                data-phase-id={phase.id}
                data-phase-state={phase.state}
                data-phase-open={expanded ? "true" : "false"}
                data-activity={phase.activity}
              >
                {aboveInk !== undefined ? (
                  <span
                    aria-hidden="true"
                    className="nw-spine-rail nw-spine-rail-above"
                    data-rail-ink={aboveInk}
                  />
                ) : null}
                {belowInk !== undefined ? (
                  <span
                    aria-hidden="true"
                    className="nw-spine-rail nw-spine-rail-below"
                    data-rail-ink={belowInk}
                  />
                ) : null}
                <button
                  type="button"
                  className="nw-spine-head"
                  aria-expanded={expanded}
                  onClick={() => togglePhase(phase.id)}
                >
                  <span
                    aria-hidden="true"
                    className="nw-spine-lamp"
                    data-lamp={phase.state}
                    data-activity={phase.activity}
                  />
                  <span className="nw-spine-title-group">
                    <span className="nw-spine-title">{phase.title}</span>
                    {phase.detail ? <small className="nw-spine-detail">{phase.detail}</small> : null}
                  </span>
                  <span className="nw-spine-trailer">
                    {!expanded && clusterShown.length > 0 ? (
                      <span className="nw-spine-cluster" aria-hidden="true">
                        {clusterShown.map((step) => (
                          <span
                            key={step.id}
                            className="nw-spine-cluster-dot"
                            data-kind={step.kind}
                            data-state={step.state}
                          />
                        ))}
                        {clusterMore > 0 ? <span className="nw-spine-cluster-more">+{clusterMore}</span> : null}
                      </span>
                    ) : null}
                    {parallel ? (
                      <span className="nw-spine-parallel" title="Параллельные ветки">
                        ⑂
                      </span>
                    ) : null}
                    {total > 0 ? (
                      <span className="nw-spine-fraction" title={`Завершено шагов: ${String(settled)} из ${String(total)}`}>
                        {settled}/{total}
                      </span>
                    ) : null}
                    <span aria-hidden="true" className="nw-spine-chevron">
                      ›
                    </span>
                  </span>
                </button>
                {expanded ? (
                  <div className="nw-spine-body">
                    {phase.timeline?.length ? (
                      <WorkflowTimeline moments={phase.timeline} />
                    ) : phase.steps.length > 0 ? (
                      <PhaseSteps steps={phase.steps} detail={detail} observedAt={observedAt} />
                    ) : (
                      <small className="nw-spine-empty">
                        {phase.state === "pending" ? "Фаза ещё не началась" : "Шагов пока нет"}
                      </small>
                    )}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
      {looseSteps.length > 0 && (
        <section className="nw-loose-steps" aria-label="Шаги вне фаз">
          <h3>{phases.length ? "Шаги вне фаз" : "Шаги"}</h3>
          {looseTimeline?.length ? (
            <WorkflowTimeline moments={looseTimeline} />
          ) : (
            <PhaseSteps steps={looseSteps} detail={detail} observedAt={observedAt} />
          )}
        </section>
      )}
    </div>
  );
}

/** Keep the declared plan above the step history, connected along a horizontal station rail. */
function DetailedTrack({ phases, observedAt }: { phases: ExecutionPhase[]; observedAt?: number | undefined }) {
  const [picked, setPicked] = useState<string>();
  const current = phases.find((p) => p.state === "running" || p.state === "waiting" || p.state === "failed");
  const selected = phases.find((p) => p.id === picked) ?? current ?? phases.find((p) => p.steps.length) ?? phases[0];
  const scrollerRef = useRef<HTMLOListElement>(null);
  const fold = useHorizontalFold(scrollerRef, phases.length);
  return (
    <section className="nw-track nw-track-inspect" data-detail="true" data-orientation="horizontal" aria-label="Ход выполнения">
      <div className="nw-track-shell" data-fade={fold.left.length && fold.right.length ? "both" : fold.left.length ? "left" : fold.right.length ? "right" : undefined}>
        <ol ref={scrollerRef} className="nw-phase-index" aria-label="План фаз">
          {phases.map((p, index) => (
            <li
              key={p.id}
              className="nw-phase"
              data-phase-state={p.state}
              data-activity={p.activity}
              data-rail-ink={index < phases.length - 1 ? railInkTo(phases[index + 1]!.state) : undefined}
            >
              <button
                type="button"
                className="nw-phase-title"
                aria-pressed={p.id === selected?.id}
                onClick={() => setPicked(p.id === picked ? undefined : p.id)}
              >
                <Node phase={p} />
                <span>
                  {p.title}
                  {p.detail && <small>{p.detail}</small>}
                </span>
              </button>
            </li>
          ))}
        </ol>
        <HorizontalLedge side="left" indexes={fold.left} phases={phases} onSelect={fold.scrollToPhase} />
        <HorizontalLedge side="right" indexes={fold.right} phases={phases} onSelect={fold.scrollToPhase} />
      </div>
      {selected && (
        <div className="nw-inspect-panel" data-phase-state={selected.state}>
          {selected.steps.length ? (
            <PhaseSteps steps={selected.steps} observedAt={observedAt} detail />
          ) : (
            <small className="nw-spine-empty">
              {selected.state === "pending" ? "Фаза ещё не началась" : "Шагов пока нет"}
            </small>
          )}
        </div>
      )}
    </section>
  );
}

/** Compact phase columns with branches, for overviews that need the entire plan on one horizontal axis. */
export function HorizontalPhaseTrack({ phases }: { phases: readonly ExecutionPhase[] }) {
  const scrollerRef = useRef<HTMLOListElement>(null);
  const fold = useHorizontalFold(scrollerRef, phases.length);
  const fade =
    fold.left.length && fold.right.length
      ? "both"
      : fold.left.length
        ? "left"
        : fold.right.length
          ? "right"
          : undefined;
  return (
    <div className="nw-track-shell" data-slot="horizontal-phase-track" data-fade={fade}>
      <ol ref={scrollerRef} className="nw-track nw-track-horizontal" data-detail="false" aria-label="Фазы">
        {phases.map((phase, index) => {
          const total = phase.steps.length;
          const settled = settledCount(phase.steps);
          return (
            <li
              className="nw-phase"
              key={phase.id}
              title={phase.detail}
              data-phase-state={phase.state}
              data-activity={phase.activity}
              data-rail-ink={index < phases.length - 1 ? railInkTo(phases[index + 1]!.state) : undefined}
            >
              <div className="nw-phase-title">
                <Node phase={phase} />
                <span className="nw-phase-name">{phase.title}</span>
                {total > 0 ? (
                  <span className="nw-phase-fraction" title={`Завершено шагов: ${String(settled)} из ${String(total)}`}>
                    {settled}/{total}
                  </span>
                ) : null}
              </div>
              <PhaseSteps steps={phase.steps} detail={false} />
            </li>
          );
        })}
      </ol>
      <HorizontalLedge side="left" indexes={fold.left} phases={phases} onSelect={fold.scrollToPhase} />
      <HorizontalLedge side="right" indexes={fold.right} phases={phases} onSelect={fold.scrollToPhase} />
    </div>
  );
}

export function ExecutionTrack({
  phases,
  looseSteps = [],
  looseTimeline,
  detail = false,
  orientation,
  observedAt,
}: {
  looseSteps?: ExecutionStep[];
  looseTimeline?: ExecutionMoment[] | undefined;
  phases: ExecutionPhase[];
  detail?: boolean;
  orientation?: ExecutionTrackOrientation | undefined;
  observedAt?: number | undefined;
}) {
  if (orientation === "vertical") {
    return (
      <VerticalPhaseSpine
        phases={phases}
        looseSteps={looseSteps}
        looseTimeline={looseTimeline}
        detail={detail}
        observedAt={observedAt}
      />
    );
  }
  return (
    <>
      {phases.length > 0 &&
        (detail ? (
          <DetailedTrack phases={phases} observedAt={observedAt} />
        ) : orientation === "horizontal" ? (
          <HorizontalPhaseTrack phases={phases} />
        ) : (
          <ol className="nw-track" data-detail="false" aria-label="Ход выполнения">
            {phases.map((p, index) => (
              <li
                className="nw-phase"
                key={p.id}
                data-phase-state={p.state}
                data-activity={p.activity}
                data-rail-ink={index < phases.length - 1 ? railInkTo(phases[index + 1]!.state) : undefined}
              >
                <div className="nw-phase-title">
                  <Node phase={p} />
                  {p.title}
                </div>
                {p.timeline?.length ? (
                  <WorkflowTimeline moments={p.timeline} />
                ) : (
                  <PhaseSteps steps={p.steps} detail={false} observedAt={observedAt} />
                )}
              </li>
            ))}
          </ol>
        ))}
      {looseSteps.length > 0 && (
        <section className="nw-loose-steps" aria-label="Шаги вне фаз">
          <h3>{phases.length ? "Шаги вне фаз" : "Шаги"}</h3>
          {looseTimeline?.length ? (
            <WorkflowTimeline moments={looseTimeline} />
          ) : (
            <PhaseSteps steps={looseSteps} detail={detail} observedAt={observedAt} />
          )}
        </section>
      )}
    </>
  );
}
