/**
 * The types a workflow script is given, with no import: the check of a script can load this one file in place of the
 * package entry, so a script that imports `ScriptApi` does not pull the rest of niwa into the type checker.
 */

/** A duration as a script writes it: milliseconds, or a text such as "500ms", "30s", "5m", "2h", "1d". */
export type Duration = number | string;

/**
 * What every call of a script may carry: `key` (or `label`) is the explicit step key; `reason` is why an
 * action is called, shown to the owner when a rule of the script's grant asks.
 */
export interface CallOptions {
  key?: string;
  label?: string;
  reason?: string;
}

/** The worktree an `ask({ worktree })` call left: present when the work changed something in it. */
export interface AskWorktree {
  id: string;
  path: string;
  branch: string;
  changed: boolean;
}

export interface ScriptPromptAttachment {
  readonly kind: "image" | "file";
  readonly source:
    | { readonly base64: string; readonly mime: string }
    | { readonly artifact: { readonly digest: string; readonly size: number; readonly type: string } }
    | { readonly path: string };
  readonly name?: string;
}

export type SessionPrompt =
  | string
  | {
      sections: { id: string; tier: "constant" | "stable" | "volatile"; text: string }[];
      attachments?: readonly ScriptPromptAttachment[];
    };
/** A receipt for one message. A harness command may be handled without starting a turn. */
export interface ScriptTurn<T> {
  readonly session: string;
  readonly operation: string;
  readonly turn?: number;
  /** Returns the answer, or rejects on timeout or terminal failure. The handle can be waited on again. */
  wait(options?: CallOptions & { timeout?: Duration }): Promise<T>;
}
/** How one turn of a group wait ended: its answer, or the reason there is none. */
export type ScriptTurnOutcome<T> =
  | { status: "completed"; value: T }
  | { status: "ended"; how: "interrupted" | "failed" | "unknown"; diagnostic?: string; failure?: { kind: "rate-limit" | "overloaded" | "auth" | "quota" | "context-limit" | "provider" | "harness"; retryAfterMs?: number; code?: string } }
  | { status: "handled" }
  | { status: "no-answer" }
  | { status: "invalid-answer" };
/** One turn of a group wait that settled: its index among the handles given, the handle, and how it ended. */
export interface ScriptTurnDone<T = unknown> {
  readonly index: number;
  readonly turn: ScriptTurn<T>;
  readonly result: ScriptTurnOutcome<T>;
}
/** One turn of a group wait still running: its index among the handles given, and the handle, to wait on again. */
export interface ScriptTurnPending<T = unknown> {
  readonly index: number;
  readonly turn: ScriptTurn<T>;
}
/** What `turns.first` and `turns.all` answer: what settled and what is still pending, in the order the handles were given. */
export interface ScriptTurnsWaited<T extends readonly ScriptTurn<any>[] = readonly ScriptTurn<any>[]> {
  /** The turns that settled, in the order their handles were given, each with how it ended. */
  readonly done: Array<ScriptTurnDone<TurnValue<T>>>;
  /** The handles still pending, in the order they were given. */
  readonly pending: Array<ScriptTurnPending<TurnValue<T>>>;
  /** True when the deadline ran out before the wait was satisfied. */
  readonly timedOut: boolean;
}
/** The value a list of turn handles answers with: the union of the value types of its handles. */
export type TurnValue<T extends readonly ScriptTurn<any>[]> = T[number] extends ScriptTurn<infer V> ? V : never;
export interface ScriptRetryEffect { readonly name: "retry"; readonly maxAttempts: number }
/** Goal lifecycle status, as the canonical Goal schema returns it. */
export type ScriptGoalStatus = "active" | "paused" | "blocked" | "complete" | "budget_limited" | "usage_limited";
/** Why a goal left active; unknown future reasons are preserved as text. */
export type ScriptGoalStatusReason = {
  [S in ScriptGoalStatus]: { readonly status: S; readonly reason: string };
}[ScriptGoalStatus];
export type ScriptGoalVerificationMode = "none" | "evaluator" | "subagent";
/** The result of one command run by operator verification. */
export interface ScriptGoalCommandCheck {
  readonly command: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly passed: boolean;
  readonly outputExcerpt?: string;
  readonly fullOutputRef?: string;
  readonly totalBytes?: number;
  readonly totalChars?: number;
  readonly readHint?: string;
  readonly readFull?: string;
}
/** The last operator verification of a goal. */
export interface ScriptGoalLastVerification {
  readonly backend: "command" | "evaluator" | "subagent";
  readonly verdict: "met" | "not_met" | "impossible" | "inconclusive";
  readonly reason: string;
  readonly missing: string[];
  readonly notMetStreak: number;
  readonly at: number;
  readonly commandCheck?: ScriptGoalCommandCheck;
}
/** Why an active goal is not executing right now. */
export type ScriptGoalExecutionWaitReason =
  | "questionnaire"
  | "permission"
  | "plan"
  | "required_background"
  | "automation_owner_conflict"
  | "dependency_unavailable"
  | "verification"
  | "unknown";
