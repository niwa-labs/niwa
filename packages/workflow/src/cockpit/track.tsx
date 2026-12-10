import { useState } from "react";
import { runSummary } from "./run-summary.ts";
import { EntityLink, PageLink, useCall, useViewer } from "@niwa-labs/cockpit-sdk";
import {
  ActivityLabel,
  stepPause, StepPauseLabel,
  DataValue,
  ExecutionTrack, HorizontalPhaseTrack, WorkflowAgentMarker,
  type Activity,
  type ExecutionMoment,
  type ExecutionPhase,
  type ExecutionStep,
  type ExecutionTrackOrientation,
} from "@niwa-labs/ui-kit";
import { timerList, type TimerEntity } from "@niwa-labs/timer/records";
import { workflowInspect, type RunEntry, type WorkflowInspection as Inspection, type WorkflowStep as Step } from "../actions.ts";
import type { InspectedSession, RunStatusCore } from "../contracts.ts";
import { catalogueEvents } from "./catalogue-actions.ts";
import { partitionInspectionSteps, phaseState, stepState } from "./plan.ts";
import { workflowStepLabel, workflowTimeline, type Moment } from "./timeline.ts";
import { useWorkflowInspection } from "./use-inspection.ts";

function kindOf(s: Step): ExecutionStep["kind"] {
  if (s.session || s.action.startsWith("session.start") || s.action === "session.ask") return "agent";
  if (s.action === "request.ask") return "question";
  if (s.waitEvent?.startsWith("timer.")) return "timer";
  if (s.waitEvent || ["niwa.wait", "workflow.script.wait"].includes(s.action)) return "wait";
  return "action";
}

function runActivity(status: RunStatusCore, open: Step[]): Activity | undefined {
  if (status.state === "finished") return undefined;
  if (status.manualPause) return "paused";
  if ((status.requests?.length ?? 0) > 0) return "human";
  if (status.state === "paused") return "paused";
  if (open.length && open.every((s) => ["wait", "timer"].includes(kindOf(s)))) return "timer";
  return open.length ? "working" : "starting";
}

type Timers = TimerEntity[];
function useRunTimers(open: readonly Step[]): Timers {
  const viewer = useViewer();
  const schedules = useCall(
    timerList,
    { limit: 100 },
    { enabled: viewer.can(timerList) && open.some((s) => s.timerName !== undefined), refreshOn: { types: ["timer.*"] } },
  );
  return schedules.data?.timers ?? [];
}

function executionStep(
  s: Step,
  status: RunStatusCore,
  timers: Timers,
  answerStep: Step | undefined,
  sessions: readonly InspectedSession[],
  moment?: Moment,
): ExecutionStep {
  const kind = kindOf(s);
  const live =
    status.state === "running" && !status.manualPause && s.status === "running" && !s.historical && !s.endedAt;
  const activity = live
    ? ({ agent: "working", action: "working", timer: "timer", question: "human", wait: undefined } as const)[kind]
    : undefined;
  const label = moment
    ? moment.boundary === "start"
      ? "Сессия открыта"
      : workflowStepLabel(s, moment.topic, moment.boundary === "end")
    : s.label === s.action && kind === "question"
      ? "Ответ владельца"
      : s.label || s.action;
  let title = (
    <span title={moment && [s.action, s.key, s.id].join(" · ")}>
      <PageLink to={"/journal?record=" + encodeURIComponent(s.id)}>
        {label}
        {moment?.session && <span className="sr-only"> · {moment.topic ?? moment.session.id}</span>}
      </PageLink>
      {moment && s.historical && <small>Предыдущая попытка</small>}
      {moment && !moment.session && s.session && (
        <>
          {" "}
          · <EntityLink entity={{ kind: "session", id: s.session }} short />
        </>
      )}
    </span>
  );
  const session = s.session && !moment ? sessions.find((row) => row.id === s.session) : undefined;
  if (s.session && !moment) title = <EntityLink entity={{ kind: "session", id: s.session }} label={label} />;
  const openRequests = status.requests ?? [];
  if (s.id === answerStep?.id && openRequests[0] !== undefined) {
    title = <PageLink to={"/requests/" + encodeURIComponent(openRequests[0])}>Ответить · {label}</PageLink>;
  }
  const scheduled =
    !live || s.timerName === undefined
      ? []
      : timers.flatMap((t) => ((!s.timerName || s.timerName === t.name) && t.nextDue !== null ? [t.nextDue] : []));
  const due = Math.min(s.dueAt ? Date.parse(s.dueAt) : Infinity, ...scheduled);
  return {
    id: s.id,
    title,
    kind,
    state: stepState(s),
    activity,
    detail: moment?.session && s.prompt ? "Поручение сценария · " + s.prompt : s.prompt,
    branch: s.branch,
    start: Date.parse(s.startedAt),
    end: s.endedAt ? Date.parse(s.endedAt) : undefined,
    due: Number.isFinite(due) ? due : undefined,
    boxed: session?.boxed,
  };
}

