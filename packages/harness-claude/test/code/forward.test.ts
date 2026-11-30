import { describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

import { forwardModel, installTurnForwarding } from "../../src/code/acp/forward.ts";
import type { ForwardedQuery } from "../../src/code/acp/forward.ts";

interface SentNotification {
  readonly method: string;
  readonly params: unknown;
}

function makeQuery(steps: Array<() => Promise<IteratorResult<SDKMessage, unknown>>>): ForwardedQuery {
  let index = 0;
  return {
    next: async () => {
      const step = steps[index++];
      if (step === undefined) return { done: true, value: undefined };
      return await step();
    },
  };
}

function makeAgent(query: ForwardedQuery) {
  const notifications: SentNotification[] = [];
  const agent = {
    sessions: {
      "sess-1": { query },
    },
    client: {
      extNotification: async (method: string, params: unknown) => {
        notifications.push({ method, params });
      },
    },
  };
  return { agent, notifications };
}

describe("forwardModel", () => {
  test("forwards system/init model and isolates per-turn state across result messages", async () => {
    const query = makeQuery([
      async () => ({ done: false, value: { type: "system", subtype: "init", model: "claude-sonnet-4-6" } as unknown as SDKMessage }),
      async () => ({
        done: false,
        value: { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Date.now() + 60_000 } } as unknown as SDKMessage,
      }),
      async () => ({
        done: false,
        value: { type: "assistant", error: "rate_limit", message: { content: [] } } as unknown as SDKMessage,
      }),
      async () => ({
        done: false,
        value: { type: "result", subtype: "error_during_execution", is_error: true, errors: [] } as unknown as SDKMessage,
      }),
      // Turn 2: no rate_limit_event; assistant rate_limit must NOT inherit turn 1 resetsAt,
      // and result failure must NOT be suppressed by turn 1 reportedFailure.
      async () => ({
        done: false,
        value: { type: "assistant", error: "rate_limit", message: { content: [] } } as unknown as SDKMessage,
      }),
      async () => ({
        done: false,
        value: { type: "result", subtype: "error_during_execution", is_error: true, errors: [] } as unknown as SDKMessage,
      }),
      // Turn 3: pure result failure after clean turn 2 reset.
      async () => ({
        done: false,
        value: { type: "result", subtype: "error_max_turns", is_error: true, errors: [] } as unknown as SDKMessage,
      }),
    ]);

    const { agent, notifications } = makeAgent(query);
    forwardModel(agent, "sess-1");

    for (let i = 0; i < 7; i++) await query.next();

    expect(notifications[0]).toEqual({
      method: "_niwa/session_model",
      params: { sessionId: "sess-1", model: "claude-sonnet-4-6" },
    });
    expect(notifications[1]).toMatchObject({
      method: "_niwa/turn_failure",
      params: { sessionId: "sess-1", failure: { kind: "rate-limit", code: "rate_limit" } },
    });
    expect((notifications[1]!.params as { failure: { retryAfterMs?: number } }).failure.retryAfterMs).toBeGreaterThan(0);
    // Turn 1 result did not emit duplicate claudeResultFailure; Turn 2 assistant had no retryAfterMs.
    expect(notifications[3]).toEqual({
      method: "_niwa/turn_failure",
      params: { sessionId: "sess-1", failure: { kind: "rate-limit", code: "rate_limit" } },
    });
    expect("retryAfterMs" in (notifications[3]!.params as { failure: Record<string, unknown> }).failure).toBe(false);
    // Turn 3 result emitted because reportedFailure was reset on Turn 2 result.
    expect(notifications[4]).toEqual({
      method: "_niwa/turn_failure",
      params: { sessionId: "sess-1", failure: { kind: "harness", code: "error_max_turns" } },
    });
    expect(notifications).toHaveLength(5);
  });

  test("resets per-turn state when query.next() returns done: true without a result", async () => {
    const query = makeQuery([
      async () => ({
        done: false,
        value: { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Date.now() + 30_000 } } as unknown as SDKMessage,
      }),
      async () => ({ done: true, value: undefined }),
      // Next turn arrives on the same wrapped query after done: true reset.
      async () => ({
        done: false,
        value: { type: "result", subtype: "error_max_budget_usd", is_error: true, errors: [] } as unknown as SDKMessage,
      }),
    ]);

    const { agent, notifications } = makeAgent(query);
    forwardModel(agent, "sess-1");

    await query.next();
    await query.next();
    await query.next();

    expect(notifications).toHaveLength(2);
    expect(notifications[1]).toEqual({
      method: "_niwa/turn_failure",
      params: { sessionId: "sess-1", failure: { kind: "quota", code: "error_max_budget_usd" } },
    });
  });

  test("resets per-turn state when query.next() throws", async () => {
    const query = makeQuery([
      async () => ({
        done: false,
        value: { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Date.now() + 30_000 } } as unknown as SDKMessage,
      }),
      async () => {
        throw new Error("stream read failed");
      },
      // Next call sees fresh state: assistant rate_limit has no stale retryAfterMs and result is not suppressed.
      async () => ({
        done: false,
        value: { type: "result", subtype: "error_during_execution", is_error: true, errors: [] } as unknown as SDKMessage,
      }),
    ]);

    const { agent, notifications } = makeAgent(query);
    forwardModel(agent, "sess-1");

    await query.next();
    await expect(query.next()).rejects.toThrow("stream read failed");
    await query.next();

    expect(notifications).toHaveLength(2);
    expect(notifications[1]).toEqual({
      method: "_niwa/turn_failure",
      params: { sessionId: "sess-1", failure: { kind: "harness", code: "error_during_execution" } },
    });
  });

  test("ignores empty init model and forwards structured terminal_reason from result errors", async () => {
    const query = makeQuery([
      async () => ({ done: false, value: { type: "system", subtype: "init", model: "" } as unknown as SDKMessage }),
      async () => ({
        done: false,
        value: {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          terminal_reason: "prompt_too_long",
          errors: [],
        } as unknown as SDKMessage,
      }),
    ]);
    const { agent, notifications } = makeAgent(query);
    forwardModel(agent, "sess-1");

    await query.next();
    await query.next();

    expect(notifications).toEqual([
      {
        method: "_niwa/turn_failure",
        params: { sessionId: "sess-1", failure: { kind: "context-limit", code: "prompt_too_long" } },
      },
    ]);
  });

  test("forwards per-turn _niwa/turn_usage from SDK result usage and cost delta", async () => {
    const query = makeQuery([
      async () => ({ done: false, value: { type: "system", subtype: "init", model: "claude-sonnet-4-6" } as unknown as SDKMessage }),
      async () => ({
        done: false,
        value: {
          type: "result",
          subtype: "success",
          is_error: false,
          result: "ok",
          total_cost_usd: 0.04,
          usage: { input_tokens: 300, output_tokens: 50, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
          modelUsage: { "claude-sonnet-4-6": { contextWindow: 200_000 } },
        } as unknown as SDKMessage,
      }),
      async () => ({
        done: false,
        value: {
          type: "result",
          subtype: "success",
          is_error: false,
          result: "ok2",
          total_cost_usd: 0.09,
          usage: { input_tokens: 200, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          modelUsage: { "claude-sonnet-4-6": { contextWindow: 200_000 } },
        } as unknown as SDKMessage,
      }),
    ]);
    const { agent, notifications } = makeAgent(query);
    forwardModel(agent, "sess-1");

    await query.next();
    await query.next();
    await query.next();

    expect(notifications).toEqual([
      { method: "_niwa/session_model", params: { sessionId: "sess-1", model: "claude-sonnet-4-6" } },
      {
        method: "_niwa/turn_usage",
        params: {
          sessionId: "sess-1",
          usage: {
            input: 300,
            output: 50,
            cachedRead: 100,
            cachedWrite: 20,
            total: 470,
            contextWindow: 200_000,
            costUsd: 0.04,
            model: "claude-sonnet-4-6",
            scope: "turn",
          },
        },
      },
      {
        method: "_niwa/turn_usage",
        params: {
          sessionId: "sess-1",
          usage: {
            input: 200,
            output: 40,
            cachedRead: 0,
            cachedWrite: 0,
            total: 240,
            contextWindow: 200_000,
            costUsd: 0.05,
            model: "claude-sonnet-4-6",
            scope: "turn",
          },
        },
      },
    ]);
  });
});