export interface ScriptGoalExecutionWait { readonly reason: ScriptGoalExecutionWaitReason; readonly sinceMs: number }
/** The canonical Session Goal returned by get/create/patch. */
export interface ScriptGoal {
  readonly goalId: string;
  readonly sessionId: string;
  readonly objective: string;
  readonly status: ScriptGoalStatus;
  readonly statusReason: ScriptGoalStatusReason | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly tokensUsed: number;
  readonly turnsUsed: number;
  readonly timeUsedSeconds: number;
  readonly tokenBudget: number | null;
  readonly turnBudget: number | null;
  readonly timeBudgetSeconds: number | null;
  readonly verifyCommand: string | null;
  readonly verifyTimeoutSeconds: number | null;
  readonly verificationMode: ScriptGoalVerificationMode | null;
  readonly lastVerification?: ScriptGoalLastVerification;
  readonly hasKickoffAttachments: boolean;
  readonly executionWait: ScriptGoalExecutionWait | null;
}
/** Goal fields attached to a session start or turn, or given when creating a goal. */
export interface ScriptGoalPrompt {
  objective?: string;
  tokenBudget?: number | null;
  turnBudget?: number | null;
  timeBudgetSeconds?: number | null;
  verifyCommand?: string | null;
  verifyTimeoutSeconds?: number | null;
  verificationMode?: ScriptGoalVerificationMode | null;
}
/** What `goal.create` takes: an objective and optional limits or verification policy. */
export interface ScriptGoalCreateOptions extends ScriptGoalPrompt {
  objective: string;
  deferKickoff?: boolean;
}
/** What `goal.patch` takes: the status, objective, limits or verification policy to change. */
export interface ScriptGoalPatchOptions {
  status?: ScriptGoalStatus;
  objective?: string;
  tokenBudget?: number | null;
  turnBudget?: number | null;
  timeBudgetSeconds?: number | null;
  verifyCommand?: string | null;
  verifyTimeoutSeconds?: number | null;
  verificationMode?: ScriptGoalVerificationMode | null;
}
export interface ScriptSession {
  readonly id: string;
  readonly ref: string;
  readonly address: { kind: "session"; harness: string; id: string };
  readonly worktree?: Omit<AskWorktree, "changed">;
  ask<S extends import("zod").z.ZodType>(prompt: SessionPrompt, options: { schema: S; key?: string; label?: string; attachments?: readonly ScriptPromptAttachment[] }): Promise<import("zod").z.output<S>>;
  ask(prompt: SessionPrompt, options?: { key?: string; label?: string; attachments?: readonly ScriptPromptAttachment[] }): Promise<{ answer: string }>;
  /** Send one prompt and wait for its answer (step-by-step alias of `ask`). */
  turn<S extends import("zod").z.ZodType>(prompt: SessionPrompt, options: { schema: S; key?: string; label?: string; attachments?: readonly ScriptPromptAttachment[] }): Promise<import("zod").z.output<S>>;
  turn(prompt: SessionPrompt, options?: { key?: string; label?: string; attachments?: readonly ScriptPromptAttachment[] }): Promise<{ answer: string }>;
  send<S extends import("zod").z.ZodType>(prompt: SessionPrompt, options: CallOptions & { effects?: readonly ScriptRetryEffect[]; attachments?: readonly ScriptPromptAttachment[]; goal?: ScriptGoalPrompt; schema: S }): Promise<ScriptTurn<import("zod").z.output<S>>>;
  send(prompt: SessionPrompt, options?: CallOptions & { effects?: readonly ScriptRetryEffect[]; attachments?: readonly ScriptPromptAttachment[]; goal?: ScriptGoalPrompt; schema?: undefined }): Promise<ScriptTurn<string>>;
  send<S extends import("zod").z.ZodType>(prompt: SessionPrompt, options: CallOptions & { effects?: readonly ScriptRetryEffect[]; attachments?: readonly ScriptPromptAttachment[]; goal?: ScriptGoalPrompt; schema?: S }): Promise<ScriptTurn<string | import("zod").z.output<S>>>;
  /** Start a tracked turn without blocking; wait later via `turn.wait()` or `wait.any({ kind: "turn", turn })`. */
  startTurn<S extends import("zod").z.ZodType>(prompt: SessionPrompt, options: CallOptions & { effects?: readonly ScriptRetryEffect[]; attachments?: readonly ScriptPromptAttachment[]; goal?: ScriptGoalPrompt; schema: S }): Promise<ScriptTurn<import("zod").z.output<S>>>;
  startTurn(prompt: SessionPrompt, options?: CallOptions & { effects?: readonly ScriptRetryEffect[]; attachments?: readonly ScriptPromptAttachment[]; goal?: ScriptGoalPrompt; schema?: undefined }): Promise<ScriptTurn<string>>;
  startTurn<S extends import("zod").z.ZodType>(prompt: SessionPrompt, options: CallOptions & { effects?: readonly ScriptRetryEffect[]; attachments?: readonly ScriptPromptAttachment[]; goal?: ScriptGoalPrompt; schema?: S }): Promise<ScriptTurn<string | import("zod").z.output<S>>>;
  /** Interrupt the active turn of this session. */
  interrupt(options?: CallOptions): Promise<{ interrupted: boolean }>;
  /** Compact the session's conversation context while idle (e.g., while prompt cache is warm). */
  compact(
    options?: CallOptions & { customInstructions?: string },
  ): Promise<{ compacted: boolean; summary?: string; tokensBefore?: number; tokensAfter?: number }>;
  /** Read, create, patch or clear this session's operator-owned goal. */
  readonly goal: {
    get(options?: CallOptions): Promise<{ goal: ScriptGoal | null }>;
    create(input: ScriptGoalCreateOptions, options?: CallOptions): Promise<{ goal: ScriptGoal }>;
    patch(input: ScriptGoalPatchOptions, options?: CallOptions): Promise<{ goal: ScriptGoal }>;
    clear(options?: CallOptions): Promise<{ cleared: boolean }>;
  };
  /** End this session (idempotent on repeated calls and cache replay). */
  end(options?: CallOptions): Promise<void>;
  /** Supports `await using s = await sessions.open(...)` (idempotent on cache replay). */
  [Symbol.asyncDispose](): Promise<void>;
}

