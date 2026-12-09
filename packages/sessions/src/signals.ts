/**
 * Ephemeral session launch signals built on `@niwa-labs/signal`.
 *
 * Plugins offer handlers via `api.offer(SIGNAL_HANDLER, { signal: SessionBeforeStart, ... })`
 * without depending on `@niwa-labs/sessions` directly (importing only `@niwa-labs/sessions/records`).
 */

import type { Caller } from "@niwa-labs/core";
import { SessionEventSchema, SessionIdSchema, SessionModeSchema } from "@niwa-labs/harness";
import { DenialHintSchema, SessionBoxSchema } from "@niwa-labs/sandbox";
import { ephemeralSignal } from "@niwa-labs/signal";
import { z } from "zod";

import { NiwaSessionIdSchema, SessionRefSchema } from "./identity.ts";

/** Caller metadata exposed to session launch signals. */
export const SignalCallerSchema = z.object({
  kind: z.enum(["host", "client", "handler"]),
  principal: z
    .object({
      kind: z.string().min(1),
      id: z.string().min(1).optional(),
    })
    .optional(),
});
export type SignalCaller = z.output<typeof SignalCallerSchema>;

/** Map a core `Caller` to the compact `SignalCaller` shape carried by session signals. */
export function signalCallerOf(caller: Caller): SignalCaller {
  if (caller.kind !== "client" || caller.principal === undefined) {
    return { kind: caller.kind };
  }
  const principal = caller.principal;
  if (principal.kind === "owner") {
    return { kind: "client", principal: { kind: "owner" } };
  }
  return { kind: "client", principal: { kind: principal.kind, id: principal.id } };
}

const LaunchRefusalVerdictSchema = z.object({
  code: z.string().min(1).max(64),
  reason: z.string().min(1),
});

/**
 * Bail signal fired in `session.start` after input/grant/box checks and before capacity admission.
 *
 * A handler bailing with `{ code, reason }` refuses the start with `SessionRefusal(code, reason)`.
 */
export const SessionBeforeStart = ephemeralSignal({
  name: "session.before-start",
  mode: "bail",
  onError: "fail-closed",
  payload: z.object({
    harness: z.string().min(1),
    cwd: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    effort: z.string().min(1).optional(),
    mode: SessionModeSchema.optional(),
    box: SessionBoxSchema.optional(),
    worktree: z.boolean(),
    hasPrompt: z.boolean(),
    caller: SignalCallerSchema,
  }),
  result: LaunchRefusalVerdictSchema,
});

/**
 * Bail signal fired in `session.resume` after checks/box resolution and before `SessionMarked` / `control.resume`.
 *
 * A handler bailing with `{ code, reason }` refuses the resume with `SessionRefusal(code, reason)`.
 */
export const SessionBeforeResume = ephemeralSignal({
  name: "session.before-resume",
  mode: "bail",
  onError: "fail-closed",
  payload: z.object({
    session: SessionRefSchema,
    harness: z.string().min(1),
    cwd: z.string().min(1).optional(),
    effort: z.string().min(1).optional(),
    coldLaunch: z.boolean(),
    hasPrompt: z.boolean(),
    caller: SignalCallerSchema,
  }),
  result: LaunchRefusalVerdictSchema,
});

/** Payload schema for `SessionLaunchObserved`. */
export const SessionLaunchObservedPayloadSchema = z.object({
  stage: z.enum(["start", "resume"]),
  outcome: z.enum(["started", "resumed", "refused", "failed"]),
  harness: z.string().min(1),
  session: NiwaSessionIdSchema.optional(),
  ref: SessionRefSchema.optional(),
  cwd: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  mode: SessionModeSchema.optional(),
  sandbox: z.string().min(1).optional(),
  refusalCode: z.string().min(1).optional(),
  reason: z.string().optional(),
  hints: z.array(DenialHintSchema).optional(),
});
export type SessionLaunchObservedPayload = z.output<typeof SessionLaunchObservedPayloadSchema>;

/**
 * Observe signal fired on `session.start` and `session.resume` completion, refusal, or launch failure.
 */
export const SessionLaunchObserved = ephemeralSignal({
  name: "session.launch-observed",
  mode: "observe",
  onError: "drop-with-telemetry",
  payload: SessionLaunchObservedPayloadSchema,
});

/** Payload schema for `SessionEventObserved`. */
export const SessionEventObservedPayloadSchema = z.object({
  session: SessionRefSchema,
  id: SessionIdSchema,
  turn: z.number().int().positive().optional(),
  event: SessionEventSchema,
});
export type SessionEventObservedPayload = z.output<typeof SessionEventObservedPayloadSchema>;

/**
 * Ephemeral observe signal fired for every live unified `SessionEvent` emitted by a followed
 * harness session, without persisting per-event chunks into `journal.db`.
 */
export const SessionEventObserved = ephemeralSignal({
  name: "session.event-observed",
  mode: "observe",
  onError: "drop-with-telemetry",
  payload: SessionEventObservedPayloadSchema,
});
