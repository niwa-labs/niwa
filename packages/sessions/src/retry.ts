import { actionRef, record } from "@niwa-labs/core";
import { TurnFailureSchema } from "@niwa-labs/harness";
import type { TurnFailure } from "@niwa-labs/harness";
import { offerKey } from "@niwa-labs/plugin";
import { z } from "zod";
import { SessionRefSchema } from "./identity.ts";

export const RetryEffectSchema = z.object({
  name: z.literal("retry"),
  maxAttempts: z.number().int().min(1).max(10),
});

export const TurnEffectsSchema = z.array(RetryEffectSchema).max(1);

export interface SessionRetryProvider {
  delay(failure: TurnFailure, attempt: number): number | undefined;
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

export const sessionRetryContinue = actionRef("session.retry-continue", {
  description: "Dispatch a scheduled session turn retry after its durable backoff sleep.",
  input: z.object({
    session: SessionRefSchema.describe("Managed session id (s-...)"),
    operation: z.string().min(1).describe("Tracked turn operation id"),
  }),
  output: z.object({ dispatched: z.boolean() }),
});