/** Structured question payload passed to `requests.create(...)`. */
export type ScriptRequestQuestion =
  | { readonly kind: "confirm"; readonly text: string }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "choice"; readonly text: string; readonly options: readonly AskOption[] };

/** Result of non-blocking `requests.create(...)`: composable inside `wait.any({ kind: "request", id })`. */
export interface ScriptCreatedRequest {
  readonly id: string;
  readonly status: "open";
}

/** Result of `requests.wait(id, opts?)` once answered. */
export interface ScriptRequestWaitResult {
  readonly id: string;
  readonly answer: unknown;
}

/** One thing a box asks for: a profile by its name, `"project"`, `"toolchains"`, or a path or a host. */
export type BoxItem = string | { read: string } | { write: string } | { net: string };

/** Typed harness-kind session option blocks for workflow scripts and role routing. */
export type ScriptHarnessBlocks = {
  /** Antigravity CLI (`agy`). */
  agy?: {
    agent?: string;
    addDirs?: string[];
    includeDefaultCustomizations?: boolean;
  };
  /** Claude Code (`claude-code`, `claude-sdk`): `advisor: false` takes its advisor tool away from the session. */
  claude?: { advisor?: boolean };
  codex?: Record<string, never>;
  mcode?: Record<string, never>;
  /** Ncode (`ncode`): presets, runtime modes, PTC, advisor, context, guards, and compaction. */
  ncode?: {
    preset?: "pr" | "coder" | "deep" | "explore" | "fast" | (string & {});
    mode?: "standard" | "coder" | "mini" | "lightweight";
    ptc?: boolean;
    advisor?: string;
    advisorMode?: "off" | "tool" | "proactive" | "guarded" | "adaptive";
    advisorEffort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
    contextPreset?: "standard" | "guarded" | "distilled";
    contextMode?: "raw" | "graph" | "fold" | "tail";
    toolOutputMode?: "raw" | "stub" | "filter";
    structuralGuards?: boolean;
    compaction?: "wire_verbatim" | "structured_graph" | "structured_fold" | "structured_tail" | "off";
  };
  /** pi (`pi`): `codemode: true` exposes pi's QuickJS `codemode` tool alongside served MCP tools in `niwa-only` mode. */
  pi?: { codemode?: boolean };
  zcode?: Record<string, never>;
};

/**
 * What an `ask()` call may ask for besides its schema. The options of the harness's kind go in the
 * block named after the kind; the block of another kind is refused. A kind with no option of its own
 * takes an empty block.
 */
export interface SessionOptions extends ScriptHarnessBlocks {
  harness?: string;
  key?: string;
  label?: string;
  /** What the session sees: action names or masks, with an optional `@target` and `{ do, ask: true }` to put the owner in front of a call; within the run's grant. */
  visible?: Array<string | { do: string; ask?: true }>;
  /** The sessions profile the session starts under, forwarded to `session.start`. */
  profile?: string;
  tools?: "all" | "niwa-only" | { allow: readonly string[] };
  model?: string;
  effort?: string;
  mode?: "ask" | "auto" | "full";
  cwd?: string;
  /** How long a turn of the session may go with no progress before it counts as stuck: kept in the record of the session. */
  stuckAfter?: Duration;
  /** Operator-owned Session Goal attached to this session's start. */
  goal?: ScriptGoalPrompt;
  /** Run the session in a new git worktree; removed at the end when clean with no new commit, else the answer carries `worktree`. */
  worktree?: true | { repo?: string; base?: string; description?: string };
  /**
   * What the session's box has besides the host's default (`allow`) or instead of it (`only`): `"project"`,
   * `"toolchains"`, a profile by its name, `{ read }`, `{ write }`, `{ net }`. Beyond the default takes the run's `box.*` rules. `false` requests a plain session from a plain run holding `box.plain`.
   */
  box?: false | { allow: BoxItem[] } | { only: BoxItem[] };
}

