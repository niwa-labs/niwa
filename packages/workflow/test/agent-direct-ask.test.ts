// The shortcut `session.start.<harness>` called directly (from MCP) on a harness without
// structured output: it starts a session and asks it, and the ask waits for the answer in this
// process instead of failing with "the request is still open".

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
import { plugin } from "@niwa-labs/plugin";
import { SUBMIT_ANSWER_ACTION } from "@niwa-labs/sessions/records";
import { createNiwa, eventually, requests, sessions, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import { sessionAgent } from "../src/index.ts";

const HARNESS = "plain-harness";

/** A control side without structured output: it names a session and answers nothing by itself. */
class PlainControl implements SessionControl {
  readonly sent: string[] = [];
  async start(): Promise<StartedSession> {
    return { session: sessionId(harnessId(HARNESS), "session-1") };
  }
  async resume(): Promise<void> {}
  async send(_id: SessionId, message: string): Promise<DeliveryReceipt> {
    this.sent.push(message);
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

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const call = <O>(niwa: Host, name: string, input: unknown): Promise<O> => niwa.call(name as ActionName, input) as Promise<O>;

test("a direct call of session.start.<harness> with a prompt waits for the session's answer", async () => {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  const control = new PlainControl();
  niwa.use(requests({ bind: () => owner }));
  niwa.use(sessions({ harnesses: [{ instance: installation, control }], niwaMcp: { command: "niwa", args: ["mcp"] } }));
  niwa.use(plugin("agent-shortcut", (api) => {
    api.action(sessionAgent(HARNESS));
  }));
  await niwa.serve();
  cleanups.push(async () => {
    await niwa.close();
    await home.cleanup();
  });

  const started = call<{ answer: string }>(niwa, `session.start.${HARNESS}`, { prompt: "say ok" });
  void started.catch(() => {});
  await eventually(() => control.sent.length === 1);
  const id = /Question id: (\S+)/.exec(control.sent[0] ?? "")?.[1];
  expect(id).toBeString();
  expect(await niwa.records.read({ types: ["request.created"] })).toHaveLength(0);
  expect(await call(niwa, SUBMIT_ANSWER_ACTION, { question: id, value: { answer: "ok" } })).toEqual({ accepted: true });
  expect(await started).toEqual({ answer: "ok" });
});
