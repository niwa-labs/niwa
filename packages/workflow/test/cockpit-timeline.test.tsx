import { expect, test } from "bun:test";
import { recordId, seq, type JournalReader, type RecordTypeName, type StoredRecord } from "@niwa-labs/core";
import { SessionEnded, SessionStarted } from "@niwa-labs/sessions/records";
import { formatTarget, NiwaProvider, type NavigationController, type NiwaClient, type Target } from "@niwa-labs/ui";
import { renderToStaticMarkup } from "react-dom/server";

import { workflowInspect } from "../src/actions.ts";
import { inspectRun } from "../src/inspect.ts";
import {
  PhaseEntered,
  RunFinished,
  RunId,
  RunRequested,
  RunStarted,
  StepPhase,
  StepSettled,
  StepStarted,
  type StepResource,
} from "../src/records.ts";
import { RunDetailView } from "../src/ui/run.tsx";
import { workflowStepLabel, workflowTimeline } from "../src/ui/timeline.ts";
import { RunTrack } from "../src/ui/track.tsx";

function tower() {
  const run = RunId.parse("run-bd11d2");
  const invocation = "workflow/tower";
  const records: StoredRecord[] = [];
  const journal: JournalReader = {
    get: (id) => records.find((row) => row.id === id),
    find: ({ type, field, equals, after = 0 }) =>
      records.filter(
        (row) =>
          row.type === type &&
          row.seq > after &&
          (field === undefined || (row.data as Record<string, unknown>)[field] === equals),
      ),
    since: (from, types) =>
      records.filter((row) => row.seq > from && (types === undefined || types.includes(row.type))),
    last: () => seq(records.length),
    query: () => {
      throw new Error("Unexpected query");
    },
    tail: () => {
      throw new Error("Unexpected tail");
    },
  };
  function add(type: RecordTypeName, data: Record<string, unknown>, identifier = String(records.length)) {
    const id = recordId(identifier);
    records.push({
      id,
      type,
      data: { invocation, ...data },
      seq: seq(records.length + 1),
      cause: null,
      root: id,
      actor: { kind: "handler", handler: "workflow/run", invocation },
      at: 1_700_000_000_000 + 1000 * records.length,
      schema: 1,
      stream: "main",
    } as StoredRecord);
  }
  const phase = "Предварительное исследование";
  const origin = { run, file: "tower.ts", args: {}, label: "Tower prestudy", phases: [{ title: phase }] };
  add(RunRequested.name, origin);
  add(RunStarted.name, origin);
  add(PhaseEntered.name, { run, phase, branch: "" });

  let settledSeq = 0;
  function intent(
    key: string,
    action: string,
    input: unknown,
    extra: { branch?: string; phase?: string; resource?: StepResource } = {},
  ) {
    const id = invocation + "/step/" + key;
    const operationId = invocation + "/" + key;
    add(
      StepStarted.name,
      {
        run,
        key,
        attempt: 1,
        action,
        input,
        inputHash: "h-" + key,
        operationId,
        ...extra,
      },
      id + "/intent",
    );
    return {
      emit: (type: RecordTypeName, value: Record<string, unknown>) => add(type, value, operationId + "/emit/1"),
      finish: (value: unknown, status: "completed" | "failed" = "completed", resource?: StepResource) =>
        add(
          StepSettled.name,
          {
            run,
            key,
            attempt: 1,
            settledSeq: ++settledSeq,
            outcome: status === "completed" ? { status: "completed", value } : { status: "failed", error: "failed" },
            ...(resource === undefined ? {} : { resource }),
          },
          id + "/outcome",
        ),
    };
  }
  function call(label: string, action: string, input: unknown = {}, branch = "") {
    const key = branch + "label:" + label;
    add(StepPhase.name, { run, phase, key });
    return intent(key, action, input, { ...(branch ? { branch } : {}), phase });
  }
  function open(topic: string, id: string, box?: false) {
    const ref = "codex-sol fake-" + id;
    const launch = call(topic, "session.start.codex-sol");
    add(SessionStarted.name, { run, id, session: ref, ...(box === false ? { box } : {}) });
    launch.finish({ session: id, ref }, "completed", { kind: "session", id, ref });
    return { id, ref, topic };
  }
  function send({ topic, id }: ReturnType<typeof open>, label = topic + "-send") {
    call(label, "session.turn-send", { session: id, prompt: "Исследуй " + topic }).finish({
      receipt: { status: "started", turn: 1 },
      handle: { session: id, turn: 1, operation: "delivery" },
    });
  }
  function wait({ topic, ref }: ReturnType<typeof open>) {
    return call(topic + "-wait", "session.turn-wait", { session: ref, operation: "delivery", turn: 1 });
  }
  function close({ topic, ref, id }: ReturnType<typeof open>) {
    const step = call(topic + "-close", "session.end", { session: id, reason: "finished" });
    step.emit(SessionEnded.name, { session: ref });
    step.finish({ ended: true });
  }

  const missions = open("missions", "s-a795ed");
  send(missions);
  const missionsWait = wait(missions);
  const limits = open("limits", "s-d550d1", false);
  send(limits);
  const limitsWait = wait(limits);
  call("limits-send", "niwa.now", {}, "p1.2.").finish(42);
  missionsWait.finish({ status: "completed", value: "Answer" });
  close(missions);
  const primitives = open("niwa-primitives", "s-03a28c");
  send(primitives);
  limitsWait.finish({ status: "timed-out" });
  call("Проверка-лимитов", "session.turn-wait", { session: limits.id, operation: "delivery" }).finish(
    undefined,
    "failed",
  );
  close(limits);
  wait(primitives).finish({ status: "completed", value: { checked: true } });
  close(primitives);
  add(RunFinished.name, { run, outcome: { status: "done", result: null } });
  return workflowInspect.output.parse(inspectRun(journal, run, undefined, { limit: 100 }));
}