export interface TrackedSessionOptions extends SessionOptions {
  /** Defaults for tracked sends into the session. */
  effects?: readonly ScriptRetryEffect[];
}

type AskSessionOptions = SessionOptions & { effects?: never };

/** An option of `ask.choice`: the id alone, or the id with how it is shown. */
export type AskOption = string | { id: string; label?: string; description?: string };

/** The id of an option: what the script gets back. */
export type AskOptionId<T> = T extends string ? T : T extends { id: infer I extends string } ? I : never;

/** What an `ask.<kind>` or `requests.*` call may carry. */
export interface AskCallOptions {
  timeout?: Duration;
  key?: string;
  label?: string;
}

/** A phase of a script: its title, which `phase(title)` names, and a line of what is done in it. */
export interface WorkflowPhase {
  title: string;
  detail?: string;
}

/** What a script declares besides its schemas and the record it starts on. */
export interface WorkflowDeclaration {
  name?: string;
  description?: string;
  uses?: string[];
  /** The phases of the script, in order: `phase(title)` enters one, and a run shows which are done, current and ahead. */
  phases?: WorkflowPhase[];
  /** The records the script writes: what `record(name, schema)` gives. */
  emits?: RecordDeclaration[];
}

/** What the default export of a script is: what `workflow(...)` gives. */
export interface WorkflowScript {
  readonly niwaWorkflow: true;
}

/** What a function of a script returns: what its `output` says, or nothing when it has none. */
type WorkflowResult<O extends import("zod").z.ZodType> = [O] extends [never] ? void : import("zod").z.output<O>;

/** What `wait()` answers when the record did not come in time. */
export interface TimedOut {
  timedOut: true;
}

/** What `wait()` answers with: the data of the record, and its position, to wait or read on from. */
export interface ScriptWaited<D = any> {
  data: D;
  at: number;
}

/** One channel source passed to `wait.any(key, sources, opts?)`. */
export type WaitAnySource =
  | { readonly kind: "timer"; readonly after?: Duration; readonly at?: number; readonly tag?: string }
  | { readonly kind: "event"; readonly type: string | ScriptRecordRef<any>; readonly filter?: Record<string, unknown>; readonly after?: number; readonly tag?: string }
  | { readonly kind: "message"; readonly filter?: Record<string, unknown>; readonly after?: number; readonly direction?: "received" | "sent" | "any"; readonly tag?: string }
  | { readonly kind: "request"; readonly id: string; readonly tag?: string }
  | { readonly kind: "child"; readonly run: string; readonly tag?: string }
  | { readonly kind: "turn"; readonly turn: ScriptTurn<any> | { readonly session: string; readonly operation: string; readonly turn?: number }; readonly tag?: string };

/** Winner returned by `wait.any(key, sources, opts?)`, cached durably under `key`. */
export interface WaitAnyResult {
  readonly kind: "timer" | "event" | "message" | "request" | "child" | "turn";
  readonly index: number;
  readonly tag?: string;
  readonly seq?: number;
  readonly data: unknown;
}

/**
 * A record type a plugin declares, as a script imports it from the plugin's records entry
 * (`import { TaskDone } from "@niwa-labs/tasks/records"`): a wait or a read that names it gives the
 * data its schema gives. The host refuses one it does not know, or of a version it does not write.
 */
export interface ScriptRecordRef<D = unknown> {
  readonly kind: "record";
  readonly name: string;
  readonly version: number;
  readonly schema: { readonly _zod: { readonly output: D } };
}

/** The data of the records of a referenced type. */
export type ScriptRecordData<R> = R extends { readonly schema: { readonly _zod: { readonly output: infer D } } } ? D : unknown;

/** The dotted paths into data: a field, or a field of a field, four levels deep at most. */
export type ScriptDataPath<D, Depth extends unknown[] = []> = Depth["length"] extends 4
  ? never
  : D extends readonly unknown[]
    ? never
    : D extends object
      ? { [K in keyof D & string]-?: K | `${K}.${ScriptDataPath<NonNullable<D[K]>, [...Depth, 0]>}` }[keyof D & string]
      : never;

/** The value at a dotted path into data. */
export type ScriptDataAt<D, P extends string> = D extends unknown
  ? P extends keyof D
    ? D[P]
    : P extends `${infer Head}.${infer Rest}`
      ? Head extends keyof D
        ? ScriptDataAt<NonNullable<D[Head]>, Rest>
        : never
      : never
  : never;

