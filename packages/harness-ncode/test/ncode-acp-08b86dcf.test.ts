/**
 * Protocol and control-side tests for the Ncode 0.1.4 (`08b86dcf`, MCode 0.7.10 port) ACP contract.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { Acp13 as Acp } from "@niwa-labs/acp";
import { Unsupported, harnessId, promptFromText, type LifeEvent } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import {
  DELEGATION_GET,
  DELEGATION_MESSAGE,
  DELEGATION_STOP,
  DELEGATION_TRANSCRIPT,
  DelegationGetParams,
  DelegationMessageParams,
  DelegationStopParams,
  DelegationTranscriptParams,
  MCODE_PROVIDER_API_KEY_ENV,
  NCODE_AUTH_METHOD_IDS,
  NCODE_METHODS,
  NcodeReading,
  SESSION_HISTORY,
  SessionHistoryResult,
  delegationGetParams,
  delegationMessageParams,
  delegationStopParams,
  delegationTranscriptParams,
  isSteerNotTakenError,
  ncodeAuthMethodRegion,
  ncodeAuthMethods,
  ncodeControl,
  ncodeMarks,
  ncodeSessionErrorDiagnostic,
  ncodeSessionErrorFailure,
  parseNcodePromptResponse,
  parseNcodeSessionError,
  type NcodeSessionControl,
} from "../src/index.ts";

let dir = "";
let control: NcodeSessionControl | undefined;

afterEach(async () => {
  await control?.dispose();
  control = undefined;
  if (dir !== "") await rm(dir, { recursive: true, force: true });
  dir = "";
});

function collectTurnEvents(stream: AsyncIterable<LifeEvent>, count = 1): Promise<LifeEvent[]> {
  return new Promise<LifeEvent[]>((resolve, reject) => {
    const events: LifeEvent[] = [];
    let ended = 0;
    void (async () => {
      for await (const event of stream) {
        events.push(event);
        if (event.kind === "turn-ended") {
          ended += 1;
          if (ended >= count) {
            resolve(events);
            return;
          }
        }
      }
      reject(new Error("session stream closed before expected turns ended"));
    })().catch(reject);
  });
}

const FOUR_AUTH_METHODS = [
  {
    type: "terminal",
    id: "minimax-code-login",
    name: "Sign in to MiniMax Code (Mainland China)",
    args: ["login", "--region", "cn"],
  },
  {
    type: "terminal",
    id: "minimax-code-login-global",
    name: "Sign in to MiniMax Code (Global)",
    args: ["login", "--region", "global"],
  },
  {
    type: "env_var",
    id: "minimax-code-api-key",
    name: "Use a MiniMax API key (Mainland China)",
    vars: [{ name: MCODE_PROVIDER_API_KEY_ENV, label: "MiniMax API key", secret: true }],
  },
  {
    type: "env_var",
    id: "minimax-code-api-key-global",
    name: "Use a MiniMax API key (Global)",
    vars: [{ name: MCODE_PROVIDER_API_KEY_ENV, label: "MiniMax API key", secret: true }],
  },
] as const;

interface FakeNcodeOptions {
  readonly advertiseDelegation?: boolean;
  readonly stderrWarnings?: readonly string[];
  readonly steerError?: { readonly code: number; readonly message: string; readonly data?: unknown };
  readonly promptScenario?: Record<string, unknown>;
}

async function startFakeNcode(options: FakeNcodeOptions = {}): Promise<NcodeSessionControl> {
  dir = await tempDir("ncode-08b86dcf");
  const configPath = join(dir, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      advertiseDelegation: options.advertiseDelegation ?? true,
      stderrWarnings: options.stderrWarnings ?? [],
      steerError: options.steerError ?? null,
      promptScenario: options.promptScenario ?? null,
    }),
  );

  const script = `#!/usr/bin/env bun
const decoder = new TextDecoder();
const { appendFileSync, existsSync, readFileSync } = await import("node:fs");
const cfg = JSON.parse(readFileSync(${JSON.stringify(configPath)}, "utf8"));
const log = (name, value) => appendFileSync(${JSON.stringify(dir)} + "/" + name, JSON.stringify(value) + "\\n");
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");

for (const line of cfg.stderrWarnings) process.stderr.write(line + "\\n");

const SESSION_ID = "mvs_5e65e5523c0d40b686644c16f11c96df";
let materialized = false;
let boundToolPolicy = undefined;
let activePrompt = undefined;
let buffer = "";

for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk);
  let at = buffer.indexOf("\\n");
  while (at !== -1) {
    const msg = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    at = buffer.indexOf("\\n");

    if (msg.method === "initialize") {
      const methods = [
        "mcode/session/steer",
        "mcode/session/turn_status",
        "mcode/session/tools",
        "session/history",
        ...(cfg.advertiseDelegation
          ? [
              "mcode/session/delegation/get",
              "mcode/session/delegation/stop",
              "mcode/session/delegation/message",
              "mcode/session/delegation/transcript",
            ]
          : []),
      ];
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          authMethods: ${JSON.stringify(FOUR_AUTH_METHODS)},
          _meta: { "minimax-code/extensions": { version: 1, methods, notifications: [] } },
        },
      });
    } else if (msg.method === "session/new") {
      log("session-new.log", msg.params);
      boundToolPolicy = msg.params._meta?.["minimax-code/toolPolicy"];
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: SESSION_ID, modes: {}, configOptions: [] } });
    } else if (msg.method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
    } else if (msg.method === "mcode/session/tools") {
      const catalog = [{ name: "read", source: "builtin" }, { name: "bash", source: "builtin" }];
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          policy: boundToolPolicy ? { mode: "allow", allow: boundToolPolicy.allow, servers: [] } : { mode: "legacy" },
          catalog,
          effective: boundToolPolicy ? boundToolPolicy.allow : catalog.map((t) => t.name),
        },
      });
    } else if (msg.method === "mcode/session/delegation/get") {
      log("delegation.log", { method: msg.method, params: msg.params });
      const extra = Object.keys(msg.params).find((k) => k !== "sessionId" && k !== "_meta");
      if (extra) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: extra + " is not supported by this method." } });
        continue;
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          snapshot: {
            schemaVersion: 1,
            rootSessionId: msg.params.sessionId,
            members: materialized ? [{ sessionId: "mvs_child1", status: "running" }] : [],
          },
        },
      });
    } else if (msg.method === "mcode/session/delegation/stop") {
      log("delegation.log", { method: msg.method, params: msg.params });
      const allowed = new Set(["sessionId", "targetSessionId", "_meta"]);
      const extra = Object.keys(msg.params).find((k) => !allowed.has(k));
      if (extra) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: extra + " is not supported by this method." } });
        continue;
      }
      const target = msg.params.targetSessionId;
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          receipt: {
            schemaVersion: 1,
            rootSessionId: msg.params.sessionId,
            ...(target ? { targetSessionId: target } : {}),
            stoppedSessionIds: target ? [target] : ["mvs_child1", "mvs_child2"],
            failedSessionIds: [],
          },
        },
      });
    } else if (msg.method === "mcode/session/delegation/message") {
      log("delegation.log", { method: msg.method, params: msg.params });
      const allowed = new Set(["sessionId", "targetSessionId", "text", "clientRequestId", "_meta"]);
      const extra = Object.keys(msg.params).find((k) => !allowed.has(k));
      if (extra) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: extra + " is not supported by this method." } });
        continue;
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          targetSessionId: msg.params.targetSessionId,
          turnId: "turn_child_1",
          mode: msg.params.clientRequestId === "dup-1" ? "duplicate" : "steered",
        },
      });
    } else if (msg.method === "mcode/session/delegation/transcript") {
      log("delegation.log", { method: msg.method, params: msg.params });
      const allowed = new Set(["sessionId", "targetSessionId", "limit", "before", "_meta"]);
      const extra = Object.keys(msg.params).find((k) => !allowed.has(k));
      if (extra) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: extra + " is not supported by this method." } });
        continue;
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          targetSessionId: msg.params.targetSessionId,
          updates: [
            { sessionUpdate: "user_message_chunk", content: { type: "text", text: "child task" } },
            { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working on it" } },
          ],
          hasMore: true,
          nextCursor: "cur_42",
        },
      });
    } else if (msg.method === "mcode/session/steer") {
      log("steers.log", msg.params);
      if (cfg.steerError) {
        send({ jsonrpc: "2.0", id: msg.id, error: cfg.steerError });
        continue;
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { turnId: "turn_1", mode: "steered" } });
    } else if (msg.method === "session/cancel") {
      log("cancels.log", msg.params);
      if (activePrompt !== undefined) {
        const cancelled = activePrompt;
        activePrompt = undefined;
        if (cancelled.kind === "compact") {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: SESSION_ID,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Compaction cancelled." },
              },
            },
          });
        }
        send({ jsonrpc: "2.0", id: cancelled.id, result: { stopReason: "cancelled" } });
      }
    } else if (msg.method === "session/prompt") {
      materialized = true;
      const text = msg.params.prompt[0].text;
      log("prompts.log", { text });
      const scenarioPath = ${JSON.stringify(join(dir, "scenario.json"))};
      const scenario = existsSync(scenarioPath) ? JSON.parse(readFileSync(scenarioPath, "utf8")) : cfg.promptScenario;
      if (text === "/compact") {
        if (scenario?.compactOutcome === "nothing") {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: SESSION_ID,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "No compaction is needed for this conversation yet." },
              },
            },
          });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          continue;
        }
        if (scenario?.compactOutcome === "deferred") {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: SESSION_ID,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: {
                  type: "text",
                  text: "Compaction is queued behind earlier queued messages and will run when the queue drains.",
                },
              },
            },
          });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          continue;
        }
        activePrompt = { id: msg.id, kind: "compact" };
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: SESSION_ID,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "\\nContext compaction started. Preparing a summary.\\n" },
              _meta: { informational: true, compactionStage: "preparing" },
            },
          },
        });
        continue;
      }
      if (text === "follow-settled-turns") {
        // Simulate followSettledTurns: initial turn + background permission request + continuation turn before end_turn.
        activePrompt = { id: msg.id, kind: "settled" };
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: SESSION_ID,
            update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Started background task. " } },
          },
        });
        send({
          jsonrpc: "2.0",
          id: "bg-perm-1",
          method: "session/request_permission",
          params: {
            sessionId: SESSION_ID,
            toolCall: { toolCallId: "bg-call-1", title: "bash", kind: "execute" },
            options: [
              { optionId: "allow-once", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        continue;
      }
      if (text === "hold-turn") {
        activePrompt = { id: msg.id, kind: "hold" };
        setTimeout(() => {
          if (activePrompt?.id === msg.id) {
            activePrompt = undefined;
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        }, 120);
        continue;
      }
      if (scenario?.stderrDuringTurn) {
        process.stderr.write(scenario.stderrDuringTurn + "\\n");
      }
      if (scenario?.updates) {
        for (const update of scenario.updates) {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESSION_ID, update } });
        }
      }
      if (scenario?.error) {
        send({ jsonrpc: "2.0", id: msg.id, error: scenario.error });
        continue;
      }
      if (scenario?.result) {
        send({ jsonrpc: "2.0", id: msg.id, result: scenario.result });
        continue;
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: SESSION_ID,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + text } },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: { totalTokens: 52441, inputTokens: 52179, outputTokens: 6, thoughtTokens: 120, cachedReadTokens: 256, cachedWriteTokens: 0 },
          _meta: {
            "minimax-code/turn": {
              runId: "acp_turn_abc123",
              turnId: "turn_abc123",
              continuationTurnIds: ["turn_def456"],
              model: {
                providerId: "minimax",
                modelId: "MiniMax-M3.1-Flash",
                variant: "thinking",
                providerSource: "provider",
                providerKind: "minimax-managed",
              },
              durationMs: 5402,
              usageIncomplete: false,
            },
          },
        },
      });
    } else if (msg.method === undefined && msg.id === "bg-perm-1") {
      log("bg-perm.log", msg.result);
      if (activePrompt?.kind === "settled") {
        const doneId = activePrompt.id;
        activePrompt = undefined;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: SESSION_ID,
            update: { sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Background task finished." } },
          },
        });
        send({
          jsonrpc: "2.0",
          id: doneId,
          result: {
            stopReason: "end_turn",
            usage: { totalTokens: 820, inputTokens: 700, outputTokens: 120 },
            _meta: {
              "minimax-code/turn": {
                runId: "acp_turn_bg",
                turnId: "turn_initial",
                continuationTurnIds: ["turn_followup_1"],
                durationMs: 1800,
                usageIncomplete: false,
              },
            },
          },
        });
      }
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
}
`;

  const binary = join(dir, "ncode");
  await writeFile(binary, script);
  await chmod(binary, 0o755);
  return ncodeControl({
    mode: "full",
    harness: harnessId("ncode-08b86dcf"),
    binary,
  });
}

describe("1. initialize & authenticate — 4 region-aware authMethods + delegation extension methods", () => {
  test("parses all 4 region-aware authMethods (terminal + env_var with MCODE_PROVIDER_API_KEY) and maps regions", () => {
    const reply = {
      protocolVersion: 1,
      authMethods: [
        ...FOUR_AUTH_METHODS,
        // Future unknown method is ignored safely by ncodeAuthMethods without crashing.
        { type: "agent", id: "future-oauth", name: "Future OAuth" },
      ],
      _meta: {
        "minimax-code/extensions": {
          version: 1,
          methods: [...NCODE_METHODS, SESSION_HISTORY],
          notifications: [],
        },
      },
    };

    expect(Acp.InitializeResponse.safeParse(reply).success).toBe(true);
    const methods = ncodeAuthMethods(reply);
    expect(methods).toHaveLength(4);
    expect(methods.map((m) => m.id)).toEqual([...NCODE_AUTH_METHOD_IDS]);

    const apiKeyMethods = methods.filter((m) => m.type === "env_var");
    expect(apiKeyMethods).toHaveLength(2);
    for (const method of apiKeyMethods) {
      expect(method.vars?.[0]?.name).toBe(MCODE_PROVIDER_API_KEY_ENV);
      expect(method.vars?.[0]?.secret).toBe(true);
    }

    expect(ncodeAuthMethodRegion("minimax-code-login")).toBe("cn");
    expect(ncodeAuthMethodRegion("minimax-code-api-key")).toBe("cn");
    expect(ncodeAuthMethodRegion("minimax-code-login-global")).toBe("en");
    expect(ncodeAuthMethodRegion("minimax-code-api-key-global")).toBe("en");

    expect(NCODE_METHODS).toContain(DELEGATION_MESSAGE);
    expect(NCODE_METHODS).toContain(DELEGATION_TRANSCRIPT);
  });
});

describe("2. lazy session/new — deferred materialization and empty pending history", () => {
  test("empty start reserves a pending session without requiring disk persistence, and read-only calls work cleanly", async () => {
    control = await startFakeNcode();
    const started = await control.start({
      prompt: promptFromText(""),
      cwd: dir,
      tools: { allow: ["read"] },
    });
    expect(started.session.native).toBe("mvs_5e65e5523c0d40b686644c16f11c96df");

    // Pending session is NOT on disk / in reading list before first prompt.
    const reading = new NcodeReading({ harness: harnessId("ncode-08b86dcf"), home: dir });
    const listed = [];
    for await (const info of reading.list()) listed.push(info);
    expect(listed).toEqual([]);
    const records = [];
    for await (const rec of reading.read(started.session)) records.push(rec);
    expect(records).toEqual([]);
    expect((await reading.coverage(started.session)).status).toBe("unavailable");

    // Empty session/history page for a pending session parses cleanly.
    expect(SessionHistoryResult.parse({ messages: [], source: "durable", running: false })).toEqual({
      messages: [],
      source: "durable",
      running: false,
    });

    // Read-only extensions (tools & delegation/get) work on a pending session without materializing.
    const tools = await control.toolsOf(started.session);
    expect(tools.policy).toEqual({ mode: "allow", allow: ["read"], servers: [] });
    const delegation = await control.delegationGet(started.session);
    expect(delegation).toEqual({
      snapshot: { schemaVersion: 1, rootSessionId: "mvs_5e65e5523c0d40b686644c16f11c96df", members: [] },
    });

    // Closing a pending session detaches cleanly.
    await control.close(started.session);
    expect(await control.state(started.session)).toBe("unknown");
  });
});

describe("3. session/prompt response (usage + _meta['minimax-code/turn']) & /compact cancel", () => {
  test("parses usage, _meta['minimax-code/turn'], continuationTurnIds, usageIncomplete, and unknown fields", () => {
    const full = parseNcodePromptResponse({
      stopReason: "end_turn",
      usage: {
        totalTokens: 52441,
        inputTokens: 52179,
        outputTokens: 6,
        thoughtTokens: 120,
        cachedReadTokens: 256,
        cachedWriteTokens: 0,
        futureBucket: 99,
      },
      _meta: {
        "minimax-code/turn": {
          runId: "acp_turn_abc123",
          turnId: "turn_abc123",
          continuationTurnIds: ["turn_def456", "turn_ghi789"],
          model: {
            providerId: "minimax",
            modelId: "MiniMax-M3.1-Flash",
            variant: "thinking",
            providerSource: "provider",
            providerKind: "minimax-managed",
            extraModelField: true,
          },
          durationMs: 5402,
          usageIncomplete: false,
          extraTurnField: "ignored",
        },
        "other/meta": { ok: true },
      },
      unknownTopLevelField: "ignored",
    });

    expect(full).toEqual({
      stopReason: "end_turn",
      usage: {
        totalTokens: 52441,
        inputTokens: 52179,
        outputTokens: 6,
        thoughtTokens: 120,
        cachedReadTokens: 256,
        cachedWriteTokens: 0,
      },
      turn: {
        runId: "acp_turn_abc123",
        turnId: "turn_abc123",
        continuationTurnIds: ["turn_def456", "turn_ghi789"],
        model: {
          providerId: "minimax",
          modelId: "MiniMax-M3.1-Flash",
          variant: "thinking",
          providerSource: "provider",
          providerKind: "minimax-managed",
        },
        durationMs: 5402,
        usageIncomplete: false,
      },
    });

    const incomplete = parseNcodePromptResponse({
      stopReason: "end_turn",
      _meta: { "minimax-code/turn": { runId: "r1", turnId: "t1", usageIncomplete: true } },
    });
    expect(incomplete.usage).toBeUndefined();
    expect(incomplete.turn?.usageIncomplete).toBe(true);

    const slash = parseNcodePromptResponse({ stopReason: "cancelled" });
    expect(slash).toEqual({ stopReason: "cancelled" });
  });

  test("long-lived session/prompt with followSettledTurns keeps handling updates and permissions until end_turn", async () => {
    control = await startFakeNcode();
    const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
    const ended = collectTurnEvents(control.life(session));
    await control.send(session, "follow-settled-turns");
    const events = await ended;
    expect(events.at(-1)).toMatchObject({
      kind: "turn-ended",
      outcome: "completed",
      answer: "Started background task. Background task finished.",
    });
    const permReplies = (await readFile(join(dir, "bg-perm.log"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(permReplies).toEqual([{ outcome: { outcome: "selected", optionId: "allow-once" } }]);
  });

  test("cancelling in-flight /compact sends standard session/cancel and leaves session usable for follow-up turns", async () => {
    control = await startFakeNcode();
    const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });

    const cancelledTurn = collectTurnEvents(control.life(session));
    const receipt = await control.send(session, "/compact");
    expect(receipt.status).toBe("started");

    await control.interrupt(session);
    const events = await cancelledTurn;
    expect(events.at(-1)).toMatchObject({
      kind: "turn-ended",
      turn: receipt.turn,
      outcome: "failed",
      diagnostic: "ACP stopped the turn: cancelled",
      failure: { kind: "harness", code: "cancelled" },
    });
    expect(await control.state(session)).toBe("idle");

    const cancels = (await readFile(join(dir, "cancels.log"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(cancels).toEqual([{ sessionId: "mvs_5e65e5523c0d40b686644c16f11c96df" }]);

    // Follow-up prompt works normally after cancelled compaction.
    const nextTurn = collectTurnEvents(control.life(session));
    await control.send(session, "after-cancel");
    const nextEvents = await nextTurn;
    expect(nextEvents.at(-1)).toMatchObject({
      kind: "turn-ended",
      outcome: "completed",
      answer: "ok:after-cancel",
    });
  });

  test("/compact handles NOTHING_TO_COMPACT and LOCAL_COMPACTION_DEFERRED as clean end_turn text output", async () => {
    control = await startFakeNcode();
    const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });

    await writeFile(join(dir, "scenario.json"), JSON.stringify({ compactOutcome: "nothing" }));
    const first = collectTurnEvents(control.life(session));
    await control.send(session, "/compact");
    expect((await first).at(-1)).toMatchObject({
      kind: "turn-ended",
      outcome: "completed",
      answer: "No compaction is needed for this conversation yet.",
    });

    await writeFile(join(dir, "scenario.json"), JSON.stringify({ compactOutcome: "deferred" }));
    const second = collectTurnEvents(control.life(session));
    await control.send(session, "/compact");
    expect((await second).at(-1)).toMatchObject({
      kind: "turn-ended",
      outcome: "completed",
      answer: "Compaction is queued behind earlier queued messages and will run when the queue drains.",
    });
  });
});

describe("4. structured busy & queue-paused error.data", () => {
  test.each([
    [
      { code: "local_session_busy", retryable: true, reason: "turn-wait-timeout" },
      { kind: "overloaded", code: "local_session_busy:turn-wait-timeout" },
      "Ncode session remained busy past the wait timeout",
    ],
    [
      { code: "local_session_busy", retryable: true, reason: "turn-running-elsewhere" },
      { kind: "overloaded", code: "local_session_busy:turn-running-elsewhere" },
      "Ncode session has an active turn owned by another process",
    ],
    [
      { code: "local_session_busy", retryable: true, reason: "runtime-busy" },
      { kind: "overloaded", code: "local_session_busy:runtime-busy" },
      "Ncode session remained busy after automatic retry",
    ],
    [
      { code: "local_session_busy", retryable: false, reason: "turn-awaiting-decision" },
      { kind: "harness", code: "local_session_busy:turn-awaiting-decision" },
      "Ncode session is waiting on a pending decision",
    ],
    [
      { code: "local_session_queue_paused", retryable: false },
      { kind: "harness", code: "local_session_queue_paused" },
      "Ncode session queue is paused",
    ],
  ] as const)("maps -32603 %p cleanly on session/prompt", async (data, expectedFailure, expectedDiagnostic) => {
    const parsed = parseNcodeSessionError(-32603, data);
    expect(parsed).toBeDefined();
    expect(ncodeSessionErrorFailure(parsed!)).toEqual(expectedFailure);
    expect(ncodeSessionErrorDiagnostic(parsed!)).toBe(expectedDiagnostic);

    control = await startFakeNcode({
      promptScenario: {
        error: { code: -32603, message: "Internal error: raw details should not leak", data },
      },
    });
    const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
    const ended = collectTurnEvents(control.life(session));
    await control.send(session, "trigger-busy");
    expect((await ended).at(-1)).toEqual({
      kind: "turn-ended",
      turn: 1,
      at: expect.any(Number),
      outcome: "failed",
      diagnostic: expectedDiagnostic,
      failure: expectedFailure,
    });
  });

  test.each(["prompt-turn-stopping", "prompt-turn-settling"] as const)(
    "steer refusal with reason %s falls through to queue/new session/prompt instead of InputPossiblySent",
    async (reason) => {
      const parsed = parseNcodeSessionError(-32603, { code: "local_session_busy", retryable: true, reason });
      expect(isSteerNotTakenError(parsed)).toBe(true);

      control = await startFakeNcode({
        steerError: {
          code: -32603,
          message: "Internal error: turn is not steerable",
          data: { code: "local_session_busy", retryable: true, reason },
        },
      });
      const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
      const twoTurns = collectTurnEvents(control.life(session), 2);
      const first = await control.send(session, "hold-turn");
      expect(first.status).toBe("started");

      const second = await control.send(session, "follow-up-after-steer-refusal", { into: "turn" });
      expect(second).toMatchObject({ status: "queued", turn: 2 });

      const events = await twoTurns;
      const ended = events.filter((e) => e.kind === "turn-ended");
      expect(ended).toHaveLength(2);
      expect(ended[1]).toMatchObject({
        kind: "turn-ended",
        turn: 2,
        outcome: "completed",
        answer: "ok:follow-up-after-steer-refusal",
      });
    },
  );

  test("unstructured -32603 steer error still reports InputPossiblySent", async () => {
    expect(isSteerNotTakenError(parseNcodeSessionError(-32603, "unexpected string"))).toBe(false);
    control = await startFakeNcode({
      steerError: { code: -32603, message: "Internal error", data: "receipt failed" },
    });
    const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
    await control.send(session, "hold-turn");
    await expect(control.send(session, "ambiguous", { into: "turn" })).rejects.toMatchObject({
      code: "InputPossiblySent",
    });
  });
});

describe("5. session/update informational chunks & parallel anonymous tool calls", () => {
  test("ncodeMarks parses compactionStage, subscriptionStatus, severity, nextRetryAtMs and preserves informational on unknown future values", () => {
    for (const stage of ["preparing", "installed", "failed"] as const) {
      const update = Acp.SessionUpdate.parse({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `stage ${stage}` },
        _meta: { informational: true, compactionStage: stage },
      });
      expect(ncodeMarks(update)).toEqual({
        informational: true,
        permission: undefined,
        compactionStage: stage,
      });
    }

    const waiting = Acp.SessionUpdate.parse({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "waiting for quota" },
      _meta: {
        informational: true,
        severity: "warning",
        subscriptionStatus: "waiting",
        nextRetryAtMs: 1795990000000,
      },
    });
    expect(ncodeMarks(waiting)).toEqual({
      informational: true,
      permission: undefined,
      severity: "warning",
      subscription: { status: "waiting", nextRetryAtMs: 1795990000000 },
    });

    const recovered = Acp.SessionUpdate.parse({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "resumed" },
      _meta: { informational: true, severity: "info", subscriptionStatus: "recovered" },
    });
    expect(ncodeMarks(recovered)).toEqual({
      informational: true,
      permission: undefined,
      severity: "info",
      subscription: { status: "recovered" },
    });

    // Future unknown sub-field values must never strip `informational: true`.
    const future = Acp.SessionUpdate.parse({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "future notice" },
      _meta: { informational: true, severity: "notice", compactionStage: "verifying" },
    });
    expect(ncodeMarks(future)).toEqual({ informational: true, permission: undefined });
  });

  test("informational chunks never pollute plain turn answer or structured ask(), while emitting activity keep-alives", async () => {
    control = await startFakeNcode({
      promptScenario: {
        updates: [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "\nContext compaction started. Preparing a summary.\n" },
            _meta: { informational: true, compactionStage: "preparing" },
          },
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "\nContext compacted.\n" },
            _meta: { informational: true, compactionStage: "installed" },
          },
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "\nWaiting for quota window...\n" },
            _meta: {
              informational: true,
              severity: "warning",
              subscriptionStatus: "waiting",
              nextRetryAtMs: 1795990000000,
            },
          },
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "\nQuota window recovered.\n" },
            _meta: { informational: true, severity: "info", subscriptionStatus: "recovered" },
          },
          {
            sessionUpdate: "agent_message_chunk",
            messageId: "msg-final",
            content: { type: "text", text: '{"answer":"clean"}' },
          },
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "\nCompaction failed.\n" },
            _meta: { informational: true, compactionStage: "failed" },
          },
        ],
        result: {
          stopReason: "end_turn",
          usage: { totalTokens: 1200, inputTokens: 1000, outputTokens: 100, cachedReadTokens: 100 },
          _meta: { "minimax-code/turn": { runId: "r1", turnId: "t1", durationMs: 500, usageIncomplete: false } },
        },
      },
    });
    const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });

    // Plain turn: informational chunks emit activity, answer is strictly the assistant text.
    const plain = collectTurnEvents(control.life(session));
    await control.send(session, "plain");
    const plainEvents = await plain;
    expect(plainEvents.filter((e) => e.kind === "activity" && e.detail === "informational")).toHaveLength(5);
    expect(plainEvents.at(-1)).toMatchObject({
      kind: "turn-ended",
      outcome: "completed",
      answer: '{"answer":"clean"}',
    });

    // Structured ask(): JSON answer is unpolluted by interleaved informational chunks.
    const asked = await control.ask(session, {
      prompt: promptFromText("structured"),
      schema: z.object({ answer: z.string() }),
    });
    expect(asked.value).toEqual({ answer: "clean" });
  });

  test("parallel anonymous tool calls with synthetic toolCallIds and same title/name stay distinct", async () => {
    control = await startFakeNcode({
      promptScenario: {
        updates: [
          {
            sessionUpdate: "tool_call",
            toolCallId: "minimax-code-tool-1",
            title: "bash",
            name: "bash",
            kind: "execute",
            status: "in_progress",
            _meta: {
              "minimax-code/permission": {
                decision: "allow",
                decidedBy: "rule",
                ruleKind: "builtin",
                mode: "auto",
                reason: "first call",
              },
            },
          },
          {
            sessionUpdate: "tool_call",
            toolCallId: "minimax-code-tool-2",
            title: "bash",
            name: "bash",
            kind: "execute",
            status: "in_progress",
            _meta: {
              "minimax-code/permission": {
                decision: "deny",
                decidedBy: "classifier",
                ruleKind: null,
                mode: "auto",
                reason: "second call",
              },
            },
          },
          { sessionUpdate: "tool_call_update", toolCallId: "minimax-code-tool-1", status: "completed" },
          { sessionUpdate: "tool_call_update", toolCallId: "minimax-code-tool-2", status: "failed" },
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "both tracked" } },
        ],
        result: { stopReason: "end_turn" },
      },
    });
    const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
    const ended = collectTurnEvents(control.life(session));
    await control.send(session, "parallel-tools");
    const events = await ended;
    const permissions = events.flatMap((e) => (e.kind === "tool-call" && e.permission !== undefined ? [e.permission] : []));
    expect(permissions).toEqual([
      { decision: "allow", decidedBy: "rule", ruleKind: "builtin", mode: "auto" },
      { decision: "deny", decidedBy: "classifier", ruleKind: null, mode: "auto" },
    ]);
    expect(events.filter((e) => e.kind === "tool-call")).toEqual([
      expect.objectContaining({ kind: "tool-call", callId: "minimax-code-tool-1", name: "bash", category: "shell" }),
      expect.objectContaining({ kind: "tool-call", callId: "minimax-code-tool-2", name: "bash", category: "shell" }),
    ]);
    expect(events.filter((e) => e.kind === "tool-result" && e.detail === "tool_call_update")).toEqual([
      expect.objectContaining({ kind: "tool-result", callId: "minimax-code-tool-1", name: "bash", category: "shell", ok: true }),
      expect.objectContaining({ kind: "tool-result", callId: "minimax-code-tool-2", name: "bash", category: "shell", ok: false }),
    ]);
  });
});

describe("6. delegation extensions (mcode/session/delegation/*) & strict parameter allowlists", () => {
  test("strict parameter schemas reject unknown top-level keys and out-of-range transcript limits", () => {
    expect(DelegationGetParams.safeParse({ sessionId: "mvs_root", extra: 1 }).success).toBe(false);
    expect(DelegationGetParams.safeParse({ sessionId: "mvs_root", _meta: { trace: 1 } }).success).toBe(true);

    expect(DelegationStopParams.safeParse({ sessionId: "mvs_root", extra: 1 }).success).toBe(false);
    expect(DelegationStopParams.safeParse({ sessionId: "mvs_root", targetSessionId: "mvs_child" }).success).toBe(true);

    expect(
      DelegationMessageParams.safeParse({
        sessionId: "mvs_root",
        targetSessionId: "mvs_child",
        text: "focus",
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      DelegationMessageParams.safeParse({
        sessionId: "mvs_root",
        targetSessionId: "mvs_child",
        text: "focus",
        clientRequestId: "req-1",
      }).success,
    ).toBe(true);

    expect(
      DelegationTranscriptParams.safeParse({
        sessionId: "mvs_root",
        targetSessionId: "mvs_child",
        limit: 0,
      }).success,
    ).toBe(false);
    expect(
      DelegationTranscriptParams.safeParse({
        sessionId: "mvs_root",
        targetSessionId: "mvs_child",
        limit: 101,
      }).success,
    ).toBe(false);
    expect(
      DelegationTranscriptParams.safeParse({
        sessionId: "mvs_root",
        targetSessionId: "mvs_child",
        limit: 1.5,
      }).success,
    ).toBe(false);
    expect(
      DelegationTranscriptParams.safeParse({
        sessionId: "mvs_root",
        targetSessionId: "mvs_child",
        limit: 50,
        before: "cur_1",
        extra: "nope",
      }).success,
    ).toBe(false);
    expect(
      DelegationTranscriptParams.safeParse({
        sessionId: "mvs_root",
        targetSessionId: "mvs_child",
        limit: 100,
        before: "cur_1",
      }).success,
    ).toBe(true);

    // Payload builders strip extraneous properties from runtime objects.
    expect(
      Object.keys(delegationGetParams({ sessionId: "mvs_root", extra: 1 } as unknown as { sessionId: string })),
    ).toEqual(["sessionId"]);
    expect(
      Object.keys(
        delegationStopParams({
          sessionId: "mvs_root",
          targetSessionId: "mvs_child",
          extra: 1,
        } as unknown as { sessionId: string; targetSessionId: string }),
      ),
    ).toEqual(["sessionId", "targetSessionId"]);
    expect(
      Object.keys(
        delegationMessageParams({
          sessionId: "mvs_root",
          targetSessionId: "mvs_child",
          text: "hi",
          extra: 1,
        } as unknown as { sessionId: string; targetSessionId: string; text: string }),
      ),
    ).toEqual(["sessionId", "targetSessionId", "text"]);
    expect(
      Object.keys(
        delegationTranscriptParams({
          sessionId: "mvs_root",
          targetSessionId: "mvs_child",
          limit: 25,
          before: "cur_1",
          extra: 1,
        } as unknown as { sessionId: string; targetSessionId: string; limit: number; before: string }),
      ),
    ).toEqual(["sessionId", "targetSessionId", "limit", "before"]);
  });

  test("control methods send strictly allowlisted payloads for get, targeted/untargeted stop, message, and transcript", async () => {
    control = await startFakeNcode();
    const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });

    const snap = await control.delegationGet(session);
    expect(snap.snapshot.rootSessionId).toBe(session.native);

    const stopAll = await control.delegationStop(session);
    expect(stopAll.receipt).toEqual({
      schemaVersion: 1,
      rootSessionId: session.native,
      stoppedSessionIds: ["mvs_child1", "mvs_child2"],
      failedSessionIds: [],
    });

    const stopOne = await control.delegationStop(session, { targetSessionId: "mvs_child1" });
    expect(stopOne.receipt).toEqual({
      schemaVersion: 1,
      rootSessionId: session.native,
      targetSessionId: "mvs_child1",
      stoppedSessionIds: ["mvs_child1"],
      failedSessionIds: [],
    });

    const steered = await control.delegationMessage(session, {
      targetSessionId: "mvs_child1",
      text: "Focus only on packages/tui",
      clientRequestId: "req-1",
    });
    expect(steered).toEqual({ targetSessionId: "mvs_child1", turnId: "turn_child_1", mode: "steered" });

    const duplicate = await control.delegationMessage(session, {
      targetSessionId: "mvs_child1",
      text: "Focus only on packages/tui",
      clientRequestId: "dup-1",
    });
    expect(duplicate).toEqual({ targetSessionId: "mvs_child1", turnId: "turn_child_1", mode: "duplicate" });

    const transcript = await control.delegationTranscript(session, {
      targetSessionId: "mvs_child1",
      limit: 50,
      before: "cur_10",
    });
    expect(transcript.targetSessionId).toBe("mvs_child1");
    expect(transcript.hasMore).toBe(true);
    expect(transcript.nextCursor).toBe("cur_42");
    expect(transcript.updates).toHaveLength(2);

    const sent = (await readFile(join(dir, "delegation.log"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(sent).toEqual([
      { method: DELEGATION_GET, params: { sessionId: session.native } },
      { method: DELEGATION_STOP, params: { sessionId: session.native } },
      { method: DELEGATION_STOP, params: { sessionId: session.native, targetSessionId: "mvs_child1" } },
      {
        method: DELEGATION_MESSAGE,
        params: {
          sessionId: session.native,
          targetSessionId: "mvs_child1",
          text: "Focus only on packages/tui",
          clientRequestId: "req-1",
        },
      },
      {
        method: DELEGATION_MESSAGE,
        params: {
          sessionId: session.native,
          targetSessionId: "mvs_child1",
          text: "Focus only on packages/tui",
          clientRequestId: "dup-1",
        },
      },
      {
        method: DELEGATION_TRANSCRIPT,
        params: {
          sessionId: session.native,
          targetSessionId: "mvs_child1",
          limit: 50,
          before: "cur_10",
        },
      },
    ]);
  });

  test("refuses delegation methods with Unsupported when the agent does not advertise them", async () => {
    control = await startFakeNcode({ advertiseDelegation: false });
    const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
    await expect(control.delegationGet(session)).rejects.toBeInstanceOf(Unsupported);
    await expect(control.delegationStop(session)).rejects.toBeInstanceOf(Unsupported);
    await expect(control.delegationMessage(session, { targetSessionId: "mvs_c", text: "hi" })).rejects.toBeInstanceOf(Unsupported);
    await expect(control.delegationTranscript(session, { targetSessionId: "mvs_c" })).rejects.toBeInstanceOf(Unsupported);
  });
});

describe("7. advisory startup stderr & preserved per-session contracts", () => {
  test("advisory localized stderr config warnings at startup and during turns never break transport", async () => {
    control = await startFakeNcode({
      stderrWarnings: [
        "Warning: ~/.minimax/config.yaml is empty; using defaults.",
        "警告：配置文件格式无效，已回退到默认配置。",
        "{not valid json-rpc on stderr}",
      ],
      promptScenario: {
        stderrDuringTurn: "Warning: could not persist region preference",
      },
    });
    const { session } = await control.start({
      prompt: promptFromText(""),
      cwd: dir,
      mode: "auto",
      tools: { allow: ["read", "bash"] },
    });

    // Preserved per-session permissionMode and toolPolicy on session/new.
    const [newParams] = (await readFile(join(dir, "session-new.log"), "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(newParams._meta).toEqual({
      "minimax-code/permissionMode": "auto",
      "minimax-code/toolPolicy": { allow: ["read", "bash"] },
    });

    const ended = collectTurnEvents(control.life(session));
    await control.send(session, "hello");
    const events = await ended;
    expect(events.some((e) => e.kind === "unknown")).toBe(false);
    expect(events.at(-1)).toMatchObject({
      kind: "turn-ended",
      outcome: "completed",
      answer: "ok:hello",
    });
  });
});
