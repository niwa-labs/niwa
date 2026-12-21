// CLI dispatch for the four Session Goal actions, their help fields, and full-output pointers.

import { describe, expect, test } from "bun:test";

import { runWithApi } from "@niwa-labs/cli";
import type { NiwaApi } from "@niwa-labs/client";
import { actionName } from "@niwa-labs/core";
import type { DescribeOptions, Description, PartialDescription, PluginName } from "@niwa-labs/core";

function spyApi(full: Description, onCall?: (name: string, input: unknown) => unknown): {
  api: NiwaApi;
  describeCalls: Array<DescribeOptions | undefined>;
  actionCalls: Array<{ name: string; input: unknown }>;
} {
  const describeCalls: Array<DescribeOptions | undefined> = [];
  const actionCalls: Array<{ name: string; input: unknown }> = [];
  const describeImpl = async (opts?: DescribeOptions): Promise<Description | PartialDescription> => {
    describeCalls.push(opts);
    if (opts === undefined) return full;
    const actions = full.actions
      .filter((entry) => (opts.action === undefined ? true : entry.name === opts.action))
      .map((entry) => {
        if (opts.parts === undefined) return entry;
        const { input, output, ...meta } = entry;
        return {
          ...meta,
          ...(opts.parts.includes("input") ? { input } : {}),
          ...(opts.parts.includes("output") ? { output } : {}),
        };
      });
    return { actions, types: [] };
  };
  const api = {
    describe: describeImpl as NiwaApi["describe"],
    async call(target: unknown, input: unknown) {
      const name = typeof target === "string" ? target : String((target as { name: string }).name);
      actionCalls.push({ name, input });
      return onCall ? onCall(name, input) : { ok: true, input };
    },
    async close() {},
  } as unknown as NiwaApi;
  return { api, describeCalls, actionCalls };
}

const sessionsPlugin = "sessions" as PluginName;
const goalSchema = {
  type: "object",
  properties: {
    goal: { anyOf: [{ type: "object" }, { type: "null" }] },
  },
};

const CATALOG: Description = {
  actions: [
    {
      name: actionName("session.goal.get"),
      description: "Read the session's goal or null.",
      recovery: "repeat",
      effect: "read",
      plugin: sessionsPlugin,
      input: { type: "object", properties: { session: { type: "string" } }, required: ["session"] },
      output: goalSchema,
    },
    {
      name: actionName("session.goal.create"),
      description: "Create a session goal.",
      recovery: "repeat-with-key",
      effect: "write",
      plugin: sessionsPlugin,
      input: {
        type: "object",
        properties: {
          session: { type: "string" },
          objective: { type: "string" },
          tokenBudget: { type: ["integer", "null"] },
          turnBudget: { type: ["integer", "null"] },
          timeBudgetSeconds: { type: ["integer", "null"] },
          verifyCommand: { type: ["string", "null"] },
          verifyTimeoutSeconds: { type: ["integer", "null"] },
          verificationMode: { type: ["string", "null"] },
          deferKickoff: { type: "boolean" },
        },
        required: ["session", "objective"],
      },
      output: goalSchema,
    },
    {
      name: actionName("session.goal.patch"),
      description: "Patch a session goal.",
      recovery: "repeat-with-key",
      effect: "write",
      plugin: sessionsPlugin,
      input: {
        type: "object",
        properties: {
          session: { type: "string" },
          status: { type: "string" },
          turnBudget: { type: ["integer", "null"] },
          timeBudgetSeconds: { type: ["integer", "null"] },
        },
        required: ["session"],
      },
      output: goalSchema,
    },
    {
      name: actionName("session.goal.clear"),
      description: "Clear the session's goal.",
      recovery: "repeat",
      effect: "write",
      plugin: sessionsPlugin,
      input: { type: "object", properties: { session: { type: "string" } }, required: ["session"] },
      output: { type: "object", properties: { cleared: { type: "boolean" } } },
    },
  ],
  types: [],
};