/** The filter of a wait or a read of a referenced type: values for fields of its data, by field name or dotted path. */
export type ScriptFilter<D> = unknown extends D ? Record<string, unknown> : { [P in ScriptDataPath<D>]?: ScriptDataAt<D, P> };

/** A query of one referenced type and a filter on its data, as a plugin's query builder gives it (`taskDone(task)`). */
export interface ScriptTypeQuery<R> {
  readonly types: readonly [R];
  readonly filter?: ScriptFilter<ScriptRecordData<R>>;
  readonly from?: number;
  /** A wait looks at every stream: a query that names one is for a read, not a wait. */
  readonly stream?: undefined;
}

/**
 * Which records a script reads or waits for: the types as exact names, families written `prefix.*`
 * or references, equality on paths of the data, a stream, and the position to look after.
 */
export interface ScriptRecordQuery {
  from?: number;
  types?: ReadonlyArray<string | ScriptRecordRef<any>>;
  filter?: Record<string, unknown>;
  stream?: string;
}

/** Where a read starts, what stream it reads, and how much. */
export interface ScriptReadOptions {
  from?: number;
  stream?: string;
  limit?: number;
  tail?: number;
}

/** A record a read answers with: as the journal keeps it, with its data. */
export interface ScriptStoredRecord<D = any> {
  id: string;
  seq: number;
  stream: string;
  type: string;
  schema: number;
  data: D;
  cause: string | null;
  root: string;
  at: number;
  actor: { kind: string };
}

/**
 * Whether a list of record types is known to name only referenced types: a tuple of at least one reference. A list that
 * may be empty (a record type list built at run time) selects every type when it is, and one that holds a name
 * written as text has no data type to give.
 */
export type ScriptRefsOnly<T extends readonly unknown[]> = T extends readonly [] ? false : number extends T["length"] ? false : T[number] extends ScriptRecordRef<any> ? true : false;

/** The filter of a read of a list of record types: by the data of the references when every one is, else by any field. */
export type ScriptTypesFilter<T extends readonly unknown[]> = ScriptRefsOnly<T> extends true ? ScriptFilter<ScriptRecordData<T[number]>> : Record<string, unknown>;

/** A record of one referenced type, with its data typed by it; spread over a union of references, one record type each. */
export type ScriptRecordOf<R> = R extends unknown ? ScriptStoredRecord<ScriptRecordData<R>> : never;

/** The records a read of a list of record types answers with: typed by the references when every type is one, else of data of unknown shape. */
export type ScriptTypesRecords<T extends readonly unknown[]> = ScriptRefsOnly<T> extends true ? ScriptRecordOf<T[number]> : ScriptStoredRecord<unknown>;

/**
 * What a script is given. The globals are declared in a script with
 * `declare const wait: ScriptApi["wait"]` and so on: a declaration for the whole project would
 * put names like `sleep` and `log` in front of every module. The answers are `any`: they are
 * typed by `workflow.guide`, which generates the declarations of the actions from `describe()`.
 */
