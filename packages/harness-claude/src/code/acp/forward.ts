import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

import { modelName } from "@niwa-labs/harness";
import type { ModelName } from "@niwa-labs/harness";

import { claudeAssistantFailure, claudeRateLimitFailure, claudeResultFailure } from "../../failure.ts";
import type { ClaudeRateLimitSnapshot } from "../../failure.ts";
import { claudeResultUsage } from "../../usage.ts";

/** Minimal query surface wrapped by `forwardModel`. */
export interface ForwardedQuery {
  next: (...args: [] | [undefined]) => Promise<IteratorResult<unknown, unknown>>;
}

/** Minimal ACP session shape holding a wrapped query. */
export interface ForwardedSession {
  readonly query?: ForwardedQuery;
}

/** Minimal ACP agent shape needed to forward model and failure notifications. */
export interface ForwardedAgent {
  readonly sessions: Record<string, ForwardedSession | undefined>;
  readonly client: {
    extNotification(method: string, params: unknown): Promise<unknown>;
  };
}

/** Prototype hooks installed on `ClaudeAcpAgent.prototype` (or a test double). */
export interface TurnForwardingPrototype<
  TNewParams = never,
  TLoadParams extends { readonly sessionId: string } = { readonly sessionId: string },
  TPromptParams extends { readonly sessionId: string } = { readonly sessionId: string },
> extends ForwardedAgent {
  newSession(params: TNewParams): Promise<{ readonly sessionId: string }>;
  loadSession(params: TLoadParams): Promise<unknown>;
  prompt(params: TPromptParams): Promise<unknown>;
}

const turnResetters = new WeakMap<ForwardedSession, () => void>();

/** Clear any per-turn rate-limit/failure latch held for `sessionId`. */
export function resetForwardedTurn(agent: ForwardedAgent, sessionId: string): void {
  const session = agent.sessions[sessionId];
  if (session !== undefined) turnResetters.get(session)?.();
}

/**
 * Forward the session's `system/init` model and structured SDK turn-failure notifications
 * to the ACP client while isolating per-turn closure state across all turn exit paths.
 */
export function forwardModel(agent: ForwardedAgent, sessionId: string): () => void {
  const session = agent.sessions[sessionId];
  const query = session?.query;
  if (session === undefined || query === undefined) {
    throw new Error(`the Claude Code ACP adapter made no session ${sessionId} to report the model of`);
  }
  const next = query.next.bind(query);
  let sessionModel: ModelName | undefined;
  let lastTotalCostUsd: number | undefined;
  let rejectedRateLimit: ClaudeRateLimitSnapshot | undefined;
  let reportedFailure = false;
  const resetTurnState = (): void => {
    rejectedRateLimit = undefined;
    reportedFailure = false;
  };
  turnResetters.set(session, resetTurnState);

  query.next = async (...args) => {
    let step: IteratorResult<unknown, unknown>;
    try {
      step = await next(...args);
    } catch (error) {
      resetTurnState();
      throw error;
    }
    if (step.done === true || step.value === undefined) {
      resetTurnState();
      return step;
    }
    const msg = step.value as SDKMessage;
    if (msg.type === "system" && msg.subtype === "init") {
      if (typeof msg.model === "string" && msg.model !== "") {
        sessionModel = modelName(msg.model);
        void agent.client.extNotification("_niwa/session_model", { sessionId, model: msg.model }).catch(() => {});
      }
    } else if (msg.type === "rate_limit_event" && msg.rate_limit_info.status === "rejected") {
      rejectedRateLimit = msg.rate_limit_info;
      const failure = claudeRateLimitFailure(msg.rate_limit_info);
      if (failure !== undefined) {
        reportedFailure = true;
        await agent.client.extNotification("_niwa/turn_failure", { sessionId, failure }).catch(() => {});
      }
    } else if (msg.type === "assistant" && msg.error !== undefined) {
      const failure = claudeAssistantFailure(msg.error, rejectedRateLimit);
      reportedFailure = true;
      await agent.client.extNotification("_niwa/turn_failure", { sessionId, failure }).catch(() => {});
    } else if (msg.type === "result") {
      const failed = msg.subtype !== "success" || msg.is_error;
      const extracted = claudeResultUsage(msg, sessionModel, lastTotalCostUsd, failed);
      if (extracted !== undefined) {
        lastTotalCostUsd = extracted.totalCostUsd;
        await agent.client.extNotification("_niwa/turn_usage", { sessionId, usage: extracted.usage }).catch(() => {});
      }
      if (failed && !reportedFailure) {
        await agent.client.extNotification("_niwa/turn_failure", { sessionId, failure: claudeResultFailure(msg) }).catch(() => {});
      }
      resetTurnState();
    }
    return step;
  };

  return resetTurnState;
}

/**
 * Wrap `newSession`, `loadSession`, and `prompt` on an agent prototype so every session
 * forwards SDK model/failure events and resets per-turn state at prompt boundaries.
 */
export function installTurnForwarding<
  TNewParams,
  TLoadParams extends { readonly sessionId: string },
  TPromptParams extends { readonly sessionId: string },
>(prototype: TurnForwardingPrototype<TNewParams, TLoadParams, TPromptParams>): void {
  const newSession = prototype.newSession;
  const loadSession = prototype.loadSession;
  const prompt = prototype.prompt;

  prototype.newSession = async function (this: TurnForwardingPrototype<TNewParams, TLoadParams, TPromptParams>, params) {
    const created = await newSession.call(this, params);
    forwardModel(this, created.sessionId);
    return created;
  };

  prototype.loadSession = async function (this: TurnForwardingPrototype<TNewParams, TLoadParams, TPromptParams>, params) {
    const loaded = await loadSession.call(this, params);
    forwardModel(this, params.sessionId);
    return loaded;
  };

  prototype.prompt = async function (this: TurnForwardingPrototype<TNewParams, TLoadParams, TPromptParams>, params) {
    resetForwardedTurn(this, params.sessionId);
    try {
      return await prompt.call(this, params);
    } finally {
      resetForwardedTurn(this, params.sessionId);
    }
  };
}
