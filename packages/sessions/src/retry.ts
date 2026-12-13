import { actionRef, record } from "@niwa-labs/core";
import { TurnFailureSchema } from "@niwa-labs/harness";
import type { TurnFailure } from "@niwa-labs/harness";
import { offerKey } from "@niwa-labs/plugin";
import { z } from "zod";
import type { TurnFailureDelivery } from "./contracts.ts";
import { SessionRefSchema } from "./identity.ts";
import type { SessionRef } from "./identity.ts";

export const RetryEffectSchema = z.object({
  name: z.literal("retry"),
  maxAttempts: z.number().int().min(1).max(10),
});

export const TurnEffectsSchema = z.array(RetryEffectSchema).max(1);

/** Extended host execution resilience context passed to an optional `SESSION_RETRY` policy offer. */
export interface SessionRetryContext {
  readonly failure: TurnFailure;
  readonly attempt: number;
  readonly harness: string;
  readonly session?: SessionRef;
  readonly model?: string;
  readonly pool: string;
  readonly lane?: string;
  readonly operation: string;
  readonly delivery: TurnFailureDelivery;
  readonly elapsedMs: number;
  readonly effect?: z.output<typeof RetryEffectSchema>;
}

/**
 * Policy decision returned by an optional `SESSION_RETRY` offer.
 * An offer may narrow retries (`"stop"` or `undefined`) or delay them (`{ delayMs }` or `number`).
 * It can never waive admission, lower a provider floor, or resubmit an ambiguous operation.
 */
export type SessionRetryDecision = "stop" | { readonly delayMs: number } | number | undefined;

export interface SessionRetryProvider {
  /** Backward-compatible 2-arg hook with optional 3rd extended context argument. */
  delay(failure: TurnFailure, attempt: number, context?: SessionRetryContext): SessionRetryDecision;
  /** Optional structured policy entry point receiving the full host context. */
  decide?(context: SessionRetryContext): "stop" | { readonly delayMs: number };
}

export const SESSION_RETRY = offerKey<SessionRetryProvider>("session.effect.retry", "sessions");

const RetryLink = z.object({
  session: SessionRefSchema,
  logicalTurn: z.number().int().positive(),
  attempt: z.number().int().min(2).max(10),
  previousTurn: z.number().int().positive(),
  operation: z.string().min(1),
});

export const SessionRetryScheduled = record("session.retry-scheduled", RetryLink.extend({
  dueAt: z.number().int().nonnegative(),
  failure: TurnFailureSchema,
}), { providerOnly: "sessions" });

export const SessionRetryCancelled = record("session.retry-cancelled", RetryLink.pick({
  session: true, logicalTurn: true,
}), { providerOnly: "sessions" });

export const SessionRetryStopped = record("session.retry-stopped", RetryLink.extend({
  reason: z.enum(["interrupted", "superseded", "dispatch-failed"]),
}), { providerOnly: "sessions" });

/** Deprecated legacy action ref retained only for import compatibility; retry dispatch is host-owned. */
export const sessionRetryContinue = actionRef("session.retry-continue", {
  description: "Deprecated compatibility ref: retry dispatch is owned internally by the sessions scheduler.",
  input: z.object({
    session: SessionRefSchema.describe("Managed session id (s-...)"),
    operation: z.string().min(1).describe("Tracked turn operation id"),
  }),
  output: z.object({ dispatched: z.boolean() }),
});

/** Internal migration port allowing `@niwa-labs/retry` v1 to hand off provably pending retry rows to sessions. */
export const sessionRetryAdopt = actionRef("session.retry.adopt", {
  description: "Internal migration port adopting legacy v1 retry_pending entries into the host sessions retry ledger.",
  input: z.object({
    entries: z.array(
      z.object({
        key: z.string().min(1),
        session: SessionRefSchema,
        operation: z.string().min(1),
        dueAt: z.number().int().nonnegative().optional(),
      }),
    ).max(256),
  }),
  output: z.object({
    adopted: z.array(z.string()),
    skipped: z.array(
      z.object({
        key: z.string().min(1),
        reason: z.enum(["already-accepted", "superseded", "cancelled", "stopped", "ambiguous", "not-found"]),
      }),
    ),
  }),
});