function stubClient(): NiwaClient {
  return {
    viewer: async () => ({
      principal: { kind: "owner", id: "owner" },
      audience: "owner",
      isOwner: true,
      capabilities: [],
    }),
    call: (async () => ({})) as NiwaClient["call"],
    read: async () => ({ items: [] }),
    on: () => () => {},
    state: {
      get: async () => null,
      set: async (key) => ({ key, version: "1" }),
      delete: async () => ({ deleted: true }),
      list: async () => ({ items: [] }),
      on: () => () => {},
    },
    files: {
      list: async () => ({ items: [] }),
      upload: async (name) => ({ name, size: 0 }),
      read: async () => ({ data: new Uint8Array(), size: 0 }),
      delete: async () => ({ deleted: true }),
    },
    workflows: {
      start: async () => ({ runId: "run-1" }),
      inspect: async () => ({}),
    },
    sessions: {
      start: async () => ({ sessionId: "s-1" }),
      send: async () => ({}),
      read: async () => ({ items: [] }),
      stream: () => () => {},
    },
    requests: {
      open: async () => ({ items: [] }),
      review: async () => {},
    },
    ui: {
      theme: () => ({ mode: "dark", resolved: "dark" }),
      onTheme: () => () => {},
      navigate: () => {},
      discuss: () => {},
    },
    report: async () => {},
  };
}

const nav: NavigationController = {
  current: null,
  href: (to: Target | string) => (typeof to === "string" ? to : formatTarget(to)),
  navigate: () => {},
  back: () => {},
};

test("Tower phases order lifecycle and receipt events across overlaps and preserve general actions", () => {
  const inspected = tower();
  const [moments] = workflowTimeline(inspected);
  expect(
    moments!.map(({ step, session, topic, boundary }) => [
      session?.id,
      boundary ?? (step && workflowStepLabel(step, topic)),
    ]),
  ).toEqual([
    ["s-a795ed", "start"],
    ["s-a795ed", "Поручение отправлено"],
    ["s-d550d1", "start"],
    ["s-d550d1", "Поручение отправлено"],
    [undefined, "limits-send"],
    ["s-a795ed", "Ответ получен"],
    ["s-a795ed", "end"],
    ["s-03a28c", "start"],
    ["s-03a28c", "Поручение отправлено"],
    ["s-d550d1", "Время ожидания истекло"],
    ["s-d550d1", "Проверка-лимитов · Ожидание ответа · ошибка"],
    ["s-d550d1", "end"],
    ["s-03a28c", "Ответ получен"],
    ["s-03a28c", "end"],
  ]);
  const waited = (inspected.steps ?? []).find((step) => step.label === "missions-wait")!;
  expect(workflowStepLabel({ ...waited, sessionResult: undefined }, "missions")).toBe(
    "Результат ожидания не подтверждён",
  );
  expect(workflowStepLabel({ ...waited, status: "unknown", historical: true }, "missions")).toBe(
    "Ожидание ответа · исход неизвестен",
  );
  expect(workflowStepLabel({ ...waited, status: "cancelled" }, "missions")).toBe("Ожидание ответа · отменено");
});

