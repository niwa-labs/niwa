// `session.ask` called directly (from MCP, a CLI, a test) on a harness that cannot answer natively.
//
// A call outside an invocation has nothing to suspend, so the request the question is does not
// wait by itself. The ask waits for the answer in this process: it returns the value once the
// session answers, and fails the way a durable wait fails when the request is cancelled.

import { afterEach, expect, test } from "bun:test";

import { owner } from "@niwa-labs/core";
import type { ActionName } from "@niwa-labs/core";
import { harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import type {
  AskAnswer,
  AskOptions,
  DeliveryReceipt,
  Harness,
  LifeEvent,
  SessionControl,
  SessionId,
  SessionState,
  StartedSession,
} from "@niwa-labs/harness";
import { createNiwa, eventually, requests, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import { SUBMIT_ANSWER_ACTION, sessions } from "../src/index.ts";

const HARNESS = "plain-harness";

/** A control side without structured output: it names a session and answers nothing by itself. */
class PlainControl implements SessionControl {
  async start(): Promise<StartedSession> {
    return { session: sessionId(harnessId(HARNESS), "session-1") };
  }
  async resume(): Promise<void> {}
  async send(): Promise<DeliveryReceipt> {
    return { status: "started", turn: 1 };
  }
  async interrupt(): Promise<void> {}
  async ask<T>(id: SessionId, _options: AskOptions<T>): Promise<AskAnswer<T>> {
    throw new Error(`asked natively: ${id.native}`);
  }
  async *life(): AsyncIterable<LifeEvent> {
    await new Promise<void>(() => {});
  }
  async state(): Promise<SessionState> {
    return "idle";
  }
}

const installation: Harness = {
  id: harnessId(HARNESS),
  kind: harnessKind("plain-kind"),
  machine: machineId("machine-1"),
  home: "/tmp/plain-home",
  sides: { control: { start: true, resume: true, send: true, interrupt: true, ask: true, structuredOutput: false, launch: { model: false, effort: [], modes: [] }, tools: { niwaOnly: true, allow: true } } },
};

const SCHEMA = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const call = <O>(niwa: Host, name: string, input: unknown): Promise<O> => niwa.call(name as ActionName, input) as Promise<O>;

async function served(): Promise<{ niwa: Host; session: string }> {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  niwa.use(requests({ bind: () => owner }));
  niwa.use(sessions({ harnesses: [{ instance: installation, control: new PlainControl() }] }));
  await niwa.serve();
  cleanups.push(async () => {
    await niwa.close();
    await home.cleanup();
  });
  const { session } = await call<{ session: string }>(niwa, "session.start", { harness: HARNESS, prompt: "go" });
  return { niwa, session };
}

/** The one open request the session was asked. */
async function sessionRequest(niwa: Host): Promise<string> {
  let found: string | undefined;
  await eventually(async () => {
    const { requests: open } = await call<{ requests: Array<{ id?: string; question?: string }> }>(niwa, "request.open", {});
    found = open.find((entry) => entry.question === "session.answer")?.id;
    return found !== undefined;
  });
  if (found === undefined) throw new Error("the session was not asked");
  return found;
}

test("a direct session.ask on a harness without structured output waits for the answer and returns the value", async () => {
  const { niwa, session } = await served();
  const asked = call<{ value: unknown }>(niwa, "session.ask", { session, prompt: { sections: [{ id: "q", tier: "volatile", text: "say ok" }] }, schema: SCHEMA });
  void asked.catch(() => {});
  const id = await sessionRequest(niwa);
  // The ask is still waiting: it did not fail with "is still open".
  await Bun.sleep(100);
  expect(await call(niwa, "request.get", { id })).toMatchObject({ status: "open" });

  // A value that does not pass the schema is refused and the ask goes on waiting.
  await expect(call(niwa, SUBMIT_ANSWER_ACTION, { question: id, value: { answer: 7 } })).rejects.toThrow();
  expect(await call(niwa, "request.get", { id })).toMatchObject({ status: "open" });

  expect(await call(niwa, SUBMIT_ANSWER_ACTION, { question: id, value: { answer: "ok" } })).toEqual({ accepted: true });
  expect(await asked).toEqual({ value: { answer: "ok" } });
});

test("a direct session.ask fails as a durable wait does when the request is cancelled", async () => {
  const { niwa, session } = await served();
  const asked = call(niwa, "session.ask", { session, prompt: { sections: [{ id: "q", tier: "volatile", text: "say ok" }] }, schema: SCHEMA });
  void asked.catch(() => {});
  const id = await sessionRequest(niwa);
  await call(niwa, "request.cancel", { id, reason: "not needed" });
  await expect(asked).rejects.toThrow(/was cancelled/);
});
