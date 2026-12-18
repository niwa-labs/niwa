/**
 * Crash-safe parkable workflow bridge for host-managed session operations.
 *
 * Bridges workflow steps to `@niwa-labs/sessions`'s internal runner port
 * (`session.operation.{prepare,inspect,stop}` and `SessionOperationReady`):
 * - Persists the durable `session_operation` wait descriptor inside the FIRST `StepStarted` write.
 * - Keeps `prepare` repeatable and side-effect-free (intent only) so crashes between workflow
 *   and sessions stores recover without `UNKNOWN_DELIVERY`.
 * - Enables zero-RAM cold parking across long subscription queues, provider cooldowns, and retries.
 * - Lowers built-in `session.start.<harness>` composites into durable substeps so no
 *   non-repeatable outer frame spans a quota wait.
 */

import { createHash } from "node:crypto";

import { keptOutcome, stableJson, storedOutcome } from "@niwa-labs/core";
import type { ArtifactStore, OperationId } from "@niwa-labs/core";
import type { PluginApi } from "@niwa-labs/plugin";
import {
  sessionAsk,
  sessionAskAndWait,
  sessionCompact,
  sessionOperationInspect,
  sessionOperationPrepare,
  sessionOperationStop,
  sessionResume,
  sessionSend,
  sessionStart,
  sessionTurn,
  sessionTurnSend,
} from "@niwa-labs/sessions/records";
import type { OperationInspectResult, OperationMilestone } from "@niwa-labs/sessions/records";
import { z } from "zod";

import { ANSWER_SCHEMA, blocksOfCall, buildAgentStartInput } from "./agent.ts";
import type { AgentInput } from "./agent.ts";
import type { JsonSchemaValue, StepOutcome, StepResource, StepWaitSpec } from "./records.ts";
import type { RunRecordState, RunStore, StepAttemptState } from "./run-store.ts";

export type SessionOperationWaitSpec = Extract<StepWaitSpec, { kind: "session_operation" }>;

export type AgentCompositePhase = "worktree" | "start" | "ask" | "end" | "wt-get" | "wt-rm" | "recover";

export interface ClassifiedSessionOperation {
  readonly action: string;
  readonly until: OperationMilestone;
  readonly grantTarget?: string;
}

const StartedSessionShape = z.object({
  session: z.string().min(1),
  ref: z.string().min(1),
});

/** Whether a `prompt` (string or structured `{ sections, attachments? }`) carries a real turn. */
export function hasTurnBearingPrompt(prompt: unknown, attachments?: unknown): boolean {
  if (Array.isArray(attachments) && attachments.length > 0) return true;
  if (typeof prompt === "string") return prompt.trim().length > 0;
  if (prompt !== null && typeof prompt === "object") {
    const rec = prompt as { sections?: unknown; attachments?: unknown };
    if (Array.isArray(rec.attachments) && rec.attachments.length > 0) return true;
    if (Array.isArray(rec.sections)) {
      return rec.sections.some((section) => {
        if (section === null || typeof section !== "object") return false;
        const text = (section as { text?: unknown }).text;
        return typeof text === "string" && text.trim().length > 0;
      });
    }
  }
  return false;
}

/**
 * Determine whether a direct workflow action call should be routed through the parkable
 * `session_operation` bridge and which completion milestone it awaits.
 *
 * Non-turn-bearing calls (empty-prompt `session.start`, prompt-less `session.resume`,
 * `session.end`, `session.interrupt`, `session.turn-submit`, reads) return `undefined`.
 */
