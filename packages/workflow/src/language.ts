/**
 * The names a workflow script is given: `call` and the generated
 * `niwa.<group>.<action>` wrappers, `agent`, `wait`, `sleep`, `ask`, `emit`, `read`, `now`,
 * `random`, `scope`, `parallel`, `stream`, `race`, `moveOnAfter`, `failAfter`, `pipeline`, `phase`, `log`
 * and `workflow`. The script is
 * `export default workflow({ description, input, output, uses, on }, async (input) => { ... })` and
 * ends by returning its result; the names are globals of the disposable process it runs in (see `child.ts`).
 *
 * This file also holds what the script and the parent say to each other: the requests the child
 * sends (`ScriptRequest`) and the way a duration is written.
 */

import { z } from "zod";

import { JsonSchemaValue, JsonValueSchema, QuestionSchema, RuleSpecSchema } from "@niwa-labs/core";
import type { ActionName, RuleSpec } from "@niwa-labs/core";
import { WorktreeOption } from "@niwa-labs/git/records";
import type { WorktreeOptionGiven } from "@niwa-labs/git/records";
import { PromptSchema, SessionModeSchema, ToolsModeSchema, withBlocks } from "@niwa-labs/harness";
import type { SessionMode, ToolsMode } from "@niwa-labs/harness";
import { GoalPromptSchema } from "@niwa-labs/harness/options";
import { SessionBoxSchema } from "@niwa-labs/sandbox";
import type { SessionBoxInput } from "@niwa-labs/sandbox";

import { TurnEffectsSchema } from "@niwa-labs/sessions/records";
import type { Duration, ScriptGoalPrompt, ScriptRetryEffect } from "@niwa-labs/script";

import { ScopeClosing, ScopeOutcome } from "./contracts.ts";
export { ScopeClosing, ScopeOutcome, WorkflowPhase, WorkflowPhases } from "./contracts.ts";

/**
 * The prefix of a line of the protocol between the child and the parent.
 *
 * The script and the child share one stdout, and the script may write to it: a line of the
 * protocol is told from an ordinary line by this prefix, so a script that writes a line of its
 * own breaks nothing.
 */
export const PROTOCOL_PREFIX = "@niwa ";

/**
 * What an `ask()` call may ask for. The options of the harness's kind go in the block named after
 * it (`claude: { advisor: false }`); the block of another kind is refused.
 */
export interface AgentOptions {
  /** The harness the session runs in. */
  harness?: string;
  /** Explicit short step key (preferred over `label`). */
  key?: string;
  /** The key of the call, so reordering a list does not rerun the work. */
  label?: string;
  /** The actions (names or masks) the session sees besides the one that answers; within the run's grant. */
  /** What the session sees: rules as written (`"notes.read@work"`, `{ do, ask: true }`), within the run's grant. */
  visible?: RuleSpec[];
  /** The sessions profile the session starts under. */
  profile?: string;
  tools?: ToolsMode;
  /** The model of the session, set once at its start; the instance's own when absent. */
  model?: string;
  /** The effort of the session, set once at its start; a kind that takes none refuses it. */
  effort?: string;
  /** The working mode of the session, set once at its start: ask, auto or full; the instance's own, else auto, when absent. */
  mode?: SessionMode;
  /** The directory the session starts in; the host's own directory when absent. */
  cwd?: string;
  /**
   * Run the session in a new git worktree of the repository (`cwd` by default). When the call ends with the
   * worktree clean and no new commit, it is removed; otherwise the answer carries `worktree`.
   */
  worktree?: WorktreeOptionGiven;
  /** A zod schema for the answer: the call gives the answer parsed, typed as the schema says. */
  schema?: z.ZodType;
  effects?: readonly ScriptRetryEffect[];
  /** How long a turn of the session may go with no progress before it counts as stuck. */
  stuckAfter?: Duration;
  /** Operator-owned Session Goal attached to the session start. */
  goal?: ScriptGoalPrompt;
  /** The session's box access, or a request for a plain session. */
  box?: SessionBoxInput;
  /**
   * The options block of the harness's kind, named after the kind (`claude: { advisor: false }`). Which kinds there
   * are is the host's to say: the typing `workflow.check` makes of a host knows each harness's block, and the host
   * refuses a block the harness's kind does not declare.
   */
  [block: string]: unknown;
}