export interface ScriptApi {
  /** zod, a global of the script: `z.object({ ... })` for `input`, `output` and the schema of `agent`. */
  z: typeof import("zod").z;
  /**
   * The script: `export default workflow({ description, input, output, uses }, async (input, niwa) => { ... })`.
   * The function receives parsed `input` (or `undefined` when no `input` is declared) and the explicit `niwa`
   * workflow client, and returns what `output` says (or nothing when `output` is omitted).
   */
  workflow<I extends import("zod").z.ZodObject = never, O extends import("zod").z.ZodType = never>(
    declaration: WorkflowDeclaration & { input?: I; output?: O; on?: undefined },
    run: (...args: [I] extends [never] ? [input: undefined, niwa: ScriptClient] : [input: import("zod").z.output<I>, niwa: ScriptClient]) => Promise<WorkflowResult<O>>,
  ): WorkflowScript;
  /** A script that niwa starts on records: `on` lists them, and the function receives `(trigger, niwa)`. */
  workflow<Trigger, O extends import("zod").z.ZodType = never>(
    declaration: WorkflowDeclaration & { on: Array<string | { type: string; filter?: Record<string, unknown> }>; input?: undefined; output?: O },
    run: (trigger: Trigger, niwa: ScriptClient) => Promise<WorkflowResult<O>>,
  ): WorkflowScript;
  /** Call any action by name. A finished call is not repeated on a replay. */
  call(name: string, input: unknown, opts?: CallOptions): Promise<any>;
  /** `niwa.task.create(input, { key })` is `call("task.create", input, { key })`; also carries workflow helpers. */
  niwa: ScriptClient;
  session(options: TrackedSessionOptions): Pick<ScriptSession, "ask" | "turn" | "send" | "startTurn" | "interrupt" | "compact" | "goal" | "end" | typeof Symbol.asyncDispose> & PromiseLike<ScriptSession>;
  /** Step-by-step session handle supporting `await using s = await sessions.open(...)`. */
  sessions: {
    open(options: TrackedSessionOptions): Promise<ScriptSession>;
  };
  /** Separate non-blocking request primitives composable with `wait.any`. */
  requests: {
    create(question: ScriptRequestQuestion, opts?: AskCallOptions): Promise<ScriptCreatedRequest>;
    wait(id: string, opts?: AskCallOptions): Promise<ScriptRequestWaitResult>;
    cancel(id: string, opts?: CallOptions & { reason?: string }): Promise<{ id: string }>;
  };
  /**
   * Group waits over turn handles `session.send` returned. One call and one deadline cover the whole
   * group; nothing is sent, consumed or cancelled, and a handle either answer names can be waited for
   * again. Put `session.turn-wait-many` in `uses`.
   */
  turns: {
    /** Wake when any of the turns settles, on any outcome: what settled (a failure settles it too), and what is still pending. */
    first<T extends readonly ScriptTurn<any>[]>(turns: T, opts?: CallOptions & { timeout?: Duration }): Promise<ScriptTurnsWaited<T>>;
    /** Wait for every turn to settle, or the deadline: what settled, and what is still pending. */
    all<T extends readonly ScriptTurn<any>[]>(turns: T, opts?: CallOptions & { timeout?: Duration }): Promise<ScriptTurnsWaited<T>>;
  };
  agent(name: string): { tell(text: string, options?: CallOptions): Promise<{ message: string }> };
  /**
   * The first record of a type whose data holds every field of `filter`, written after `from` — a
   * position an earlier wait or read answered — or after the wait began: its data and its position.
   * Without a `timeout` it waits for ever; the wait survives a restart of the host.
   */
  wait: {
    <R extends ScriptRecordRef<any>>(
      key: string,
      type: R,
      opts?: { filter?: ScriptFilter<ScriptRecordData<R>>; from?: number; key?: string; label?: string; timeout?: undefined },
    ): Promise<ScriptWaited<ScriptRecordData<R>>>;
    <R extends ScriptRecordRef<any>>(
      key: string,
      type: R,
      opts: { filter?: ScriptFilter<ScriptRecordData<R>>; from?: number; key?: string; label?: string; timeout?: Duration },
    ): Promise<ScriptWaited<ScriptRecordData<R>> | TimedOut>;
    <R extends ScriptRecordRef<any>>(key: string, query: ScriptTypeQuery<R>, opts?: { from?: number; key?: string; label?: string; timeout?: undefined }): Promise<ScriptWaited<ScriptRecordData<R>>>;
    <R extends ScriptRecordRef<any>>(key: string, query: ScriptTypeQuery<R>, opts: { from?: number; key?: string; label?: string; timeout?: Duration }): Promise<ScriptWaited<ScriptRecordData<R>> | TimedOut>;
    (key: string, type: string, opts?: { filter?: Record<string, unknown>; from?: number; key?: string; label?: string; timeout?: undefined }): Promise<ScriptWaited>;
    (key: string, type: string, opts: { filter?: Record<string, unknown>; from?: number; key?: string; label?: string; timeout?: Duration }): Promise<ScriptWaited | TimedOut>;
    <R extends ScriptRecordRef<any>>(
      type: R,
      opts?: { filter?: ScriptFilter<ScriptRecordData<R>>; from?: number; key?: string; label?: string; timeout?: undefined },
    ): Promise<ScriptWaited<ScriptRecordData<R>>>;
    /** The same, or `{ timedOut: true }` at the end of the timeout: options that may hold a `timeout` give both. */
    <R extends ScriptRecordRef<any>>(
      type: R,
      opts: { filter?: ScriptFilter<ScriptRecordData<R>>; from?: number; key?: string; label?: string; timeout?: Duration },
    ): Promise<ScriptWaited<ScriptRecordData<R>> | TimedOut>;
    /** The first record that answers a query of one referenced type, as a plugin's query builder gives it: after `from` (the option, else the query's). */
    <R extends ScriptRecordRef<any>>(query: ScriptTypeQuery<R>, opts?: { from?: number; key?: string; label?: string; timeout?: undefined }): Promise<ScriptWaited<ScriptRecordData<R>>>;
    <R extends ScriptRecordRef<any>>(query: ScriptTypeQuery<R>, opts: { from?: number; key?: string; label?: string; timeout?: Duration }): Promise<ScriptWaited<ScriptRecordData<R>> | TimedOut>;
    /** A type named as text: the data is of any shape. */
    (type: string, opts?: { filter?: Record<string, unknown>; from?: number; key?: string; label?: string; timeout?: undefined }): Promise<ScriptWaited>;
    (type: string, opts: { filter?: Record<string, unknown>; from?: number; key?: string; label?: string; timeout?: Duration }): Promise<ScriptWaited | TimedOut>;
    /**
     * Multi-channel durable wait: wake on the first source to settle (timer, event, message, request, child run, or session turn).
     * Stores grouped rows in `workflow_waits`, cancels sibling waits atomically on first settlement, and caches the winner under `key`.
     */
    any(key: string, sources: readonly WaitAnySource[], opts?: CallOptions): Promise<WaitAnyResult>;
  };
  /**
   * Reset a long-running workflow loop cleanly: settle this run as `"continued"` and start a fresh
   * successor run with compact `nextInput` (for example carrying an event cursor), an empty step
   * cache, and inherited grants and parent linkage.
   */
  continueAsNew(nextInput: unknown, opts?: { label?: string }): Promise<never>;
  /** Sleep. The wake-up moment is recorded on the first pass: a replay does not sleep from the start. */
  sleep: {
    (key: string, duration: Duration, opts?: CallOptions): Promise<void>;
    (duration: Duration, opts?: CallOptions): Promise<void>;
  };
  /**
   * Ask a model with ask(options, prompt), or the owner with a named method (`choice`, `confirm`, `text`).
   * A cancel, or no answer within the timeout, throws `AskCancelled` or `AskExpired`, which the script may catch.
   */
  ask: {
    <S extends import("zod").z.ZodObject | import("zod").z.ZodRecord>(options: AskSessionOptions & { schema: S; worktree: NonNullable<SessionOptions["worktree"]> }, prompt: SessionPrompt): Promise<import("zod").z.output<S> & { worktree?: AskWorktree }>;
    (options: AskSessionOptions & { schema?: undefined; worktree: NonNullable<SessionOptions["worktree"]> }, prompt: SessionPrompt): Promise<{ answer: string; worktree?: AskWorktree }>;
    <S extends import("zod").z.ZodType>(options: AskSessionOptions & { schema: S; worktree?: undefined }, prompt: SessionPrompt): Promise<import("zod").z.output<S>>;
    (options: AskSessionOptions & { schema?: undefined; worktree?: undefined }, prompt: SessionPrompt): Promise<{ answer: string }>;
    choice<const O extends readonly AskOption[]>(text: string, options: O, opts?: AskCallOptions): Promise<AskOptionId<O[number]>>;
    confirm(text: string, opts?: AskCallOptions): Promise<boolean>;
    text(text: string, opts?: AskCallOptions): Promise<string>;
  };
  /** Declare a record the script writes: its name, under the script's own `wf.<name>.`, and the zod schema of its data. */
  record<S extends import("zod").z.ZodType>(name: string, schema: S): RecordDeclaration<S>;
  /** Write a record the script lists in `workflow({ emits })`: the data is held to the record's schema. */
  emit<S extends import("zod").z.ZodType>(record: RecordDeclaration<S>, data: import("zod").z.input<S>, opts?: CallOptions): Promise<void>;
  read: {
    /**
     * The records of a referenced type that answer a query, and the position to read on from:
     * `{ records, next }`. A wait from `next` misses nothing written after the read.
     */
    records<R extends ScriptRecordRef<any>>(
      type: R,
      query?: ScriptReadOptions & { filter?: ScriptFilter<ScriptRecordData<R>> },
      opts?: CallOptions,
    ): Promise<{ records: Array<ScriptStoredRecord<ScriptRecordData<R>>>; next: number }>;
    /**
     * The records of a list of types: names as text, families written `prefix.*` or references. A list of references written
     * out (`[Ping, Pong]`, or the list a plugin's query builder gives) types the filter and the data of each record by its
     * type; any other list, one that may be empty or has a name as text, takes a filter on any field and gives data of unknown shape.
     */
    records<const T extends ReadonlyArray<string | ScriptRecordRef<any>> = readonly []>(
      query?: ScriptReadOptions & { types?: T; filter?: ScriptTypesFilter<T> },
      opts?: CallOptions,
    ): Promise<{ records: Array<ScriptTypesRecords<T>>; next: number }>;
  };
  /** Open a scope: a group of branches that never outlive it. */
  scope<T>(name: string, opts: (ScopeOptions & { deadline?: undefined }) | undefined, fn: (s: Scope) => Promise<T>): Promise<T>;
  /** With a deadline that fails, the scope gives its value or throws `DeadlineExceeded`. */
  scope<T>(name: string, opts: ScopeOptions & { deadline: Duration; onDeadline: "fail" }, fn: (s: Scope) => Promise<T>): Promise<T>;
  /** With a deadline that may skip (the default), the scope past it gives undefined. */
  scope<T>(name: string, opts: ScopeOptions | undefined, fn: (s: Scope) => Promise<T>): Promise<T | undefined>;
  scope<T>(name: string, fn: (s: Scope) => Promise<T>): Promise<T>;
  /** Branches at once, by the index of a list or the keys of an object; a branch that fails cancels the others. */
  parallel<T>(branches: Array<() => T | Promise<T>>, opts?: { concurrency?: number }): Promise<Awaited<T>[]>;
  parallel<B extends Record<string, () => unknown>>(branches: B, opts?: { concurrency?: number }): Promise<{ [K in keyof B]: Awaited<ReturnType<B[K]>> }>;
  stream<K extends string, T>(name: string, branches: Record<K, () => T | Promise<T>>, opts?: { concurrency?: number }): Stream<K, Awaited<T>>;
  /** The first branch to succeed, with its key; the others are cancelled. */
  race<K extends string, T>(name: string, branches: Record<K, () => T | Promise<T>>): Promise<{ key: K; value: Awaited<T> }>;
  /** The block for at most the duration: past it, undefined. */
  moveOnAfter<T>(name: string, duration: Duration, fn: () => Promise<T>): Promise<T | undefined>;
  /** The block for at most the duration: past it, `DeadlineExceeded` is thrown. */
  failAfter<T>(name: string, duration: Duration, fn: () => Promise<T>): Promise<T>;
  /** Enter a phase the script declares in `workflow({ phases })`: the steps after it belong to it. */
  phase(title: string): void;
  /** A line of the run's output. */
  log(text: string): void;
  /** The clock of the host, recorded: a replay reads the same moment. */
  now(opts?: CallOptions): Promise<number>;
  /** A random number, recorded: a replay reads the same one. */
  random(opts?: CallOptions): Promise<number>;
}