function WorkflowAgentLink({ session, topic }: { session: NonNullable<Moment["session"]>; topic?: string | undefined }) {
  return (
    <PageLink to={"/sessions/" + encodeURIComponent(session.id)}>
      {topic ?? "Сессия"} · {session.ref.split(" ", 1)[0]}
    </PageLink>
  );
}

function SessionHeading({ moment }: { moment: Moment & { session: NonNullable<Moment["session"]> } }) {
  const { session, topic, boundary } = moment;
  return (
    <div className="nw-session-heading">
      <WorkflowAgentMarker boxed={session.boxed} />
      <h4>
        <WorkflowAgentLink session={session} topic={topic} />
      </h4>
      {boundary === "start" && !moment.step && <span className="nw-session-event">Сессия открыта</span>}
    </div>
  );
}

function describeRun(status: RunStatusCore, activity: Activity | undefined, open: Step[]) {
  if (status.outcome?.status === "failed") return status.outcome.error.message;
  if (status.outcome?.status === "cancelled") return "Остановлен";
  if (status.outcome?.status === "superseded") return "Заменён ревизией · " + status.outcome.by;
  if (status.state === "finished") return "Выполнение окончено";
  if (status.reason) return status.reason;
  if (activity === "human") return "Ждёт ответа владельца";
  if (activity === "timer") return open.some((s) => kindOf(s) === "timer") ? "Ждёт таймер" : "Ждёт события";
  if (activity === "paused") return "На паузе";
  return status.waiting ?? "Запуск выполняется";
}

function OrientationToggle({
  value,
  onChange,
}: {
  value: ExecutionTrackOrientation;
  onChange: (next: ExecutionTrackOrientation) => void;
}) {
  return (
    <div className="nw-track-toolbar">
      <div className="nw-orientation-switch" role="group" aria-label="Вид графа фаз">
        <button type="button" aria-pressed={value === "horizontal"} onClick={() => onChange("horizontal")}>
          <svg aria-hidden="true" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <circle cx="3" cy="8" r="1.75" />
            <circle cx="8" cy="8" r="1.75" />
            <circle cx="13" cy="8" r="1.75" />
            <path d="M4.75 8h1.5M9.75 8h1.5" />
          </svg>
          Горизонтально
        </button>
        <button type="button" aria-pressed={value === "vertical"} onClick={() => onChange("vertical")}>
          <svg aria-hidden="true" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <circle cx="5" cy="3" r="1.75" />
            <circle cx="5" cy="8" r="1.75" />
            <circle cx="5" cy="13" r="1.75" />
            <path d="M5 4.75v1.5M5 9.75v1.5M9 3h4M9 8h4M9 13h3" />
          </svg>
          Вертикально
        </button>
      </div>
    </div>
  );
}