test("Tower keeps agent links on RunTrack and its chronological axis in pane RunDetailView", () => {
  const inspection = tower();
  inspection.sessions![0]!.boxed = true;
  inspection.diagnosis!.uncertainEffects!.push({
    key: "publish",
    action: "fixture.publish",
    operation: "operation",
    record: "effect/evidence",
    reason: "unknown",
  });
  expect(inspection.sessions!.find((session) => session.id === "s-d550d1")?.boxed).toBe(false);
  expect(inspection.sessions!.find((session) => session.id === "s-03a28c")?.boxed).toBeUndefined();

  const render = (view: React.ReactNode) =>
    renderToStaticMarkup(
      <NiwaProvider client={stubClient()} navigation={nav}>
        {view}
      </NiwaProvider>,
    );

  const desk = render(
    <RunTrack
      entry={{
        run: inspection.run,
        name: "Tower prestudy",
        state: "paused",
        requestedAt: inspection.origin!.requestedAt,
        about: "done",
        requests: 0,
      }}
      waiting={false}
      initialInspection={inspection}
    />,
  );
  expect(desk).toContain('class="nw-track nw-track-horizontal"');
  expect(desk).not.toContain('class="nw-timeline"');
  expect(desk).toContain('href="niwa://entity/session/s-a795ed"');

  const markup = render(<RunDetailView run={inspection.run} layout="pane" initialInspection={inspection} />);
  expect(markup).toContain('aria-label="Диагностика запуска"');
  expect(markup).toContain("Действия с неопределённым эффектом (1)");
  expect(markup).toContain('href="niwa://screen/host.journal?record=effect%2Fevidence"');
  expect(markup.match(/class="nw-timeline"/g)).toHaveLength(1);
  expect(markup.match(/data-boundary="start"/g)).toHaveLength(3);
  expect(markup.match(/data-boundary="end"/g)).toHaveLength(3);
  expect(desk.match(/data-slot="workflow-agent-marker" data-mode="boxed"/g)).toHaveLength(1);
  expect(markup.match(/data-slot="workflow-agent-marker"/g)).toHaveLength(3);
  expect(markup.match(/data-slot="workflow-agent-marker" data-mode="boxed"/g)).toHaveLength(1);
  for (const view of [desk, markup]) {
    expect(view).toContain('aria-label="Агент · без песочницы"');
    expect(view).toContain('aria-label="Агент · нет данных об изоляции"');
  }
  const shortly = markup.match(/<li[^>]*><time[^>]*>[^<]+<\/time>(?:(?!<li).)*Поручение отправлено/);
  expect(shortly?.[0]).toContain('data-track-kind="session"');
  expect(shortly?.[0]).not.toContain('data-slot="workflow-agent-marker"');
  expect(markup.match(/Поручение отправлено/g)).toHaveLength(3);
  expect(markup.match(/Ответ получен/g)).toHaveLength(2);
  expect(markup.match(/Сессия закрыта/g)).toHaveLength(3);
  expect(markup).toContain('href="niwa://entity/session/s-a795ed"');
  expect(markup).toContain('href="niwa://screen/host.journal?record=workflow%2Ftower%2Fstep%2Flabel%3Amissions-send%2Fintent"');
  expect(markup).toContain('title="session.turn-send · label:missions-send');
  expect(markup).not.toContain(">missions-send<");
  const general = markup.match(/<li class="nw-moment"><time.*?limits-send<\/a>/);
  expect(general?.[0]).toContain('nw-moment-axis" data-mark="true"');
  expect(general?.[0]).toContain('data-track-kind="workflow"');
  expect(general?.[0]?.match(/data-before="true" data-after="true"/g)).toHaveLength(2);
});
