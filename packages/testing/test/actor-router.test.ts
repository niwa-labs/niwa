// The hybrid router: each role of one scenario is bound independently to a code actor or a live
// HarnessBinding, and every call, reading and transcript is dispatched to its role's side.

import { afterEach, expect, test } from "bun:test";
import { z } from "zod";

import { actionName } from "@niwa-labs/core";
import { history } from "@niwa-labs/history";
import { createNiwa } from "@niwa-labs/host";
import type { Host } from "@niwa-labs/host";
import { messages } from "@niwa-labs/messages";
import { requests } from "@niwa-labs/requests";
import { sessions } from "@niwa-labs/sessions";
import { tasks } from "@niwa-labs/tasks";
import { timers } from "@niwa-labs/timer";
import { LocatorSchema, harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import type { HarnessBinding, SessionId, SessionReading, SessionRecord } from "@niwa-labs/harness";

import { hybridHarnessRouter } from "../src/actor.ts";
import type { ActorTurnContext } from "../src/actor.ts";
import { eventually, fakeHarness, openBoxes, tempHome, testClock } from "../src/index.ts";

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

const LONG_TIMING = { pollMs: 5_000, pauseMs: 600_000, endMs: 1_200_000 };

const locator = (text: string) => LocatorSchema.parse(text);

const LIVE_ID = sessionId(harnessId("live-reviewer"), "session-1");
const LIVE_RECORDS: SessionRecord[] = [
  { kind: "user", text: "live question", locator: locator("live-1"), incomplete: false },
  { kind: "assistant", text: "live answer", locator: locator("live-2"), incomplete: false },
];

/** A live binding over the fake control side, with a reading side of its own. */
function liveBinding(): { binding: HarnessBinding; live: ReturnType<typeof fakeHarness>; readHarnesses: string[] } {
  const live = fakeHarness({ id: "live-reviewer", answer: { answer: "ok" } });
  const readHarnesses: string[] = [];
  const reading: SessionReading = {
    async *list() {
      yield { id: LIVE_ID, title: "live transcript", cwd: "/work/live" };
    },
    async *read(id) {
      readHarnesses.push(id.harness);
      yield* LIVE_RECORDS;
    },
    raw: async () => undefined,
    rawSchema: z.unknown(),
    coverage: async () => ({ status: "not-scanned" }),
  };
  const binding: HarnessBinding = {
    ...live.binding,
    instance: {
      ...live.binding.instance,
      kind: harnessKind("live-kind"),
      machine: machineId("local"),
      sides: { ...live.binding.instance.sides, reading: { list: true, read: true, watch: false } },
    },
    reading,
  };
  return { binding, live, readHarnesses };
}

async function host(harnesses: readonly HarnessBinding[]): Promise<Host> {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  niwa.use(
    messages(),
    requests(),
    tasks(),
    timers([]),
    sessions({ harnesses, niwaMcp: { command: "true", args: [] }, sandbox: openBoxes() }),
    history({ harnesses, timing: LONG_TIMING }),
  );
  await niwa.serve();
  let closed = false;
  open.push(async () => {
    if (closed) return;
    closed = true;
    await niwa.close();
    await home.cleanup();
  });
  return niwa;
}

const call = <O>(niwa: Host, name: string, input: unknown): Promise<O> =>
  niwa.call(actionName(name), input) as Promise<O>;

test("hybridHarnessRouter routes a code actor role and a live binding role independently", async () => {
  const clock = testClock(30_000);
  const live = liveBinding();
  const workerPrompts: string[] = [];
  const workerActor = (ctx: ActorTurnContext): { text: string } => {
    workerPrompts.push(ctx.promptText);
    return { text: `worker:${ctx.role}:${ctx.promptText}:${String(ctx.turnIndex)}` };
  };
  const router = hybridHarnessRouter({
    clock,
    roles: {
      worker: { actor: workerActor, skills: ["routing"] },
      reviewer: live.binding,
    },
  });

  // Each role has its own installation id; a live binding under another id is adapted, not changed.
  expect(router.bindings.map((binding) => binding.instance.id)).toEqual(["worker", "reviewer"]);
  expect(router.roles.worker!.instance.id).toBe("worker");
  expect(router.roles.reviewer!.instance.id).toBe("reviewer");
  expect(live.binding.instance.id).toBe("live-reviewer");
  expect(router.actors.worker?.role).toBe("worker");
  expect(router.actors.reviewer).toBeUndefined();
  expect(router.instanceOf("worker").kind).toBe("actor-kind");
  expect(router.instanceOf("reviewer").id).toBe("reviewer");
  expect(router.controlOf("worker")).toBe(router.roles.worker!.control);
  expect(router.readingOf("reviewer")).toBe(router.roles.reviewer!.reading);
  expect(() => router.bindingOf("missing")).toThrow(/unknown hybrid role "missing"/);

  const niwa = await host(router.bindings);

  // The worker role runs the code actor on the test clock and reads its transcript through history.
  const worker = await call<{ session: string; ref: string }>(niwa, "session.start", {
    harness: "worker",
    prompt: "worker task",
  });
  expect(worker.ref).toBe("worker worker-session-1");
  await eventually(async () => {
    const read = await call<{ records: Array<{ kind: string; text?: string }> }>(niwa, "history.read", {
      session: { harness: "worker", native: "worker-session-1" },
      mode: "full",
      locators: "all",
    });
    return read.records.some((record) => record.kind === "assistant" && record.text === "worker:worker:worker task:1");
  });
  expect(workerPrompts).toEqual(["worker task"]);

  // The reviewer role runs the live binding under its role id.
  const reviewer = await call<{ session: string; ref: string }>(niwa, "session.start", {
    harness: "reviewer",
    prompt: "review task",
  });
  expect(reviewer.ref).toBe("reviewer session-1");
  expect(live.live.control.started).toEqual(["review task"]);

  // Calls sent to each role reach only its own backend.
  await call(niwa, "session.send", { session: worker.session, message: "worker step" });
  await eventually(async () => {
    const read = await call<{ records: Array<{ kind: string; text?: string }> }>(niwa, "history.read", {
      session: { harness: "worker", native: "worker-session-1" },
      mode: "full",
      locators: "all",
    });
    return read.records.some((record) => record.kind === "assistant" && record.text === "worker:worker:worker step:2");
  });
  expect(workerPrompts).toEqual(["worker task", "worker step"]);

  const reviewerSession: SessionId = sessionId(harnessId("reviewer"), "session-1");
  expect(await router.controlOf("reviewer").send(reviewerSession, "review step")).toMatchObject({ status: "started" });
  expect(live.live.control.sent).toEqual(["review step"]);
  expect(await router.controlOf("reviewer").state(reviewerSession)).toBe("idle");

  // Listings and reads of both roles come through the router's own binding ids.
  const historyList = await call<{ sessions: Array<{ session: SessionId; title?: string }> }>(niwa, "history.list", {});
  expect(historyList.sessions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ session: { harness: "worker", native: "worker-session-1" } }),
      expect.objectContaining({ session: { harness: "reviewer", native: "session-1" }, title: "live transcript" }),
    ]),
  );
  const liveRead = await call<{ records: Array<{ kind: string; text?: string }> }>(niwa, "history.read", {
    session: reviewerSession,
    mode: "full",
    locators: "all",
  });
  expect(liveRead.records.map((record) => record.text)).toEqual(["live question", "live answer"]);
  expect(live.readHarnesses.length).toBeGreaterThan(0);
  expect(live.readHarnesses.every((name) => name === "live-reviewer")).toBe(true);

  // The live role's session is managed by the host under its role id too.
  const sessionsList = await call<{ sessions: Array<{ ref: string }> }>(niwa, "session.list", {});
  expect(sessionsList.sessions.map((entry) => entry.ref).sort()).toEqual([
    "reviewer session-1",
    "worker worker-session-1",
  ]);

  await router.dispose();
  expect(await router.controlOf("worker").state(sessionId(harnessId("worker"), "worker-session-1"))).toBe("unknown");
});