export function classifySessionOperation(
  action: string,
  input: unknown,
): ClassifiedSessionOperation | undefined {
  const obj =
    input !== null && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};

  switch (action) {
    case sessionStart.name: {
      if (!hasTurnBearingPrompt(obj.prompt, obj.attachments)) return undefined;
      return {
        action,
        until: "startResult",
        ...(typeof obj.harness === "string" && obj.harness.length > 0 ? { grantTarget: obj.harness } : {}),
      };
    }
    case sessionResume.name: {
      if (!hasTurnBearingPrompt(obj.prompt)) return undefined;
      return {
        action,
        until: obj.waitMs !== undefined ? "settled" : "receipt",
      };
    }
    case sessionSend.name:
      return {
        action,
        until: obj.waitMs !== undefined ? "settled" : "receipt",
      };
    case sessionTurnSend.name:
      return { action, until: "receipt" };
    case sessionTurn.name:
      return {
        action,
        until: obj.wait === false ? "receipt" : "settled",
      };
    case sessionAsk.name:
      return { action, until: "answer" };
    case sessionAskAndWait.name:
      return { action, until: "settled" };
    case sessionCompact.name:
      return { action, until: "settled" };
    default:
      return undefined;
  }
}

/** Derive a deterministic, collision-free host operation id for one workflow step attempt. */
export function deriveWorkflowSessionOpId(
  run: string,
  key: string,
  operationId: string,
  suffix?: string,
): string {
  const material =
    suffix === undefined
      ? stableJson(["wf-session-op", run, key, operationId])
      : stableJson(["wf-session-op", run, key, operationId, suffix]);
  return `wfop-${createHash("sha256").update(material).digest("hex").slice(0, 32)}`;
}

/** Canonical SHA-256 digest of normalized `(action, input)` for idempotent prepare verification. */
export function sessionOperationDigest(action: string, input: unknown): string {
  return createHash("sha256").update(stableJson([action, input ?? null])).digest("hex");
}

/** Deterministic child step key for a lowered `session.start.<harness>` composite phase. */
export function agentPhaseKey(key: string, attempt: number, phase: AgentCompositePhase): string {
  // Always place `~` directly after `key` so `keyUnder(subKey, key)` holds for stops & scopes.
  return `${key}~agent:${String(attempt)}:${phase}`;
}

/**
 * The step key that marks a composite as having already replaced a session it lost before its first
 * turn. It carries no attempt on purpose: the mark holds for the whole step, so a second failure is
 * the owner's to decide however many attempts came between.
 */
export function agentRecoveryKey(key: string): string {
  return `${key}~agent:recover`;
}

/** Deterministic child operation id for a lowered `session.start.<harness>` composite phase. */
export function agentPhaseOpId(rootOp: OperationId, phase: AgentCompositePhase): OperationId {
  return `${rootOp}/${phase}` as OperationId;
}

/** Whether `step` is a lowered built-in `session.start.<harness>` composite waiting on its ask phase. */
export function isLoweredAgentCompositeStep(step: StepAttemptState): boolean {
  return (
    step.action.startsWith("session.start.") &&
    step.wait?.kind === "session_operation" &&
    step.wait.action === sessionAsk.name
  );
}

/** Whether the sessions plugin installed the internal runner port (`session.operation.{prepare,inspect,stop}`). */
export function isSessionOperationPortAvailable(api: PluginApi): boolean {
  return (
    api.actionMeta(sessionOperationPrepare.name) !== undefined &&
    api.actionMeta(sessionOperationInspect.name) !== undefined &&
    api.actionMeta(sessionOperationStop.name) !== undefined
  );
}

/** Repeatable intent preparation against the internal runner port (called as host, passing `run`). */
export async function prepareSessionOperation(
  api: PluginApi,
  params: {
    readonly op: string;
    readonly action: string;
    readonly input: unknown;
    readonly digest: string;
    readonly until: OperationMilestone;
    readonly deadline?: number;
    readonly run: string;
    readonly step: string;
    readonly grantAction?: string;
    readonly grantTarget?: string;
    readonly originLabel?: string;
  },
): Promise<z.output<typeof sessionOperationPrepare.output>> {
  return api.call(sessionOperationPrepare, {
    op: params.op,
    action: params.action,
    input: params.input,
    digest: params.digest,
    until: params.until,
    ...(params.deadline === undefined ? {} : { deadline: params.deadline }),
    run: params.run,
    step: params.step,
    ...(params.grantAction === undefined ? {} : { grantAction: params.grantAction }),
    ...(params.grantTarget === undefined ? {} : { grantTarget: params.grantTarget }),
    originKind: "workflow",
    ...(params.originLabel === undefined || params.originLabel.trim() === ""
      ? {}
      : { originLabel: params.originLabel.trim() }),
  });
}