describe("installTurnForwarding", () => {
  test("resets per-turn state at prompt turn boundaries even when prompt throws mid-turn before result", async () => {
    const notifications: SentNotification[] = [];
    const query = makeQuery([
      // Turn 1: emits rate_limit_event then synthetic assistant message that causes prompt() to throw before result.
      async () => ({
        done: false,
        value: { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Date.now() + 30_000 } } as unknown as SDKMessage,
      }),
      async () => ({
        done: false,
        value: { type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: "Please run /login" }] } } as unknown as SDKMessage,
      }),
      // Turn 2: fresh prompt runs without inheriting Turn 1's reportedFailure or rejectedRateLimit.
      async () => ({
        done: false,
        value: { type: "assistant", error: "rate_limit", message: { content: [] } } as unknown as SDKMessage,
      }),
      async () => ({
        done: false,
        value: { type: "result", subtype: "error_during_execution", is_error: true, errors: [] } as unknown as SDKMessage,
      }),
    ]);

    class FakeAgent {
      sessions: Record<string, { query: ForwardedQuery } | undefined> = {};
      client = {
        extNotification: async (method: string, params: unknown) => {
          notifications.push({ method, params });
        },
      };

      async newSession(_params: Record<string, unknown>) {
        this.sessions["sess-1"] = { query };
        return { sessionId: "sess-1" };
      }

      async loadSession(params: { sessionId: string }) {
        this.sessions[params.sessionId] = { query };
        return { sessionId: params.sessionId };
      }

      async prompt(params: { sessionId: string }) {
        const current = this.sessions[params.sessionId]!.query;
        while (true) {
          const step = await current.next();
          if (step.done) break;
          const msg = step.value as { type: string; message?: { model?: string; content?: Array<{ text?: string }> } };
          if (msg.type === "assistant" && msg.message?.model === "<synthetic>") {
            throw new Error("Authentication required");
          }
          if (msg.type === "result") return { stopReason: "end_turn" };
        }
        return { stopReason: "end_turn" };
      }
    }

    installTurnForwarding(FakeAgent.prototype as unknown as Parameters<typeof installTurnForwarding>[0]);
    const agent = new FakeAgent();
    await agent.newSession({});

    await expect(agent.prompt({ sessionId: "sess-1" })).rejects.toThrow("Authentication required");
    await agent.prompt({ sessionId: "sess-1" });

    expect(notifications).toHaveLength(2);
    expect((notifications[0]!.params as { failure: { retryAfterMs?: number } }).failure.retryAfterMs).toBeGreaterThan(0);
    // Turn 2 assistant rate_limit must NOT reuse Turn 1's resetsAt.
    expect(notifications[1]).toEqual({
      method: "_niwa/turn_failure",
      params: { sessionId: "sess-1", failure: { kind: "rate-limit", code: "rate_limit" } },
    });
    expect("retryAfterMs" in (notifications[1]!.params as { failure: Record<string, unknown> }).failure).toBe(false);
  });
});