test("hybridHarnessRouter takes actor functions and live wrappers, and refuses malformed roles", async () => {
  const live = liveBinding();
  const router = hybridHarnessRouter({
    roles: {
      coder: (ctx) => ({ text: `coder ${ctx.role}` }),
      reviewer: { live: live.binding },
      planner: { binding: live.binding },
    },
  });
  expect(router.bindings.map((binding) => binding.instance.id)).toEqual(["coder", "reviewer", "planner"]);
  expect(router.bindingOf("reviewer").instance.id).toBe("reviewer");
  expect(router.bindingOf("planner").instance.id).toBe("planner");
  expect(Object.keys(router.actors)).toEqual(["coder"]);
  expect(live.binding.instance.id).toBe("live-reviewer");

  // A role's adapted binding routes readings and session ids back through its own id.
  const reviewerId = sessionId(harnessId("reviewer"), "session-1");
  const plannerId = sessionId(harnessId("planner"), "session-1");
  for (const [role, id] of [["reviewer", reviewerId], ["planner", plannerId]] as const) {
    const reading = router.readingOf(role);
    const infos: SessionId[] = [];
    for await (const info of reading.list()) infos.push(info.id);
    expect(infos).toEqual([sessionId(harnessId(role), "session-1")]);
    const records: SessionRecord[] = [];
    for await (const record of reading.read(id)) records.push(record);
    expect(records.map((record) => record.kind)).toEqual(["user", "assistant"]);
  }
  expect(live.readHarnesses).toEqual(["live-reviewer", "live-reviewer"]);

  expect(() => hybridHarnessRouter({ roles: {} })).toThrow(/at least one role/);
  expect(() =>
    hybridHarnessRouter({ roles: { "bad role": (ctx) => ({ text: ctx.role }) } }),
  ).toThrow();
  expect(() => hybridHarnessRouter({ roles: { broken: {} as never } })).toThrow(/neither an actor function/);
  await router.dispose();
});