/** The action an agent call goes to by default: `mcode-work` becomes `session.start.mcode-work`. */
export function agentActionName(harness: string | undefined): ActionName {
  const base = harness === undefined || harness === "" ? "session.start" : `session.start.${harness}`;
  return base as ActionName;
}

/** The prefix of the record types a script may emit: its own. */
export const SCRIPT_TYPES = "wf.";

const UNITS: Readonly<Record<string, number>> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * A duration in milliseconds.
 *
 * @throws when it is not a non-negative number or a number with a unit.
 */
export function durationMs(value: Duration): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) throw new TypeError(`a duration must be a non-negative number, got ${String(value)}`);
    return value;
  }
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)\s*$/.exec(value);
  const unit = match?.[2];
  const amount = match?.[1];
  if (unit === undefined || amount === undefined) {
    throw new TypeError(`a duration is milliseconds or a number with ms, s, m, h or d, got ${JSON.stringify(value)}`);
  }
  return Math.round(Number(amount) * (UNITS[unit] ?? 1));
}

/** A Session Goal request attached to a session start or turn: the canonical harness schema, never restated. */
export const GoalPromptInputSchema = GoalPromptSchema;

/** The fields of an `ask()` request: every other key of it is an options block. */
export const AgentRequestFields = z.object({
  prompt: z.union([z.string(), PromptSchema]).optional(),
  harness: z.string().optional(),
  label: z.string().optional(),
  visible: z.array(RuleSpecSchema).optional(),
  profile: z.string().min(1).optional(),
  tools: ToolsModeSchema.optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  mode: SessionModeSchema.optional(),
  cwd: z.string().min(1).optional(),
  worktree: WorktreeOption.optional(),
  /** The JSON Schema the answer must pass, made from the zod schema of the script. */
  schema: JsonSchemaValue.optional(),
  effects: TurnEffectsSchema.optional(),
  /** How long, in milliseconds, a turn may go with no progress before the session counts as stuck. */
  stuckAfter: z.number().int().positive().optional(),
  /** Operator-owned Session Goal attached to the session start. */
  goal: GoalPromptInputSchema.optional(),
  /** The session's box access, or a request for a plain session. */
  box: SessionBoxSchema.optional(),
});

/** The names of the fields of an `ask()` request, so the rest of it is known as its blocks. */
export const AGENT_REQUEST_FIELDS: readonly string[] = Object.keys(AgentRequestFields.shape);

