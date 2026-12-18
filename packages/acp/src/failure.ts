import { classifyStructuredError, turnFailure } from "@niwa-labs/harness";
import type { TurnFailure } from "@niwa-labs/harness";

import type { RpcOutcome } from "./client.ts";

/** Standard ACP JSON-RPC error code for missing/expired authentication. */
export const ACP_AUTH_REQUIRED = -32000;

/** Stop reasons of a `session/prompt` answer that say the turn is over without an answer. */
const SETTLED_STOP_REASONS: ReadonlySet<string> = new Set(["max_tokens", "max_turn_requests", "refusal", "cancelled"]);

/**
 * Whether a `session/prompt` result settles the turn as failed without an answer: it names one of
 * the terminal stop reasons beside `end_turn`. An answer whose stop reason is `unknown`, missing
 * or not recognized settled nothing a caller can trust, and a bare JSON-RPC error answer names no
 * turn at all — an agent that rejects a prompt says nothing about whether a turn was run.
 */
export function acpSettledStopReason(stopReason: string | undefined): boolean {
  return stopReason !== undefined && SETTLED_STOP_REASONS.has(stopReason);
}

/** Map an ACP `session/prompt` non-completion `stopReason` into a structured TurnFailure. */
export function acpStopFailure(stopReason: string | undefined): TurnFailure {
  switch (stopReason) {
    case "max_tokens":
      return turnFailure("context-limit", { code: "max_tokens" });
    case "refusal":
      return turnFailure("provider", { code: "refusal" });
    case "max_turn_requests":
      return turnFailure("harness", { code: "max_turn_requests" });
    case "cancelled":
      return turnFailure("harness", { code: "cancelled" });
    default:
      return turnFailure("harness", { code: stopReason ?? "unknown" });
  }
}

/** Map a failed ACP `session/prompt` JSON-RPC outcome into a structured TurnFailure. */
export function acpRpcFailure(outcome: Extract<RpcOutcome, { ok: false }>): TurnFailure {
  if (outcome.code === ACP_AUTH_REQUIRED) {
    return turnFailure("auth", { code: `acp:${ACP_AUTH_REQUIRED}` });
  }
  const fallbackCode = outcome.code !== undefined ? `acp:${outcome.code}` : undefined;
  const structured = classifyStructuredError(outcome.data, fallbackCode);
  if (structured !== undefined) return structured;
  return turnFailure("harness", {
    code: fallbackCode ?? (outcome.timedOut === true ? "timeout" : "transport"),
  });
}
