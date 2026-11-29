import { classifyStructuredError, turnFailure } from "@niwa-labs/harness";
import type { TurnFailure } from "@niwa-labs/harness";

import type { RpcOutcome } from "./client.ts";

/** Standard ACP JSON-RPC error code for missing/expired authentication. */
export const ACP_AUTH_REQUIRED = -32000;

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
