import { acpRpcFailure, acpStopFailure } from "@niwa-labs/acp";
import type { RpcOutcome } from "@niwa-labs/acp";
import { turnFailure } from "@niwa-labs/harness";
import type { TurnFailure } from "@niwa-labs/harness";

export function agyRpcFailure(outcome: Extract<RpcOutcome, { ok: false }>): TurnFailure {
  const standard = acpRpcFailure(outcome);
  if (standard.kind !== "harness") return standard;
  const detail = `${outcome.error} ${JSON.stringify(outcome.data) ?? ""}`;
  if (/authentication required/i.test(detail)) return turnFailure("auth");
  if (outcome.code === -32602) return turnFailure("harness", { code: "invalid-request" });
  if (/\b429\b|resource_exhausted|\bquota\b|rate.limit/i.test(detail)) return turnFailure("rate-limit");
  if (/\b503\b|\bunavailable\b|overloaded/i.test(detail)) return turnFailure("overloaded");
  if (/connection reset/i.test(detail)) return turnFailure("transient");
  if (/response exceeded the output token limit/i.test(detail)) return acpStopFailure("max_tokens");
  return standard;
}

export function agyTurnFailure(outcome: RpcOutcome, stopReason?: string): TurnFailure {
  return outcome.ok ? acpStopFailure(stopReason) : agyRpcFailure(outcome);
}
