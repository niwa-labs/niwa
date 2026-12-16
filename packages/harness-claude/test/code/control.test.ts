/**
 * The Claude Code control side (`claudeCodeControl`, backed directly by `ClaudeSdkControl`).
 *
 * Offline tests run scripted SDK queries or small stand-in `claude` executables where real
 * spawning, environment isolation, startup diagnostics, or process-group teardown is under test.
 * Live tests run against the local `claude` binary only when `NIWA_LIVE=1`.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Options as SdkOptions, PermissionResult, SDKControlInitializeResponse, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import {
  InputNotSent,
  Unavailable,
  Unsupported,
  modelName,
  promptFromText,
  type LifeEvent,
  type SessionControl,
  type SessionId,
  type StartOptions,
} from "@niwa-labs/harness";
import { onSpawn } from "@niwa-labs/sandbox";
import { claudePrompt, fakeSdkQuery, live, tempDir } from "@niwa-labs/testing";

import { claudeCodeControl, type ClaudeCodeSessionControl } from "../../src/code/control.ts";
import type { SdkQuery } from "../../src/sdk/control.ts";
import { scriptedQuery } from "../sdk/scripted.ts";

let dir = "";
let control: ClaudeCodeSessionControl | undefined;

beforeEach(async () => {
  dir = await tempDir("claude-code-control");
});

afterEach(async () => {
  await control?.dispose();
  control = undefined;
  await rm(dir, { recursive: true, force: true });
});

async function startIdle(side: SessionControl, options: StartOptions, deadlineMs = 10_000): Promise<SessionId> {
  const { session } = await side.start(options);
  const deadline = Date.now() + deadlineMs;
  while ((await side.state(session)) !== "idle") {
    if (Date.now() > deadline) throw new Error("the first turn did not end");
    await Bun.sleep(10);
  }
  return session;
}

async function collect(
  source: AsyncIterable<LifeEvent>,
  until: (events: LifeEvent[]) => boolean,
): Promise<LifeEvent[]> {
  const events: LifeEvent[] = [];
  for await (const event of source) {
    events.push(event);
    if (until(events)) break;
  }
  return events;
}

const kinds = (events: LifeEvent[]): string[] =>
  events.flatMap((event) => (event.kind === "turn-started" || event.kind === "turn-ended" ? [`${event.kind}:${event.turn}`] : []));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilDead(pids: readonly number[], timeoutMs = 4_000): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = pids.filter(isAlive);
    if (alive.length === 0) return [];
    await Bun.sleep(25);
  }
  return pids.filter(isAlive);
}

test("contextChannels declares turnContext, emptyStart and systemAppend, and emptyStart begins no turn", async () => {
  const fake = scriptedQuery();
  control = claudeCodeControl({ harness: "fake", query: fake.query });
  expect(control.contextChannels).toEqual({
    turnContext: true,
    emptyStart: true,
    systemAppend: { start: true, coldResume: true },
  });

  const started = await control.start({ prompt: promptFromText("") });
  expect(started.first).toBeUndefined();
  expect(await control.state(started.session)).toBe("idle");
  expect(fake.served[0]?.received).toEqual([]);
  expect(started.session.native).toBe(fake.served[0]?.options.sessionId);
});

test("ask after an empty start creates the conversation with sessionId first, then resumes on subsequent asks", async () => {
  const fake = scriptedQuery();
  control = claudeCodeControl({ harness: "fake", query: fake.query });

  const started = await control.start({
    prompt: { sections: [{ tier: "constant", text: "System context" }] },
  });
  expect(started.first).toBeUndefined();

  // First ask after empty start must use sessionId (no transcript exists yet) and preserve start's system sections.
  const first = await control.ask(started.session, {
    schema: z.string(),
    prompt: promptFromText("first question"),
  });
  expect(first.value).toBe("ok");
  expect(fake.served[1]?.options.sessionId).toBe(started.session.native);
  expect(fake.served[1]?.options.resume).toBeUndefined();
  expect(fake.served[1]?.options.systemPrompt).toEqual({
    type: "preset",
    preset: "claude_code",
    append: "System context",
  });

  // Second ask on the same session must resume now that the transcript exists.
  const second = await control.ask(started.session, {
    schema: z.string(),
    prompt: promptFromText("second question"),
  });
  expect(second.value).toBe("ok");
  expect(fake.served[2]?.options.resume).toBe(started.session.native);
  expect(fake.served[2]?.options.sessionId).toBeUndefined();

  // Empty start -> send() completes a turn -> ask() must resume (not recreate with sessionId).
  const viaSend = await control.start({ prompt: promptFromText("") });
  await control.send(viaSend.session, "warmup turn");
  while ((await control.state(viaSend.session)) !== "idle") await Bun.sleep(5);
  await control.ask(viaSend.session, {
    schema: z.string(),
    prompt: promptFromText("after send"),
  });
  expect(fake.served.at(-1)?.options.resume).toBe(viaSend.session.native);
  expect(fake.served.at(-1)?.options.sessionId).toBeUndefined();

  // Empty start -> close() -> cold resume() must create with sessionId (no transcript yet).
  const cold = await control.start({ prompt: promptFromText("") });
  await control.close(cold.session);
  await control.resume(cold.session, { prompt: promptFromText("first cold turn") });
  expect(fake.served.at(-1)?.options.sessionId).toBe(cold.session.native);
  expect(fake.served.at(-1)?.options.resume).toBeUndefined();
});

test("start calls options.named(id) before sending the first prompt, and a named failure stops the query without sending", async () => {
  const fake = scriptedQuery();
  control = claudeCodeControl({ harness: "fake", query: fake.query });

  const named: string[] = [];
  let receivedAtNamed = -1;
  const started = await control.start({
    prompt: promptFromText("first prompt"),
    named: async (id) => {
      named.push(id.native);
      receivedAtNamed = fake.served[0]?.received.length ?? -1;
    },
  });
  expect(named).toEqual([started.session.native]);
  expect(receivedAtNamed).toBe(0);
  expect(started.first).toMatchObject({ status: "started", turn: 1 });
  while ((await control.state(started.session)) !== "idle") await Bun.sleep(5);
  expect(fake.served[0]?.received).toEqual(["first prompt"]);

  // If named() throws, no prompt is sent and the query is closed.
  let closed = false;
  const failingQuery: SdkQuery = ({ options }) => ({
    async *[Symbol.asyncIterator]() {
      await new Promise(() => {});
    },
    initializationResult: async () => ({
      commands: [],
      agents: [],
      output_style: "default",
      available_output_styles: [],
      models: [],
      account: {},
    }),
    interrupt: async () => {},
    close: () => {
      closed = true;
    },
  });
  await control.dispose();
  control = claudeCodeControl({ harness: "fake", query: failingQuery });
  await expect(
    control.start({
      prompt: promptFromText("never sent"),
      named: async () => {
        throw new Error("the journal is full");
      },
    }),
  ).rejects.toThrow("the journal is full");
  expect(closed).toBe(true);
});

test("PreToolUse toolGuardHooks block unallowed built-ins and ungranted MCP tools with onFailure: 'block'", async () => {
  const fake = scriptedQuery();
  control = claudeCodeControl({ harness: "fake", query: fake.query });

  const niwaServer = { name: "niwa", command: "/bin/niwa", args: ["mcp"], env: {} };
  await control.start({ prompt: promptFromText(""), tools: { allow: ["Read", "Grep"] }, servers: [niwaServer] });
  const restrictedOptions = fake.served[0]?.options;
  expect(restrictedOptions?.tools).toEqual(["Read", "Grep"]);
  expect(restrictedOptions?.strictMcpConfig).toBe(true);

  const matchers = restrictedOptions?.hooks?.PreToolUse;
  expect(matchers).toHaveLength(1);
  expect(matchers?.[0]?.onFailure).toBe("block");
  const hook = matchers?.[0]?.hooks?.[0];
  expect(hook).toBeDefined();

  const ctx = { signal: new AbortController().signal };
  // Allowed built-in passes.
  expect(await hook?.({ hook_event_name: "PreToolUse", tool_name: "Read" } as never, "tu-1", ctx)).toEqual({});
  // Disallowed built-in is denied.
  expect(await hook?.({ hook_event_name: "PreToolUse", tool_name: "Bash" } as never, "tu-2", ctx)).toMatchObject({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: expect.stringContaining("Bash"),
    },
  });
  // Granted MCP server tool passes.
  expect(await hook?.({ hook_event_name: "PreToolUse", tool_name: "mcp__niwa__session_send" } as never, "tu-3", ctx)).toEqual({});
  // Ungranted MCP server tool is denied.
  expect(await hook?.({ hook_event_name: "PreToolUse", tool_name: "mcp__other__tool" } as never, "tu-4", ctx)).toMatchObject({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: expect.stringContaining("mcp__other__tool"),
    },
  });

  // niwa-only blocks every built-in (including Read) while keeping granted MCP servers.
  await control.start({ prompt: promptFromText(""), tools: "niwa-only", servers: [niwaServer] });
  const niwaOnlyHook = fake.served[1]?.options.hooks?.PreToolUse?.[0]?.hooks?.[0];
  expect(fake.served[1]?.options.tools).toEqual([]);
  expect(await niwaOnlyHook?.({ hook_event_name: "PreToolUse", tool_name: "Read" } as never, "tu-5", ctx)).toMatchObject({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" },
  });
  expect(await niwaOnlyHook?.({ hook_event_name: "PreToolUse", tool_name: "mcp__niwa__ping" } as never, "tu-6", ctx)).toEqual({});

  // Unrestricted ("all" or omitted) attaches no PreToolUse guard hooks.
  await control.start({ prompt: promptFromText(""), tools: "all" });
  expect(fake.served[2]?.options.hooks).toBeUndefined();
});

test("AskUserQuestion is disabled when reverse is absent, and allowed & handled via canUseTool when reverse is set (even in mode: 'full')", async () => {
  const seenOptions: SdkOptions[] = [];
  const outcomes: Array<PermissionResult | undefined> = [];
  const query: SdkQuery = ({ prompt, options }) => {
    seenOptions.push(options);
    const session = options.resume ?? options.sessionId ?? randomUUID();
    return {
      initializationResult: async () => ({
        commands: [],
        agents: [],
        output_style: "default",
        available_output_styles: [],
        models: [],
        account: {},
      }),
      interrupt: async () => {},
      close: () => {},
      async *[Symbol.asyncIterator]() {
        for await (const _msg of prompt) {
          yield { type: "system", subtype: "init", session_id: session, model: "claude-haiku" } as unknown as SDKMessage;
          if (options.canUseTool !== undefined) {
            outcomes.push(
              await options.canUseTool(
                "AskUserQuestion",
                {
                  questions: [
                    {
                      question: "Which branch?",
                      options: [
                        { label: "main", description: "Default" },
                        { label: "dev" },
                      ],
                    },
                  ],
                },
                { signal: new AbortController().signal, toolUseID: "tu-ask-1" } as never,
              ),
            );
          }
          yield { type: "result", subtype: "success", is_error: false, result: "ok", session_id: session } as unknown as SDKMessage;
        }
      },
    };
  };

  control = claudeCodeControl({ harness: "fake", query });

  // Without reverse handler: AskUserQuestion is in disallowedTools (merged with visible.disabledTools).
  await startIdle(control, {
    prompt: promptFromText("no reverse"),
    mode: "full",
    visible: { actions: [], disabledTools: ["Bash"] },
  });
  expect(seenOptions[0]?.disallowedTools).toEqual(["Bash", "AskUserQuestion"]);
  expect(seenOptions[0]?.canUseTool).toBeUndefined();

  // With reverse handler in mode: "full": AskUserQuestion is NOT disabled and canUseTool answers it.
  const askedQuestions: string[] = [];
  await startIdle(control, {
    prompt: promptFromText("with reverse"),
    mode: "full",
    visible: { actions: [], disabledTools: ["Bash"] },
    reverse: async (_id, request) => {
      askedQuestions.push(request.question.title);
      return { ids: [request.question.options[0]!.id] };
    },
  });
  expect(seenOptions[1]?.disallowedTools).toEqual(["Bash"]);
  expect(seenOptions[1]?.canUseTool).toBeDefined();
  expect(askedQuestions).toEqual(["Which branch?"]);
  expect(outcomes[0]).toMatchObject({
    behavior: "allow",
    updatedInput: { answers: { "Which branch?": "main" } },
  });
});

test("working modes map cleanly (ask -> default, auto -> auto, full -> bypassPermissions) with auto default", async () => {
  const fake = scriptedQuery();
  control = claudeCodeControl({ harness: "fake", query: fake.query });

  for (const [mode, permissionMode] of [
    ["ask", "default"],
    ["auto", "auto"],
    ["full", "bypassPermissions"],
  ] as const) {
    const started = await control.start({ prompt: promptFromText(""), mode });
    expect(started.mode).toBe(mode);
    expect(fake.served.at(-1)?.options.permissionMode).toBe(permissionMode);
  }
  expect((await control.start({ prompt: promptFromText("") })).mode).toBe("auto");
  expect(fake.served.at(-1)?.options.permissionMode).toBe("auto");
});

test("permission policy allow, deny, custom function, and throwing function work via canUseTool", async () => {
  const seen: unknown[] = [];
  const runWith = async (permissions: Parameters<typeof claudeCodeControl>[0]["permissions"]) => {
    const fake = fakeSdkQuery({ calls: [{ tool: "Bash", input: { command: "ls" } }] });
    const side = claudeCodeControl({ harness: "fake", mode: "ask", permissions, query: fake.query });
    try {
      await startIdle(side, { prompt: promptFromText("hi") });
      return fake.outcomes()[0];
    } finally {
      await side.dispose();
    }
  };

  expect(await runWith("allow")).toMatchObject({ behavior: "allow" });
  expect(await runWith("deny")).toMatchObject({ behavior: "deny" });
  expect(
    await runWith((req) => {
      seen.push(req);
      return { behavior: "allow" };
    }),
  ).toMatchObject({ behavior: "allow" });
  expect(seen).toEqual([{ tool: "Bash", input: { command: "ls" }, toolUseId: "tu-1" }]);
  expect(await runWith(() => Promise.reject(new Error("boom")))).toMatchObject({ behavior: "deny" });
});

test("interrupt ends the running turn, discards queued turns, and leaves the session usable", async () => {
  const fake = scriptedQuery();
  control = claudeCodeControl({ harness: "fake", query: fake.query });

  const block = fake.hold();
  const { session: id } = await control.start({ prompt: promptFromText("one") });
  const events: LifeEvent[] = [];
  const watching = (async () => {
    for await (const event of control!.life(id)) {
      events.push(event);
      if (event.kind === "turn-ended" && event.turn === 3) return;
    }
  })();
  const queued = await control.send(id, "two");
  expect(queued).toMatchObject({ status: "queued", turn: 2 });
  expect(await control.state(id)).toBe("running");

  await control.interrupt(id);
  block.release();
  expect(await control.state(id)).toBe("idle");
  expect(events.some((event) => event.kind === "turn-discarded" && event.turn === 2)).toBe(true);

  // Queued turn 2 was discarded; sending "three" runs immediately as turn 3.
  const next = await control.send(id, "three");
  expect(next).toMatchObject({ status: "started", turn: 3 });
  await watching;
  expect(fake.served[0]?.received).toEqual(["one", "three"]);
});

test("listModels populates cache from initializationResult and falls back when sessions close", async () => {
  const query: SdkQuery = ({ options }) => ({
    async *[Symbol.asyncIterator]() {
      await new Promise(() => {});
    },
    initializationResult: async (): Promise<SDKControlInitializeResponse> => ({
      commands: [],
      agents: [],
      output_style: "default",
      available_output_styles: [],
      models: [
        {
          value: "default",
          resolvedModel: "claude-sonnet-4-6",
          displayName: "Claude Sonnet 4.6",
          description: "Default",
          supportsEffort: true,
        },
        {
          value: "claude-haiku-4-5",
          displayName: "Claude Haiku 4.5",
          description: "Fast",
          supportsEffort: false,
        },
      ],
      account: {},
    }),
    interrupt: async () => {},
    close: () => {},
  });

  control = claudeCodeControl({ harness: "fake", query });
  const { session: id } = await control.start({ prompt: promptFromText("") });
  const expected = [
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic", reasoning: true, default: true },
    { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic", reasoning: false },
  ];
  expect(await control.listModels?.()).toEqual(expected);
  await control.close(id);
  expect(await control.listModels?.()).toEqual(expected);
});

test("send refuses unknown or closed sessions with InputNotSent, and refuses into: 'turn' when busy", async () => {
  const fake = scriptedQuery();
  control = claudeCodeControl({ harness: "fake", query: fake.query });

  const block = fake.hold();
  const { session: id } = await control.start({ prompt: promptFromText("one") });
  await expect(control.send(id, "mid", { into: "turn" })).rejects.toBeInstanceOf(Unsupported);
  block.release();
  while ((await control.state(id)) !== "idle") await Bun.sleep(5);

  await expect(control.send({ ...id, native: "missing" as never }, "hi")).rejects.toBeInstanceOf(InputNotSent);
  await control.close(id);
  await expect(control.send(id, "hi")).rejects.toBeInstanceOf(InputNotSent);
});

test("concurrent cold resumes share one query and live resume refuses changing tools or systemAppend", async () => {
  const fake = scriptedQuery();
  control = claudeCodeControl({ harness: "fake", query: fake.query });

  const id = await startIdle(control, { prompt: promptFromText("one"), systemAppend: "Pinned" });
  await control.close(id);

  const servedBefore = fake.served.length;
  const results = await Promise.allSettled([
    control.resume(id, {}),
    control.resume(id, { prompt: promptFromText("two") }),
    control.resume(id, { tools: "niwa-only" }),
    control.resume(id, { systemAppend: "Changed" }),
  ]);
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "rejected", "rejected"]);
  expect((results[2] as PromiseRejectedResult).reason).toBeInstanceOf(Unsupported);
  expect((results[3] as PromiseRejectedResult).reason).toBeInstanceOf(Unsupported);
  expect(fake.served.length - servedBefore).toBe(1);
});

test("CLAUDECODE is unset in spawned child env by default, and preserved when explicitly passed in plan.env", async () => {
  const envLog = join(dir, "env.log");
  const bin = join(dir, "fake-claude");
  await writeFile(
    bin,
    `#!/bin/sh
printf '%s\\n' "\${CLAUDECODE-<unset>}" >> ${JSON.stringify(envLog)}
exit 1
`,
    { mode: 0o755 },
  );

  const savedClaudeCode = process.env.CLAUDECODE;
  process.env.CLAUDECODE = "1";
  try {
    control = claudeCodeControl({ harness: "fake", executable: bin, startTimeoutMs: 2_000 });
    await expect(control.start({ prompt: promptFromText("one") })).rejects.toBeInstanceOf(Unavailable);
    await expect(control.start({ prompt: promptFromText("two"), env: { CLAUDECODE: "explicit-keep" } })).rejects.toBeInstanceOf(
      Unavailable,
    );
  } finally {
    if (savedClaudeCode === undefined) delete process.env.CLAUDECODE;
    else process.env.CLAUDECODE = savedClaudeCode;
  }

  const lines = (await readFile(envLog, "utf8")).trim().split("\n");
  expect(lines).toEqual(["<unset>", "explicit-keep"]);
});

test("close() and dispose() tear down the entire spawned process group including detached grandchildren", async () => {
  const pidLog = join(dir, "pids.log");
  const readyFile = join(dir, "ready");
  const bin = join(dir, "fake-claude-group");
  // Fake CLI spawns a background sleep grandchild in the same process group, answers SDK initialize
  // on stdin so start() succeeds, and then stays alive until killed.
  await writeFile(
    bin,
    `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
const child = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" });
writeFileSync(${JSON.stringify(pidLog)}, \`\${process.pid}\\n\${child.pid}\\n\`);
writeFileSync(${JSON.stringify(readyFile)}, "1");
let buf = "";
for await (const chunk of process.stdin) {
  buf += new TextDecoder().decode(chunk);
  for (let i = buf.indexOf("\\n"); i !== -1; i = buf.indexOf("\\n")) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
      process.stdout.write(JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: {
            commands: [],
            agents: [],
            output_style: "default",
            available_output_styles: [],
            models: [],
            account: {},
          },
        },
      }) + "\\n");
    }
  }
}
`,
    { mode: 0o755 },
  );

  control = claudeCodeControl({ harness: "fake-pgroup", executable: bin, startTimeoutMs: 5_000, stopGraceMs: 500 });
  const { session: id } = await control.start({ prompt: promptFromText("") });
  const pids = (await readFile(pidLog, "utf8"))
    .trim()
    .split("\n")
    .map(Number);
  expect(pids).toHaveLength(2);
  expect(pids.every(isAlive)).toBe(true);

  await control.close(id);
  expect(await control.state(id)).toBe("unknown");
  expect(await waitUntilDead(pids)).toEqual([]);

  // Same check for dispose() with an active session.
  await rm(pidLog, { force: true });
  await control.start({ prompt: promptFromText("") });
  const pids2 = (await readFile(pidLog, "utf8"))
    .trim()
    .split("\n")
    .map(Number);
  expect(pids2).toHaveLength(2);
  expect(pids2.every(isAlive)).toBe(true);

  await control.dispose();
  expect(await waitUntilDead(pids2)).toEqual([]);
}, 15_000);

test("MCP server delivery pins argv explicitly and keeps canUseTool wired when reverse is present", async () => {
  const fake = scriptedQuery();
  control = claudeCodeControl({ harness: "fake", query: fake.query });
  const reverse = async () => ({ cancelled: true as const });
  const server = { name: "niwa", command: "/bin/niwa", args: ["mcp"], env: {} };

  await startIdle(control, { prompt: promptFromText("one"), mode: "full", tools: "niwa-only", reverse, servers: [server] });
  expect(fake.served.at(-1)?.options.canUseTool).toBeDefined();
  expect(fake.served.at(-1)?.options.mcpServersDelivery).toBe("argv");

  await startIdle(control, { prompt: promptFromText("two"), mode: "full", tools: { allow: ["Read"] } });
  expect(fake.served.at(-1)?.options.canUseTool).toBeUndefined();
  expect(fake.served.at(-1)?.options.mcpServersDelivery).toBeUndefined();
});

test("real SDK launch with MCP servers does not emit CLAUDE_SDK_MCP_SERVERS_ARGV_DEPRECATED", async () => {
  const bin = join(dir, "fake-claude");
  await writeFile(bin, "#!/bin/sh\nexit 1\n");
  await chmod(bin, 0o755);
  const warnings: string[] = [];
  const onWarning = (warning: Error & { code?: string }) => {
    if (warning.code) warnings.push(warning.code);
  };
  process.on("warning", onWarning);
  try {
    control = claudeCodeControl({ harness: "warn-check", executable: bin, startTimeoutMs: 1_500 });
    await expect(
      control.start({
        prompt: promptFromText(""),
        mode: "full",
        tools: "niwa-only",
        servers: [{ name: "niwa", command: "/bin/niwa", args: ["mcp"], env: {} }],
      }),
    ).rejects.toThrow();
    await Bun.sleep(20);
    expect(warnings).not.toContain("CLAUDE_SDK_MCP_SERVERS_ARGV_DEPRECATED");
  } finally {
    process.off("warning", onWarning);
  }
});

test("suppresses CLAUDE_SDK_CAN_USE_TOOL_SHADOWED in full mode with reverse while passing other warnings and preserving AskUserQuestion", async () => {
  const warnings: string[] = [];
  const onWarning = (warning: Error & { code?: string }) => {
    if (warning.code) warnings.push(warning.code);
  };
  const outcomes: Array<PermissionResult | undefined> = [];
  const query: SdkQuery = ({ prompt, options }) => {
    if (options.canUseTool !== undefined) {
      process.emitWarning("canUseTool shadowed by bypassPermissions", { code: "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED" });
      process.emitWarning("unrelated sdk warning", { code: "CLAUDE_SDK_UNRELATED_WARNING" });
    }
    const session = options.resume ?? options.sessionId ?? randomUUID();
    return {
      initializationResult: async () => ({
        commands: [],
        agents: [],
        output_style: "default",
        available_output_styles: [],
        models: [],
        account: {},
      }),
      interrupt: async () => {},
      close: () => {},
      async *[Symbol.asyncIterator]() {
        for await (const _msg of prompt) {
          yield { type: "system", subtype: "init", session_id: session, model: "claude-haiku" } as unknown as SDKMessage;
          if (options.canUseTool !== undefined) {
            outcomes.push(
              await options.canUseTool(
                "AskUserQuestion",
                {
                  questions: [
                    {
                      question: "Continue deploy?",
                      options: [
                        { label: "yes", description: "Proceed" },
                        { label: "no" },
                      ],
                    },
                  ],
                },
                { signal: new AbortController().signal, toolUseID: "tu-ask-shadow" } as never,
              ),
            );
          }
          yield { type: "result", subtype: "success", is_error: false, result: "ok", session_id: session } as unknown as SDKMessage;
        }
      },
    };
  };

  process.on("warning", onWarning);
  try {
    control = claudeCodeControl({ harness: "fake", query });
    await startIdle(control, {
      prompt: promptFromText("full with reverse"),
      mode: "full",
      reverse: async (_id, request) => ({ ids: [request.question.options[0]!.id] }),
    });
    await Bun.sleep(20);
    expect(warnings).not.toContain("CLAUDE_SDK_CAN_USE_TOOL_SHADOWED");
    expect(warnings).toContain("CLAUDE_SDK_UNRELATED_WARNING");
    expect(outcomes[0]).toMatchObject({
      behavior: "allow",
      updatedInput: { answers: { "Continue deploy?": "yes" } },
    });

    // Outside bypassPermissions, CLAUDE_SDK_CAN_USE_TOOL_SHADOWED is not suppressed.
    warnings.length = 0;
    await startIdle(control, {
      prompt: promptFromText("ask mode"),
      mode: "ask",
      reverse: async (_id, request) => ({ ids: [request.question.options[0]!.id] }),
    });
    await Bun.sleep(20);
    expect(warnings).toContain("CLAUDE_SDK_CAN_USE_TOOL_SHADOWED");
    expect(warnings).toContain("CLAUDE_SDK_UNRELATED_WARNING");
  } finally {
    process.off("warning", onWarning);
  }
});

test("real SDK launch in full mode with reverse does not emit CLAUDE_SDK_CAN_USE_TOOL_SHADOWED", async () => {
  const bin = join(dir, "fake-claude");
  await writeFile(bin, "#!/bin/sh\nexit 1\n");
  await chmod(bin, 0o755);
  const warnings: string[] = [];
  const onWarning = (warning: Error & { code?: string }) => {
    if (warning.code) warnings.push(warning.code);
  };
  process.on("warning", onWarning);
  try {
    control = claudeCodeControl({ harness: "warn-shadow-check", executable: bin, startTimeoutMs: 1_500 });
    await expect(
      control.start({
        prompt: promptFromText(""),
        mode: "full",
        reverse: async () => ({ cancelled: true as const }),
      }),
    ).rejects.toThrow();
    await Bun.sleep(20);
    expect(warnings).not.toContain("CLAUDE_SDK_CAN_USE_TOOL_SHADOWED");
  } finally {
    process.off("warning", onWarning);
  }
});

test("with no claude on PATH and no executable, start refuses by name without spawning anything", async () => {
  const spawned: string[][] = [];
  const stop = onSpawn((event) => spawned.push([...event.argv]));
  const empty = join(dir, "empty");
  await mkdir(empty);
  const savedPath = process.env.PATH;
  try {
    control = claudeCodeControl({ harness: "fake" });
    process.env.PATH = empty;
    await expect(control.start({ prompt: promptFromText("one") })).rejects.toThrow(/there is no `claude` on the PATH/);
  } finally {
    process.env.PATH = savedPath;
    stop();
  }
  expect(spawned).toEqual([]);
});

const runReal = live && Bun.which("claude") !== null;

test.skipIf(!runReal)(
  "the real Claude Code SDK starts, names before prompt, takes a message, answers by schema and leaves no process behind",
  async () => {
    const marker = `niwa-proof-${randomUUID()}`;
    control = claudeCodeControl({
      harness: "claude-proof",
      model: "haiku",
      turnTimeoutMs: 120_000,
      claude: { advisor: false },
    });

    const named: string[] = [];
    const { session: id } = await control.start({
      prompt: {
        sections: [
          { id: "marker", tier: "constant", text: `Answer in one word. ${marker}` },
          { id: "ask", tier: "volatile", text: claudePrompt("Say ok.") },
        ],
      },
      cwd: dir,
      named: (session) => {
        named.push(session.native);
      },
    });
    expect(named).toEqual([id.native]);
    while ((await control.state(id)) !== "idle") await Bun.sleep(200);

    const answer = await control.ask(id, {
      schema: z.object({ word: z.string() }),
      prompt: promptFromText(claudePrompt("Reply with the single word ok.")),
    });
    expect(answer.value.word.toLowerCase()).toContain("ok");

    await control.dispose();
    const left = Bun.spawnSync(["pgrep", "-f", marker]);
    expect(left.stdout.toString().trim()).toBe("");
  },
  240_000,
);