/** Inspect the durable milestone/result or pending state of a prepared session operation. */
export async function inspectSessionOperation(
  api: PluginApi,
  op: string,
  until?: OperationMilestone,
  ack?: boolean,
): Promise<OperationInspectResult> {
  return api.call(sessionOperationInspect, {
    op,
    ...(until === undefined ? {} : { until }),
    ...(ack === true ? { ack: true } : {}),
  });
}

/** Idempotently cancel or tombstone a run-owned session operation. */
export async function stopSessionOperation(
  api: PluginApi,
  op: string,
  reason: string,
  run?: string,
): Promise<z.output<typeof sessionOperationStop.output> | undefined> {
  if (!isSessionOperationPortAvailable(api)) return undefined;
  const cleanReason = reason.trim().slice(0, 240) || "workflow stopped";
  return api
    .call(sessionOperationStop, {
      op,
      reason: cleanReason,
      ...(run === undefined ? {} : { run }),
    })
    .catch(() => undefined);
}

function readStoredCompletedValue(step: StepAttemptState | undefined, artifacts: ArtifactStore | undefined): unknown {
  if (step?.outcome?.status !== "completed") return undefined;
  if (step.outcome.artifact !== undefined) {
    const read = storedOutcome(step.outcome, artifacts);
    return read.status === "completed" ? read.value : undefined;
  }
  return step.outcome.value;
}

/**
 * Rebuild the exact normalized prepare input for a step during startup recovery when the host
 * crashed after writing `StepStarted(wait: session_operation)` and before `prepare` committed.
 */
export function rebuildPrepareInputForRecovery(
  state: RunRecordState,
  step: StepAttemptState,
  wait: SessionOperationWaitSpec,
  artifacts: ArtifactStore | undefined,
): { input: unknown; grantAction?: string; grantTarget?: string } | undefined {
  if (isLoweredAgentCompositeStep(step)) {
    const startSub = state.steps.get(agentPhaseKey(step.key, step.attempt, "start"));
    const startVal = readStoredCompletedValue(startSub, artifacts) as { session?: unknown } | undefined;
    const session =
      typeof startVal?.session === "string"
        ? startVal.session
        : step.resource?.kind === "session"
          ? step.resource.id
          : undefined;
    const raw =
      step.input !== null && typeof step.input === "object" && !Array.isArray(step.input)
        ? (step.input as { prompt?: unknown; schema?: unknown; cwd?: unknown })
        : {};
    if (raw.prompt === undefined) return undefined;
    const harness = step.action.slice("session.start.".length);
    if (session === undefined) {
      // The session is made by the operation itself: the start rides on the ask that is prepared
      // here, so the input carries the start the composite would have prepared before it.
      if (harness.length === 0) return undefined;
      const wtSub = state.steps.get(agentPhaseKey(step.key, step.attempt, "worktree"));
      const wtVal = readStoredCompletedValue(wtSub, artifacts) as { path?: unknown } | undefined;
      const cwd = typeof wtVal?.path === "string" ? wtVal.path : typeof raw.cwd === "string" ? raw.cwd : undefined;
      let start: ReturnType<typeof buildAgentStartInput>;
      try {
        start = buildAgentStartInput(harness, step.input as AgentInput, cwd, blocksOfCall(harness, step.input as object));
      } catch {
        return undefined;
      }
      return {
        input: {
          harness,
          prompt: raw.prompt,
          schema: (raw.schema as JsonSchemaValue | undefined) ?? ANSWER_SCHEMA,
          start,
        },
        grantAction: step.action,
        grantTarget: harness,
      };
    }
    return {
      input: {
        session,
        prompt: raw.prompt,
        schema: (raw.schema as JsonSchemaValue | undefined) ?? ANSWER_SCHEMA,
      },
      grantAction: step.action,
      ...(harness.length > 0 ? { grantTarget: harness } : {}),
    };
  }

  const classified = classifySessionOperation(wait.action, step.input);
  return {
    input: step.input,
    ...(classified?.grantTarget === undefined ? {} : { grantTarget: classified.grantTarget }),
  };
}