/** How a branch ended: its value, or its error by name and message. A cancelled branch is named `Cancelled`. */
export type Settled<T> = { ok: true; value: T } | { ok: false; error: { name: string; message: string } };

/** A branch of a scope: its key, its outcome, and its value, which throws what the branch threw. */
export interface ScopeBranch<R> {
  readonly key: string;
  settled(): Promise<Settled<R>>;
  value(): Promise<R>;
}

/** What a scope takes: how many branches run at once, what leaving it does, its deadline, and whether it is a shield. */
export interface ScopeOptions {
  concurrency?: number;
  /** Leaving the block normally waits for the branches left (the default) or cancels them. A block that throws cancels them. */
  onExit?: "wait" | "cancel";
  /** Past it the scope is cancelled; `onDeadline` says whether the call gives undefined or throws `DeadlineExceeded`. */
  deadline?: Duration;
  onDeadline?: "skip" | "fail";
  /** An outer cancel waits for the block to end; the owner can still stop it by force. */
  shield?: boolean;
}

/**
 * A group of branches of structured concurrency. Nothing started in it outlives it; the host keeps
 * its branches, their outcomes and the order they were committed in, so a replay reads them in the
 * order the script read them.
 */
export interface Scope {
  readonly path: string[];
  start<R>(key: string, fn: () => R | Promise<R>): ScopeBranch<Awaited<R>>;
  /** A branch that is a run of a registered workflow, a child of this run. */
  run<R = unknown>(key: string, child: { id: string; version?: string; args?: unknown }): ScopeBranch<R>;
  /** The next outcome after the ones read, or null when every branch ended and was read. */
  next(): Promise<{ key: string; result: Settled<unknown> } | null>;
  ready(): Promise<Array<{ key: string; result: Settled<unknown> }>>;
  rest(): Promise<Record<string, Settled<unknown>>>;
  pending(): Promise<string[]>;
  cancel(reason?: string, keys?: string[]): Promise<void>;
}