describe("Session Goal CLI dispatch", () => {
  test("all four goal actions dispatch from the command line", async () => {
    const spy = spyApi(CATALOG, (name, input) => {
      if (name === "session.goal.clear") return { cleared: true };
      if (name === "session.goal.get") return { goal: null };
      return { goal: { goalId: "g-1", ...(input as object) } };
    });

    const got = await runWithApi(
      spy.api,
      { home: "/tmp/unused", command: "session.goal.get", args: ["--session", "s-1"], json: true },
      () => {},
    );
    expect(got.code).toBe(0);
    expect(JSON.parse(got.output)).toEqual({ goal: null });

    const created = await runWithApi(
      spy.api,
      {
        home: "/tmp/unused",
        command: "session.goal.create",
        args: [
          "--session", "s-1",
          "--objective", "Finish the feature",
          "--turnBudget", "15",
          "--timeBudgetSeconds", "1800",
          "--verifyCommand", "bun test",
          "--verifyTimeoutSeconds", "90",
          "--verificationMode", "evaluator",
        ],
        json: true,
      },
      () => {},
    );
    expect(created.code).toBe(0);
    expect(spy.actionCalls.at(-1)).toEqual({
      name: "session.goal.create",
      input: {
        session: "s-1",
        objective: "Finish the feature",
        turnBudget: 15,
        timeBudgetSeconds: 1800,
        verifyCommand: "bun test",
        verifyTimeoutSeconds: 90,
        verificationMode: "evaluator",
      },
    });

    const patched = await runWithApi(
      spy.api,
      {
        home: "/tmp/unused",
        command: "session.goal.patch",
        args: ["--session", "s-1", "--status", "paused", "--json", '{"turnBudget":null}'],
        json: true,
      },
      () => {},
    );
    expect(patched.code).toBe(0);
    expect(spy.actionCalls.at(-1)).toEqual({
      name: "session.goal.patch",
      input: { session: "s-1", status: "paused", turnBudget: null },
    });

    const cleared = await runWithApi(
      spy.api,
      { home: "/tmp/unused", command: "session.goal.clear", args: ["--session", "s-1"], json: true },
      () => {},
    );
    expect(cleared.code).toBe(0);
    expect(JSON.parse(cleared.output)).toEqual({ cleared: true });
  });

  test("goal help lists the operator fields", async () => {
    const spy = spyApi(CATALOG);
    const created = await runWithApi(
      spy.api,
      { home: "/tmp/unused", command: "session.goal.create", args: ["--help"], json: false },
      () => {},
    );
    expect(created.code).toBe(0);
    expect(created.output).toContain("usage: niwa session.goal.create [options]");
    expect(created.output).toContain("--session <string>");
    expect(created.output).toContain("--objective <string>");
    expect(created.output).toContain("--tokenBudget <integer|null>");
    expect(created.output).toContain("--turnBudget <integer|null>");
    expect(created.output).toContain("--timeBudgetSeconds <integer|null>");
    expect(created.output).toContain("--verifyCommand <string|null>");
    expect(created.output).toContain("--verifyTimeoutSeconds <integer|null>");
    expect(created.output).toContain("--verificationMode <string|null>");
    expect(created.output).toContain("--deferKickoff [boolean]");
  });

  test("goal results keep the command check full-output reference on both text and JSON output", async () => {
    const goal = {
      goalId: "g-1",
      sessionId: "s-1",
      objective: "Ship",
      status: "active",
      lastVerification: {
        backend: "command",
        verdict: "not_met",
        reason: "failed",
        missing: [],
        notMetStreak: 1,
        at: 3,
        commandCheck: {
          command: "bun test",
          exitCode: 1,
          timedOut: false,
          durationMs: 12,
          passed: false,
          outputExcerpt: "FAIL first lines only",
          fullOutputRef: "artifact:goal/output?x=1&y=2",
          totalBytes: 8192,
          readFull: "niwa records read artifact:goal/output?x=1&y=2",
        },
      },
    };
    const spy = spyApi(CATALOG, () => ({ goal }));
    const text = await runWithApi(
      spy.api,
      { home: "/tmp/unused", command: "session.goal.get", args: ["--session", "s-1"], json: false },
      () => {},
    );
    expect(text.code).toBe(0);
    expect(text.output).toContain("artifact:goal/output?x=1&y=2");
    expect(text.output).toContain("8192");
    expect(text.output).toContain("niwa records read artifact:goal/output?x=1&y=2");
    expect(text.output).toContain("FAIL first lines only");

    const json = await runWithApi(
      spy.api,
      { home: "/tmp/unused", command: "session.goal.get", args: ["--session", "s-1"], json: true },
      () => {},
    );
    expect(JSON.parse(json.output)).toEqual({ goal });
  });
});