/** What the child asks the parent to do: every request has a key, and the key says which one it is. */
export const ScriptRequest = z.discriminatedUnion("op", [
  /** `ask()`: start a session of a harness and ask it. */
  z.object({
    op: z.literal("agent"),
    // Every key that is not a field is the options block of the harness's kind, named after it.
    input: withBlocks(AgentRequestFields),
  }),
  /** `call()` and the generated wrappers: any action, by name. */
  z.object({ op: z.literal("call"), action: z.string().min(1), input: JsonValueSchema.optional(), reason: z.string().min(1).optional() }),
  /** `wait()`: the first record of a type whose data holds the filter, after a position or the wait's start, or the timeout. */
  z.object({
    op: z.literal("wait"),
    type: z.string().min(1),
    /** The version a reference to the type holds: the host refuses one it does not write. */
    version: z.number().int().positive().optional(),
    filter: z.record(z.string(), z.unknown()).optional(),
    /** The position to look after: what an earlier wait or read answered. */
    from: z.number().int().nonnegative().optional(),
    timeoutMs: z.number().optional(),
  }),
  z.object({ op: z.literal("sleep"), ms: z.number() }),
  /** `wait.any()`: multi-channel durable wait across timers, events, messages, requests, child runs, and session turns. */
  z.object({
    op: z.literal("wait-any"),
    sources: z
      .array(
        z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("timer"), afterMs: z.number().nonnegative().optional(), at: z.number().int().optional(), tag: z.string().optional() }),
          z.object({
            kind: z.literal("event"),
            type: z.string().min(1),
            version: z.number().int().positive().optional(),
            filter: z.record(z.string(), z.unknown()).optional(),
            after: z.number().int().nonnegative().optional(),
            tag: z.string().optional(),
          }),
          z.object({
            kind: z.literal("message"),
            direction: z.enum(["received", "sent", "any"]).optional(),
            filter: z.record(z.string(), z.unknown()).optional(),
            after: z.number().int().nonnegative().optional(),
            tag: z.string().optional(),
          }),
          z.object({ kind: z.literal("request"), id: z.string().min(1), tag: z.string().optional() }),
          z.object({ kind: z.literal("child"), run: z.string().min(1), tag: z.string().optional() }),
          z.object({
            kind: z.literal("turn"),
            session: z.string().min(1),
            operation: z.string().min(1),
            turn: z.number().int().positive().optional(),
            tag: z.string().optional(),
          }),
        ]),
      )
      .min(1),
  }),
  z.object({
    op: z.literal("ask"),
    question: QuestionSchema,
    timeoutMs: z.number().optional(),
  }),
  z.object({
    op: z.literal("request-create"),
    question: QuestionSchema,
    timeoutMs: z.number().optional(),
  }),
  z.object({
    op: z.literal("request-wait"),
    id: z.string().min(1),
    timeoutMs: z.number().optional(),
  }),
  /** `emit()`: a record the script declares in `emits`, by its short name; the host writes it under `wf.<name>.`. */
  z.object({ op: z.literal("emit"), record: z.string().min(1), data: z.unknown() }),
  /** `read.records()`: the query, and the version each type named by reference holds, so the host refuses one it does not write. */
  z.object({ op: z.literal("read-records"), query: z.record(z.string(), z.unknown()), versions: z.record(z.string(), z.number().int().positive()).optional() }),
  z.object({ op: z.literal("now") }),
  z.object({ op: z.literal("random") }),
  /**
   * `scope()` opens a group of branches: its key prefix, what leaving it does, its deadline and
   * whether an outer cancel waits for it. The answer is what the host knows of the group already.
   */
  z.object({
    op: z.literal("scope-open"),
    scope: z.string().min(1),
    onExit: z.enum(["wait", "cancel"]),
    deadlineMs: z.number().nonnegative().optional(),
    onDeadline: z.enum(["skip", "fail"]).optional(),
    shield: z.boolean().optional(),
    concurrency: z.number().int().positive().optional(),
  }),
  /** A branch of a group ended: the host commits its outcome and answers its place among the outcomes of the group. */
  z.object({
    op: z.literal("scope-settled"),
    scope: z.string().min(1),
    key: z.string().min(1),
    outcome: ScopeOutcome,
    error: z.object({ name: z.string(), message: z.string() }).optional(),
  }),
  /** Cancel branches of a group: the steps under the prefixes end as cancelled. */
  z.object({ op: z.literal("scope-cancel"), scope: z.string().min(1), prefixes: z.array(z.string().min(1)).min(1), reason: z.string().min(1) }),
  /** What `pending()` or `ready()` sees, recorded once so a replay sees the same. */
  z.object({ op: z.literal("scope-snapshot"), scope: z.string().min(1), keys: z.array(z.string()) }),
  /** Answer when the clock of the host reaches the deadline of a group, or when the script process is gone. */
  z.object({ op: z.literal("scope-deadline"), scope: z.string().min(1), at: z.number() }),
  /** A group closed: how it ended. */
  z.object({ op: z.literal("scope-close"), scope: z.string().min(1), outcome: ScopeClosing }),
  /** Read a cached `race()` winner step row so cold park & restart replay the exact winner deterministically. */
  z.object({ op: z.literal("race-read"), scope: z.string().min(1) }),
  /** Persist a `race()` winner as a normal cached step row. */
  z.object({ op: z.literal("race-winner"), scope: z.string().min(1), winner: z.object({ key: z.string().min(1), value: z.unknown() }) }),
]);

export type ScriptRequest = z.infer<typeof ScriptRequest>;