/** A stream of branches: their outcomes one at a time, in the order the host committed them. Closing it cancels the rest. */
export interface Stream<K extends string, T> extends AsyncIterable<{ key: K; result: Settled<T> }> {
  next(): Promise<{ key: K; result: Settled<T> } | null>;
  ready(): Promise<Array<{ key: K; result: Settled<T> }>>;
  rest(): Promise<Record<K, Settled<T>>>;
  pending(): Promise<K[]>;
  cancel(keys?: K[]): Promise<void>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** What `record(name, schema)` gives: a record a script lists in `workflow({ emits })` and writes with `emit`. */
export interface RecordDeclaration<S extends import("zod").z.ZodType = import("zod").z.ZodType> {
  readonly niwaRecord: true;
  readonly name: string;
  readonly schema: S;
}

/** `niwa.task` is a group, `niwa.task.create` an action: any depth, the name is the path. */
export interface ActionGroup {
  (input?: unknown, opts?: CallOptions): Promise<any>;
  [name: string]: any;
}

/** Explicit `niwa` client passed to `workflow(decl, async (input, niwa) => ...)`: action groups plus workflow helpers. */
export type ScriptClient = Pick<
  ScriptApi,
  | "call"
  | "ask"
  | "sessions"
  | "requests"
  | "turns"
  | "wait"
  | "sleep"
  | "continueAsNew"
  | "emit"
  | "read"
  | "scope"
  | "parallel"
  | "stream"
  | "race"
  | "moveOnAfter"
  | "failAfter"
  | "phase"
  | "log"
  | "now"
  | "random"
> &
  ActionGroup;