export function InspectedTrack({
  inspection,
  detail = false,
  chronological = false,
  defaultOrientation,
}: {
  inspection: Inspection;
  detail?: boolean;
  chronological?: boolean;
  defaultOrientation?: ExecutionTrackOrientation | undefined;
}) {
  const [orientation, setOrientation] = useState<ExecutionTrackOrientation>(
    () => defaultOrientation ?? (chronological ? "vertical" : "horizontal"),
  );
  const status: RunStatusCore = inspection.status ?? { state: "running" };
  const sessions = inspection.sessions ?? [];
  const { phases: groupedPhases, looseSteps: rawLooseSteps } = partitionInspectionSteps(inspection);
  const all = inspection.steps ?? [];
  const open = all.filter((s) => !s.historical && !s.endedAt && s.status === "running");
  const timers = useRunTimers(open);
  const activity = runActivity(status, open);
  const questions = open.filter((step) => kindOf(step) === "question");
  const openRequests = status.requests ?? [];
  const answerStep =
    status.state === "running" && !status.manualPause && openRequests.length === 1 && questions.length === 1
      ? questions[0]
      : undefined;
  const timeline = chronological ? workflowTimeline(inspection) : undefined;
  const timelines = timeline?.map((moments) =>
    moments.map((moment): ExecutionMoment => {
      const { boundary, session, step } = moment;
      return {
        id: step?.id ?? session?.id + "/" + boundary,
        at: moment.at,
        session: session && { id: session.id, boundary },
        step: step && executionStep(step, status, timers, answerStep, sessions, moment),
        heading:
          session &&
          boundary &&
          (boundary !== "end" ? (
            <SessionHeading moment={{ ...moment, session }} />
          ) : (
            !step && <PageLink to={"/journal?record=" + encodeURIComponent(session.end!.record)}>Сессия закрыта</PageLink>
          )),
      };
    }),
  );
  const phases: ExecutionPhase[] = groupedPhases.map(({ phase: p, steps: phaseSteps }, index) => {
    const active = open.filter((s) => s.phase === p.title);
    return {
      id: p.title,
      title: p.title,
      detail: p.detail,
      state: phaseState(p, status),
      activity: p.state === "current" ? runActivity(status, active) : undefined,
      steps: phaseSteps.map((s) => executionStep(s, status, timers, answerStep, sessions)),
      timeline: timelines?.[index],
    };
  });
  const looseSteps = rawLooseSteps.map((s) => executionStep(s, status, timers, answerStep, sessions));
  const pause = status.state === "paused" && !status.manualPause ? stepPause(status.reason) : undefined;
  const pausedStep = pause ? all.findLast((s) => !s.historical && s.key === pause.key) : undefined;
  const pausedMoment = pausedStep && timeline?.flat().find(({ step }) => step === pausedStep);
  const pauseLabel = pausedStep && (chronological ? workflowStepLabel(pausedStep, pausedMoment?.topic) : pausedStep.label);
  const why = describeRun(status, activity, open);
  return (
    <>
      {phases.length > 0 && <OrientationToggle value={orientation} onChange={setOrientation} />}
      {phases.length || looseSteps.length ? (
        <ExecutionTrack
          phases={phases}
          looseSteps={looseSteps}
          looseTimeline={timelines?.at(-1)}
          detail={detail}
          orientation={orientation}
          observedAt={inspection.observedAt ? Date.parse(inspection.observedAt) : undefined}
        />
      ) : (
        <p>{status.state === "finished" ? "Фазы не записаны" : "Ожидает первого шага"}</p>
      )}
      {!answerStep && (
        <p className="nw-run-status">
          {openRequests.length ? (
            <PageLink to={openRequests.length === 1 ? "/requests/" + encodeURIComponent(openRequests[0]!) : "/requests"}>
              Ждут ответа · {openRequests.length}
            </PageLink>
          ) : pause ? (
            <StepPauseLabel pause={pause} label={pauseLabel ?? pause.label} />
          ) : (
            <ActivityLabel activity={activity}>{why}</ActivityLabel>
          )}
        </p>
      )}
      {!detail &&
        status.outcome?.status === "done" &&
        (status.outcome.result != null || (status.outcome.truncated === true && status.outcome.resultPreview !== undefined)) && (
        <details className="nw-run-result">
          <summary>Результат запуска</summary>
          {status.outcome.result != null ? (
            <DataValue value={status.outcome.result} />
          ) : (
            <pre data-slot="run-result-preview" className="overflow-x-auto whitespace-pre-wrap wrap-anywhere text-xs">
              {status.outcome.resultPreview}
            </pre>
          )}
        </details>
      )}
    </>
  );
}

