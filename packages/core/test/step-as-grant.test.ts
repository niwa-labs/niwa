// Steps made as a principal (`step(..., { as })`) must be immediately denied when that
// principal's grant is closed or access is switched off — even when no adjust changes the target.

import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import {
  CORE_TYPES,
  action,
  grant,
  grantId,
  principalOf,
  record,
  recordId,
  streamId,
} from "../src/index.ts";
import type { HandlerId, InvocationId, Standing } from "../src/index.ts";
import { NO_INTERCEPTS, decide, openJournal, runInvocation } from "../src/journal.ts";
import type { RunnerDeps } from "../src/journal.ts";

const homes: string[] = [];
afterAll(async () => {
  await Promise.all(homes.map((path) => rm(path, { recursive: true, force: true })));
});

const Wake = record("asgrant.wake", z.object({}));
const INVOCATION = "inv:asgrant/start:rec-wake" as InvocationId;

function makeEchoAction(calls: { count: number }) {
  return action("asgrant.echo", {
    description: "echoes text and counts calls",
    input: z.object({ text: z.string() }),
    output: z.object({ text: z.string() }),
    recovery: "repeat",
    effect: "write",
    target: (input) => input.text,
    run: async ({ text }) => {
      calls.count += 1;
      return { text };
    },
  });
}

async function runWithStanding(standing: Standing) {
  const path = await mkdtemp(join(tmpdir(), "niwa-asgrant-test-"));
  homes.push(path);
  const journal = openJournal(path);
  const wake = journal.append({
    id: recordId("rec-wake"),
    stream: streamId("test"),
    type: Wake.name,
    schema: 1,
    data: {},
    actor: { kind: "host" },
    cause: null,
    root: recordId("rec-wake"),
  });
  const calls = { count: 0 };
  const echo = makeEchoAction(calls);
  const deps: RunnerDeps = {
    journal,
    now: () => 0,
    append: (recs) => journal.appendMany(recs),
    appendAll: (entries) => journal.appendAll(entries),
    resolveAction: (name) => (name === echo.name ? echo : undefined),
    interceptsOf: () => NO_INTERCEPTS,
    standingOf: () => standing,
    emit: () => Promise.reject(new Error("no emit in this test")),
    admitEmit: (_caller, _type, data) => ({ data, version: 1 }),
  };
  const as = principalOf("run", "run-1");
  let outcome: unknown;
  try {
    const result = await runInvocation(deps, {
      id: INVOCATION,
      handlerId: "asgrant/start" as HandlerId,
      record: wake,
      parse: (data) => data,
      handler: async (_data, step) => {
        outcome = await step.outcome(echo, { text: "hello" }, { key: "k1", as });
      },
    });
    const decisions = journal
      .find({ type: CORE_TYPES.stepDecision })
      .map((row) => row.data as { denied: boolean; reason?: string });
    return { result, outcome, calls: calls.count, decisions };
  } finally {
    journal.close();
  }
}

test("step with { as } is immediately denied when the principal's grant is closed", async () => {
  const standing: Standing = { kind: "closed", id: grantId("grant-1"), reason: "run cancelled" };
  const res = await runWithStanding(standing);
  expect(res.result).toBe("done");
  expect(res.calls).toBe(0);
  expect(res.outcome).toEqual({ status: "denied", reason: "its grant was closed: run cancelled" });
  expect(res.decisions).toEqual([expect.objectContaining({ denied: true, reason: "its grant was closed: run cancelled" })]);
});

test("step with { as } is immediately denied when access is switched off", async () => {
  const res = await runWithStanding({ kind: "off" });
  expect(res.result).toBe("done");
  expect(res.calls).toBe(0);
  expect(res.outcome).toEqual({ status: "denied", reason: "all access is switched off" });
  expect(res.decisions).toEqual([expect.objectContaining({ denied: true, reason: "all access is switched off" })]);
});

test("step with { as } proceeds when the principal's grant is limited and no adjust moves target", async () => {
  const standing: Standing = { kind: "limited", id: grantId("grant-2"), grant: grant(["asgrant.echo@hello"]) };
  const res = await runWithStanding(standing);
  expect(res.result).toBe("done");
  expect(res.calls).toBe(1);
  expect(res.outcome).toEqual({ status: "completed", value: { text: "hello" } });
});

test("decide() immediately denies a held standing that is closed or off even with no intercepts", async () => {
  const echo = makeEchoAction({ count: 0 });
  const caller = { kind: "client" as const, id: "run:r1" as never, principal: principalOf("run", "r1") };

  const closedDecision = await decide({
    intercepts: NO_INTERCEPTS,
    action: echo,
    input: { text: "hello" },
    caller,
    held: { kind: "closed", id: grantId("grant-3"), reason: "revoked" },
  });
  expect(closedDecision.kind).toBe("denied");
  if (closedDecision.kind === "denied") {
    expect(closedDecision.reason).toContain("revoked");
  }

  const offDecision = await decide({
    intercepts: NO_INTERCEPTS,
    action: echo,
    input: { text: "hello" },
    caller,
    held: { kind: "off" },
  });
  expect(offDecision.kind).toBe("denied");
  if (offDecision.kind === "denied") {
    expect(offDecision.reason).toContain("switched off");
  }
});