/**
 * Convert a terminal/ready `OperationInspectResult` into a workflow `StepOutcome` and optional
 * `StepResource` (for `session.start`). Returns `undefined` for `pending` or `missing`.
 */
export function inspectResultToStepOutcome(
  inspected: OperationInspectResult,
  action: string,
  artifacts: ArtifactStore | undefined,
): { outcome: StepOutcome; resource?: StepResource } | undefined {
  switch (inspected.status) {
    case "pending":
    case "missing":
      return undefined;

    case "ready": {
      const kept = keptOutcome({ status: "completed", value: inspected.result }, artifacts);
      const outcome: StepOutcome =
        kept.status === "completed" && "artifact" in kept
          ? { status: "completed", artifact: kept.artifact }
          : { status: "completed", value: inspected.result };
      let resource: StepResource | undefined;
      if (action === sessionStart.name || action.startsWith("session.start.")) {
        const parsed = StartedSessionShape.safeParse(inspected.result);
        if (parsed.success) {
          resource = { kind: "session", id: parsed.data.session, ref: parsed.data.ref };
        }
      }
      return { outcome, ...(resource === undefined ? {} : { resource }) };
    }

    case "failed": {
      const deniedCode =
        inspected.code === "denied" ||
        inspected.code === "FORBIDDEN" ||
        inspected.code === "grant-revoked" ||
        inspected.code === "ACCESS_DENIED";
      if (deniedCode) {
        return {
          outcome: {
            status: "denied",
            reason: inspected.message,
          },
        };
      }
      return {
        outcome: {
          status: "failed",
          error: inspected.message,
          errorName: inspected.code,
          effectPossible: inspected.effectPossible ?? false,
        },
      };
    }

    case "cancelled":
      return {
        outcome: {
          status: "cancelled",
          reason: inspected.reason,
        },
      };

    case "uncertain":
      return {
        outcome: {
          status: "unknown",
          reason: inspected.reason,
        },
      };
  }
}

/**
 * Stop every unfinished `session_operation` owned by `run` (respecting verified `continuedFrom`
 * lineage when `respectContinuation` is true).
 */
export async function stopRunSessionOperations(
  api: PluginApi,
  store: RunStore,
  run: string,
  reason: string,
  opts: { respectContinuation?: boolean } = {},
): Promise<void> {
  if (!isSessionOperationPortAvailable(api)) return;
  const state = store.get(run);
  if (state === undefined) return;
  if (opts.respectContinuation === true && !store.isLineageTerminated(state.run)) {
    return;
  }
  const seen = new Set<string>();
  const ops: string[] = [];
  for (const { step, wait } of store.sessionOperationAttemptsOf(run)) {
    if (step.outcome?.status === "completed") continue;
    if (seen.has(wait.op)) continue;
    seen.add(wait.op);
    ops.push(wait.op);
  }
  // One call, so an operation still queued for a slot is cancelled before the operation holding the
  // slot is released: a slot handed out mid-cancellation would start a harness for a cancelled run.
  for (let at = 0; at < ops.length; at += 1024) {
    await stopSessionOperations(api, ops.slice(at, at + 1024), reason, run);
  }
}

/** Stop several operations in one call of the port, in the order the caller names them. */
export async function stopSessionOperations(
  api: PluginApi,
  ops: readonly string[],
  reason: string,
  run?: string,
): Promise<void> {
  if (!isSessionOperationPortAvailable(api)) return;
  const [first, ...rest] = ops;
  if (first === undefined) return;
  const cleanReason = reason.trim().slice(0, 240) || "workflow stopped";
  await api
    .call(sessionOperationStop, {
      op: first,
      reason: cleanReason,
      ...(run === undefined ? {} : { run }),
      ...(rest.length === 0 ? {} : { ops: rest }),
    })
    .catch(() => undefined);
}