function previewSteps(moments: readonly Moment[], data: Inspection, timers: Timers): ExecutionStep[] {
  const status: RunStatusCore = data.status ?? { state: "running" };
  const sessions = data.sessions ?? [];
  const agents = new Map<string, ExecutionStep>();
  const actions: ExecutionStep[] = [];
  for (const moment of moments) {
    const { session, step, topic } = moment;
    if (session) {
      if (!step && agents.has(session.id)) continue;
      const item = step && executionStep(step, status, timers, undefined, sessions, moment);
      if (agents.get(session.id)?.activity && !item?.activity) continue;
      agents.set(session.id, {
        id: session.id,
        title: <WorkflowAgentLink session={session} topic={topic} />,
        boxed: session.boxed,
        kind: "agent",
        state: item ? item.state : session.end ? "done" : "pending",
        activity: item ? item.activity : undefined,
        start: Date.parse(session.startedAt),
      });
    } else if (step && !step.historical) {
      actions.push(executionStep(step, status, timers, undefined, sessions, moment));
    }
  }
  return [...agents.values(), ...actions].sort((a, b) => a.start - b.start);
}

export function RunTrack({ entry, waiting }: { entry: RunEntry; waiting: boolean }) {
  const viewer = useViewer();
  const finished = entry.state === "finished";
  // Avoid N+1 `workflow.inspect` calls on finished runs: `RunEntry` already carries phases and summary.
  const inspection = useWorkflowInspection(entry.run, {
    enabled: !finished && viewer.can(workflowInspect),
    refreshOn: catalogueEvents,
  });
  const data = finished ? undefined : inspection.data;
  const status = data?.status;
  const open = data ? (data.steps ?? []).filter((s) => !s.historical && !s.endedAt && s.status === "running") : [];
  const timers = useRunTimers(open);
  const requests = entry.requests ?? 0;
  const activity = finished
    ? undefined
    : status
      ? runActivity(status, open)
      : requests > 0
        ? "human"
        : entry.state === "paused"
          ? "paused"
          : waiting
            ? "timer"
            : entry.state === "running"
              ? "starting"
              : undefined;
  const byPhase = new Map<string, ExecutionStep[]>();
  const timelines = data && workflowTimeline(data);
  if (data && timelines) {
    (data.phases ?? []).forEach((phase, index) => {
      byPhase.set(phase.title, previewSteps(timelines[index] ?? [], data, timers));
    });
  }
  const sourcePhases = entry.phases ?? data?.phases ?? [];
  const phases: ExecutionPhase[] = sourcePhases.map((phase) => ({
    id: phase.title,
    title: phase.title,
    detail: "detail" in phase && typeof phase.detail === "string" ? phase.detail : undefined,
    state:
      phase.state === "done"
        ? "done"
        : phase.state === "ahead"
          ? "pending"
          : entry.state === "running"
            ? "running"
            : entry.state === "paused"
              ? "waiting"
              : "stopped",
    activity: phase.state === "current" ? activity : undefined,
    steps: byPhase.get(phase.title) ?? [],
  }));
  const loose = data && timelines ? previewSteps(timelines.at(-1) ?? [], data, timers) : [];
  if (loose.length) phases.push({ id: "", title: phases.length ? "Шаги вне фаз" : "Шаги", state: "unknown", steps: loose });
  const request = status?.requests;
  const requestAddress = request?.length === 1 ? "/requests/" + encodeURIComponent(request[0]!) : "/requests";
  return (
    <>
      {phases.length > 0 && <HorizontalPhaseTrack phases={phases} />}
      <div className="desk-tools">
        <ActivityLabel activity={activity}>
          {!finished && requests > 0 ? (
            <PageLink to={requestAddress}>Ждут ответа · {requests}</PageLink>
          ) : (
            runSummary(entry)
          )}
        </ActivityLabel>
      </div>
    </>
  );
}
