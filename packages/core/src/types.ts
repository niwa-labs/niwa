// Shared contracts of the core. Every core file implements against these types.
// Changing this file is a design decision, not an implementation detail.

import type { BunSQLiteDatabase, drizzle } from "drizzle-orm/bun-sqlite";
import type { z } from "zod";

import type { JsonSchemaValue } from "./question.ts";
import type { PathFilter, ResolvedQuery } from "./record-query.ts";

/** Domain identifiers. Branded: a bare string is not accepted where one of these is expected. */
type Brand<T, B extends string> = T & { readonly __brand: B };
export type RecordId = Brand<string, "RecordId">;
export type Seq = Brand<number, "Seq">;
export type StreamId = Brand<string, "StreamId">;
export type RecordTypeName = Brand<string, "RecordTypeName">;
export type ActionName = Brand<string, "ActionName">;
export type PluginName = Brand<string, "PluginName">;
export type PluginVersion = Brand<string, "PluginVersion">;
/** `${pluginName}/${handlerName}` */
export type HandlerId = Brand<string, "HandlerId">;
/** Unique identifier for one action execution. */
export type OperationId = Brand<string, "OperationId">;
export type ClientId = Brand<string, "ClientId">;
/** The record that issued a grant: what a decision, a record and a child point back to. */
export type GrantId = Brand<string, "GrantId">;
/** What a rule names: exact, `group.*`, or `*`. */
export type Mask = Brand<string, "Mask">;
/** A short secret a connection shows in `hello` to say who it is. */
export type Token = Brand<string, "Token">;
/** What a principal is called: `owner`, a session's mark, a run id, a plugin name, a client label. */
export type PrincipalId = Brand<string, "PrincipalId">;
/** The HMAC of a token under the host's key: what the journal keeps instead of the token. */
export type TokenMac = Brand<string, "TokenMac">;
/** Milliseconds since epoch. */
export type Timestamp = Brand<number, "Timestamp">;

/** What kind of subject a principal is. */
export type PrincipalKind = "owner" | "session" | "run" | "plugin" | "client";

/** Who a connection is, as its token says: the host decides it, the client's label decides nothing. */
export interface Principal {
  readonly kind: PrincipalKind;
  readonly id: PrincipalId;
}

/**
 * What a rule is about: a call, an emitted record type, a harness tool. What a box may reach is said
 * by call rules with a target (`box.read@<path>`, `box.net@<host>`), held by the action that makes it.
 */
export type Verb = "call" | "emit" | "tool";

/** One line of a grant: `verb:name[@target]`, and whether the owner is asked at the moment of the call. */
export interface Rule {
  readonly verb: Verb;
  readonly name: Mask;
  readonly target?: Mask;
  readonly ask: boolean;
}

/** A flat allow-list: what is not in it is forbidden. No deny, no order; the longest match wins. */
export interface Grant {
  readonly rules: readonly Rule[];
}

/**
 * Who did something. Bound by the runtime or the transport, never by a payload.
 *
 * A client carries the principal its token gave the connection and, when that token limits it,
 * the grant in force; a client with no principal is a plain `client` principal.
 */
export interface McpTurn {
  readonly sessionId: string;
  /** An opaque identifier minted by the host for one turn of this session. */
  readonly id: string;
}

export type McpTurnToken = "required" | "transport";

export type Caller =
  | { kind: "host" }
  | { kind: "client"; id: ClientId; principal?: Principal; grant?: GrantId; mcpTurn?: McpTurn }
  | { kind: "handler"; handler: HandlerId };

/** Host-stamped issuing plugin for protected action output. The original caller is retained. */
export type RecordActor = Caller & { readonly issuedBy?: string };

/** A committed record as stored in the journal. */
export interface StoredRecord {
  id: RecordId;
  seq: Seq;
  stream: StreamId;
  type: RecordTypeName;
  schema: number;
  data: unknown;
  actor: RecordActor;
  cause: RecordId | null;
  root: RecordId;
  at: Timestamp;
}

/** What is passed to the journal to append. seq and at are assigned at commit. */
export interface NewRecord {
  id: RecordId;
  stream: StreamId;
  type: RecordTypeName;
  schema: number;
  data: unknown;
  actor: RecordActor;
  cause: RecordId | null;
  root: RecordId;
}

/** A pure transition over JSON record data. Types with the same group in a plugin share entity state. */
export interface RecordGuard<T, S> {
  group: string;
  key(data: T): string;
  initial(): S;
  admit(state: S, data: T): void | { code: string; reason: string };
  fold(state: S, data: T, record: StoredRecord): S;
}

export type EmitBatch<T extends readonly RecordType<any>[], Options = never> = {
  [K in keyof T]: { type: T[K]; data: NoInfer<z.output<T[K]["schema"]>>; opts?: Options };
};

/** A declared record type: `record("ci.build-failed", schema)`. */
export interface RecordType<T> {
  kind: "record";
  name: RecordTypeName;
  version: number;
  schema: z.ZodType<T>;
  guard?: RecordGuard<T, any>;
  /** The plugin that produces the records of this type, so a missing one can be named. */
  provider?: string;
  /**
   * Any client may write this type over the wire. A type is closed by default: only the plugin
   * that declares it writes it.
   */
  open?: boolean;
  /** Only the named provider may produce this fact, even when a client holds an emit grant. */
  providerOnly?: string;
}

/** A JSON Schema, as it travels: a plain document, never a class. */
export type JsonSchema = JsonSchemaValue;

/** One plugin as niwa describes itself: its name, concise summary, and optional skill name. */
export interface PluginDescription {
  name: PluginName;
  summary?: string;
  readonly skill?: string;
}

/**
 * One action as niwa describes itself.
 *
 * The list of actions is the single source for the MCP tools, the CLI commands and this
 * description: the schemas here are the same schemas the
 * action is called with, rendered as JSON Schema.
 */
export interface ActionDescription {
  name: ActionName;
  /** What the action does, in a sentence: for agents and for the CLI. */
  description: string;
  /** What may be done after a call that was cut off: "repeat" | "repeat-with-key" | "do-not-repeat". */
  recovery: Recovery;
  /** What a call changes: "read" | "record" | "write" | "irreversible". */
  effect: Effect;
  /** Where its effect lands, when the action says: "niwa" | "local" | "external". */
  world?: World;
  /** Two separate calls with the same input do what one does, when the action says so. */
  idempotent?: boolean;
  /** The action destroys or overwrites something, when it says so; an irreversible one always does. */
  destructive?: boolean;
  /** Present and true for internal/service/rule-only actions. */
  internal?: boolean;
  /** Present and true for blocking / long-wait actions hidden from default MCP catalogs. */
  blocking?: boolean;
  /** Owning plugin name (or "host" for built-in host actions). */
  plugin?: PluginName;
  /** The schema of the input, as JSON Schema. */
  input: JsonSchema;
  /** The schema of the output, as JSON Schema. */
  output: JsonSchema;
}

/** One record type as niwa describes itself. */
export interface RecordDescription {
  name: RecordTypeName;
  /** The version of this type's schema. */
  version: number;
  /** The schema of the data, as JSON Schema. */
  schema: JsonSchema;
}

/** Selectable schema sections for targeted `describe()` queries. */
export type DescribePart = "input" | "output" | "records";

/** Optional filters for `describe()`: omit all fields for the full catalog. */
export interface DescribeOptions {
  /** Return only this exact action (empty `actions: []` if absent). */
  readonly action?: string;
  /** Return only actions, record types, and plugins belonging to this plugin. */
  readonly plugin?: string;
  /**
   * Schema parts to include: `"input"` (`action.input`), `"output"` (`action.output`),
   * and `"records"` (`types`). Omit for the full catalog.
   */
  readonly parts?: readonly DescribePart[];
}

/** One action from a targeted `describe({ parts })` query where unrequested schemas may be omitted. */
export type PartialActionDescription = Omit<ActionDescription, "input" | "output"> & {
  /** The schema of the input, as JSON Schema (omitted when `"input"` was not requested). */
  input?: JsonSchema;
  /** The schema of the output, as JSON Schema (omitted when `"output"` was not requested). */
  output?: JsonSchema;
};

/** What niwa is: its actions and its record types, with their schemas. */
export interface Description {
  actions: ActionDescription[];
  types: RecordDescription[];
  /** Active plugins visible to the caller that declare at least one public action and/or summary. */
  plugins?: PluginDescription[];
  /** Stable content hash (SHA-256 hex digest) of the registered catalog. */
  digest?: string;
}

/** Targeted `describe({ parts })` answer where unrequested schemas may be omitted. */
export interface PartialDescription {
  actions: PartialActionDescription[];
  types: RecordDescription[];
  /** Active plugins visible to the caller that declare at least one public action and/or summary. */
  plugins?: PluginDescription[];
  /** Stable content hash (SHA-256 hex digest) of the registered catalog. */
  digest?: string;
}

/**
 * One live frame: something an interface needs at once and nobody needs later.
 *
 * A live frame is never a source of truth and nothing may depend on having received one.
 * The complete message is committed as a record when it is
 * complete; a frame that nobody received is simply lost.
 *
 * The shape of the payload belongs to whoever owns the channel; the frame itself carries the
 * channel it came from, so a consumer that listens to several channels can tell them apart.
 */
export interface LiveFrame<T = unknown> {
  /** The channel the frame was sent on. */
  channel: string;
  /** The payload of the frame. */
  data: T;
}

export type Recovery = "repeat" | "repeat-with-key" | "do-not-repeat";

/**
 * What a call of an action changes.
 *
 * "read" changes nothing; "record" writes only niwa's own records (a plan, a task, a note) and
 * changes nothing outside; "write" changes something outside that can be put back; "irreversible"
 * changes something that cannot be taken back. A mask never grants an irreversible action: only a
 * rule that names it does.
 */
export type Effect = "read" | "record" | "write" | "irreversible";

/**
 * Where the effect of an action lands: "niwa" its own journal and home, "local" this machine (files,
 * processes, repositories), "external" a system elsewhere (a server, a chat, a forge).
 */
export type World = "niwa" | "local" | "external";

/** Typed Drizzle ORM client over the shared SQLite database (`<home>/journal.db`). */
export type DrizzleDb = BunSQLiteDatabase<Record<string, never>>;

/** Raw `bun:sqlite` `Database` type derived via Drizzle without importing `bun:sqlite` directly in core contracts. */
export type SqliteDatabase = ReturnType<typeof drizzle>["$client"];

/** Rejects Promise/thenable return values on synchronous database transaction callbacks. */
export type SyncResult<T> = [Extract<T, PromiseLike<unknown>>] extends [never] ? unknown : never;

/**
 * Synchronous Drizzle + SQLite transaction handle passed to `ctx.db.transaction(fn)` inside an action.
 *
 * Exposes all Drizzle query builders directly (`tx.select()`, `tx.insert()`, `tx.update()`,
 * `tx.delete()`, etc.) alongside `tx.emit()` / `tx.emitAll()`, which preserve the action's caller
 * attribution (`actor`, including `issuedBy`), causal placement (`stream`, `cause`, `root`),
 * operation-derived idempotent record ids, and `terminalClaimOf` inside the exact same SQLite
 * transaction. `onCommit` listeners and subscription pumps run only after the outermost transaction
 * commits (never on rollback).
 */
export interface ActionDbTransaction extends Omit<DrizzleDb, "transaction"> {
  /** Typed Drizzle ORM client participating in this SQLite transaction. */
  readonly client: DrizzleDb;
  /** Raw `bun:sqlite` connection participating in this transaction (escape hatch for FTS5/PRAGMA). */
  readonly sqlite: SqliteDatabase;
  /**
   * Append a record of a type the action's own plugin declares in this same SQLite transaction.
   * Identical placement, caller attribution, and operation-derived idempotency to `ctx.emit`.
   */
  emit<T>(type: RecordType<T>, data: T): StoredRecord;
  /** Append a batch of records atomically in this same SQLite transaction, identically to `ctx.emitAll`. */
  emitAll<const T extends readonly RecordType<any>[]>(entries: EmitBatch<T>): StoredRecord[];
  /** Nested synchronous savepoint inside this transaction. */
  transaction<T>(fn: (tx: ActionDbTransaction) => T & SyncResult<T>): T;
}

/**
 * Database surface on `ActionContext` for actions running on a host.
 *
 * Prefer `ctx.db.transaction((tx) => ...)` inside action `run` handlers whenever writing Drizzle
 * rows alongside emitting records so caller attribution, causal chains, and operation-derived ids
 * are preserved atomically.
 */
export interface ActionDb {
  /** Typed Drizzle ORM client over the shared SQLite connection. */
  readonly client: DrizzleDb;
  /** Alias for `client`. */
  readonly drizzle: DrizzleDb;
  /** Raw `bun:sqlite` connection (escape hatch for FTS5/PRAGMA/custom triggers). */
  readonly sqlite: SqliteDatabase;
  /** Whether the underlying SQLite database is currently open. */
  readonly open: boolean;
  /**
   * Execute a synchronous callback inside a SQLite transaction (`BEGIN IMMEDIATE`, or `SAVEPOINT`
   * when nested). Async callbacks / thenable return values are rejected and rolled back.
   */
  transaction<T>(fn: (tx: ActionDbTransaction) => T & SyncResult<T>): T;
}

export interface ActionContext {
  /** Shared SQLite + Drizzle ORM database surface with action-attributed transactional emit. */
  readonly db: ActionDb;
  /** Operation identifier of this call. */
  operationId: OperationId;
  /**
   * Aborted when the caller cancels this call; absent for a call nobody can cancel.
   */
  signal?: AbortSignal;
  caller: Caller;
  /**
   * The owner's answer that let this very call through at the door, when the call asked and was
   * answered. Absent for a call that did not ask, and for any call made inside an action.
   */
  answered?: AskScope;
  /**
   * Write a record of a type the action's own plugin declares.
   *
   * The runtime places the record: the actor is the caller, and the id follows the operation.
   */
  emit<T>(type: RecordType<T>, data: T): Promise<StoredRecord>;
  /** Commit all records or refuse the whole batch. */
  emitAll<const T extends readonly RecordType<any>[]>(entries: EmitBatch<T>): Promise<StoredRecord[]>;
  /** Call another action directly with the same caller (or an explicit principal via `as`). */
  step: ActionStep;
}

/** Direct nested action call available inside an action's `run` body. */
export interface ActionStep {
  /** Call the action and return its output; throws on failure, denial, or invalid input/output. */
  <I, O, In = I>(action: ActionTarget<I, O, In>, input: NoInfer<In>, opts?: ActionStepOptions): Promise<O>;
  /** Call the action and return its structured Outcome instead of throwing. */
  outcome<I, O, In = I>(
    action: ActionTarget<I, O, In>,
    input: NoInfer<In>,
    opts?: ActionStepOptions,
  ): Promise<Outcome<O>>;
}

/** How an action makes a call of its own. */
export interface ActionStepOptions {
  /**
   * Make the call as this principal, not as the action's own work: an action that acts for its
   * caller (an agent call of a run starting the run's session) holds what it calls to the caller's grant.
   */
  readonly as?: Principal;
}

/**
 * The client-side face of an action: its name and its two schemas, with nothing to run.
 *
 * A typed reference is what a caller holds to call an action it does not own: `niwa.call(ref,
 * input)` is checked by the type checker for the input and the output, on the host and on a
 * client. The module that serves the action builds its real action from the same reference
 * (`action(ref, { recovery, run })`), so the schemas on both sides are one value.
 *
 * `I` is what the schema produces and `In` is what it accepts: a caller passes what the schema
 * takes, not what it produces. A branded or transformed field — a `TaskId`, a `SessionRef`, a
 * prompt that becomes sections — is given as it is written down, and the schema does the rest.
 * `In` defaults to `I`, so a schema that takes what it produces needs no third parameter.
 */
export interface ActionRef<I, O, In = I, TTarget extends string = never> {
  name: ActionName;
  description: string;
  input: z.ZodType<I, In>;
  output: z.ZodType<O>;
  /** Hidden from default agent tool catalogs, default niwa.describe, and workflow script declarations. */
  readonly internal?: boolean;
  /** Blocking / long-wait action hidden from default MCP catalogs unless opted in. */
  readonly blocking?: boolean;
  /**
   * The `@target` of a call: what a rule `name@target` of a grant is matched against, such as the
   * area of `rin.decide`. Absent for an action whose rules have no target.
   */
  target?(input: I): string | undefined;
  /**
   * Type-level only, never present at runtime: what `target(input)` returns, so `allow(ref, target)`
   * and `ask(ref, target)` check the target of a rule. `never` is an action whose rules have no
   * target. It is written as a method so the type stays bivariant: a targeted reference is still
   * accepted wherever an `ActionRef<I, O, In>` is.
   */
  [TARGET_TYPE]?(target: TTarget): void;
}

/** The type-level key of the target a reference declares; it has no value. */
export declare const TARGET_TYPE: unique symbol;

/** What a call, a step or an adjustment accepts: a typed reference, an action, or a bare name. */
export type ActionTarget<I, O, In = I> = ActionRef<I, O, In> | ActionName;

/** A declared action: `action("telegram.send", { ... })`. It is a reference that also runs. */
export interface Action<I, O, In = I, TTarget extends string = never> extends ActionRef<I, O, In, TTarget> {
  kind: "action";
  recovery: Recovery;
  /** The first single emit claims the right to act. Its refusal always ends this action before any external effect. */
  terminalClaim?: RecordTypeName;
  /** What a call changes: with `classify`, the most a call can change. */
  effect: Effect;
  /** The class of one call, from the input it is made with; absent when every call has `effect`. */
  classify?(input: I): Effect | Promise<Effect>;
  /** Where its effect lands; absent when the action does not say. */
  world?: World;
  /** Two separate calls with the same input do what one does; absent when the action does not say. */
  idempotent?: boolean;
  /** The action destroys or overwrites something; absent when it does not say. */
  destructive?: boolean;
  /**
   * Host-registered non-journaling snapshot read mode (e.g. `surface.read`).
   * Set only by the registering plugin on the action definition — never caller-selectable
   * and never inferred from `effect: "read"`. Preserves normal authorization and denial audits,
   * skips durable call-operation journaling, and forbids journal emits or write transactions.
   */
  readonly snapshotRead?: true;
  run(input: I, ctx: ActionContext): Promise<O>;
}

export type Outcome<O> =
  | { status: "completed"; value: O }
  | { status: "denied"; reason: string }
  | { status: "failed"; error: string; effectPossible: boolean }
  | { status: "unknown" }
  /** The work the step stood for was given up: the step was not called, or its call was cut short. */
  | { status: "cancelled"; reason: string };

/** Options for calling an action from inside a reactive record handler. */
export interface HandlerCallOptions {
  /** Why the handler makes this call. */
  readonly reason?: string;
  /** Make the call as this principal, holding it to its grant. */
  readonly as?: Principal;
  /** Optional explicit operation id. */
  readonly operationId?: OperationId;
  /** Optional abort signal. */
  readonly signal?: AbortSignal;
}

/** What a caller may say with a call. */
export interface CallOptions {
  /** Why the caller makes this call: shown in the question when a rule of its grant asks. */
  reason?: string;
  /**
   * The caller's own id for this call, for asking again after a broken connection: the same id with
   * the same action and input answers what the first call answered, and another call under it is a
   * conflict. It is the caller's: another caller's id is another call.
   */
  operation?: string;
  /** A one-use lease from this connection's protected MCP turn preflight. Not an action argument. */
  mcpTurnLease?: string;
  /**
   * Stop waiting for the answer: the caller's request was cancelled, so the call is cancelled with
   * it. The promise rejects with the signal's reason, and the host is told to stop the work it can
   * stop — a wait releases what it holds; an effect that began is not unwound, and a retry under
   * the same operation id decides what a retry of it always decides.
   */
  signal?: AbortSignal;
}

/** Options for writing a record that may be linked to other records. */
export interface EmitOptions {
  /**
   * An explicit id. The same id with the same content returns the existing record; the same id
   * with different content is an integrity error.
   */
  id?: string;
  /** Records this one depends on, apart from its cause: the other dependencies of a merge. */
  links?: RecordId[];
}

/** Runtime context passed to a reactive `api.on(...)` record handler. */
export interface HandlerContext {
  /** The triggering journal record. */
  readonly record: StoredRecord;
  /** The subscription handler id (`${pluginName}/${id}`). */
  readonly handler: HandlerId;
  /** Host clock in milliseconds since epoch. */
  now(): Timestamp;
  /**
   * Shared SQLite + Drizzle ORM database surface whose `tx.emit` attributes records to this
   * handler (`actor: { kind: "handler", handler }`, `cause: record.id`, `root: record.root`).
   */
  readonly db: ActionDb;
  /** Call an action directly; throws on failure, denial, or validation error. */
  call<I, O, In = I>(action: ActionTarget<I, O, In>, input: NoInfer<In>, opts?: HandlerCallOptions): Promise<O>;
  /** Call an action directly and return its structured Outcome instead of throwing. */
  outcome<I, O, In = I>(action: ActionTarget<I, O, In>, input: NoInfer<In>, opts?: HandlerCallOptions): Promise<Outcome<O>>;
  /**
   * Write a record owned by this plugin with `actor: { kind: "handler", handler }`,
   * `cause: record.id`, and `root: record.root`.
   */
  emit<T>(type: RecordType<T>, data: T, opts?: EmitOptions): Promise<StoredRecord>;
  /** Write a batch of owned records atomically with handler attribution and causal placement. */
  emitAll<const T extends readonly RecordType<any>[]>(entries: EmitBatch<T, EmitOptions>): Promise<StoredRecord[]>;
}

export type Handler<T> = (data: T, ctx: HandlerContext, record: StoredRecord) => Promise<void> | void;

/** What a call carries when its caller is held to the grant: the input the question shows, and why. */
export interface AuthorizeHow {
  readonly input?: unknown;
  readonly reason?: string;
  /** What is held to the grant is a read of the journal, not a call: under a rule that asks it is denied, not asked. */
  readonly read?: true;
  /** The step of a run the call is made at, written with the decision. */
  readonly step?: string;
  /** The version of the policy that narrowed the caller's grant (the `allow` of a run), written with the decision. */
  readonly policy?: string;
}

/** What the owner may answer to a question of a grant. */
export const ASK_SCOPES = ["once", "run", "always"] as const;

/** `once`: this call. `run`: this action for the subject's lifetime. `always`: written into its grant. */
export type AskScope = (typeof ASK_SCOPES)[number];

/** What a question to the owner comes to: an answer that lets the call through, or none that does. */
export type AskOutcome = AskScope | "refused" | "unanswered";

/** One call that waits for the owner's answer: who, what, with which input, and the caller's reason. */
export interface AskQuestion {
  readonly principal: Principal;
  readonly grant: GrantId;
  /** The action called. */
  readonly name: string;
  /** The `@target` of the call, when the action has one. */
  readonly target?: string;
  /** The rule that asks, as the grant states it. */
  readonly rule: string;
  readonly input: unknown;
  /** Why the caller says it needs this, when it said. */
  readonly reason?: string;
}

/** Ask the owner about a call and wait: the host answers from the answers in force, or by a request. */
export type Ask = (question: AskQuestion) => Promise<AskOutcome>;

/**
 * What a plugin gives the host to put a question to the owner (`PluginApi.asker`): the requests
 * module. `now` is the clock of the host, for a deadline. It never rejects: no owner to ask is "unanswered".
 */
export type Asker = (question: AskQuestion, now: Timestamp) => Promise<AskOutcome>;

/** A record in a trace: the record, and how far down from the start it is. */
export interface TracedRecord extends StoredRecord {
  /** 0 for the record the trace started from, 1 for what it grew into, and so on. */
  depth: number;
}

/** Query over the journal: records of one type, optionally with data[field] === equals, after a position. */
export interface JournalQuery {
  type: RecordTypeName;
  field?: string;
  equals?: string | number;
  after?: Seq;
}

/** A record to append, with the links it declares. */
export interface AppendEntry {
  record: NewRecord;
  /** Set by the runner for the declared initial claim of this action attempt. */
  terminalClaimOf?: OperationId;
  /** Records this one depends on, apart from its cause. */
  links?: RecordId[];
}

/** What a plugin may read of the journal. */
export interface JournalReader {
  /** Last committed sequence when this writer opened the journal. Fixed for the lifetime of the writer, including plugin replacements. */
  readonly openingSeq?: Seq;
  get(id: RecordId): StoredRecord | undefined;
  /** Records with seq > from, ascending; optionally only these types, optionally at most `limit`. */
  since(from: Seq, types?: RecordTypeName[], limit?: number, stream?: StreamId): StoredRecord[];
  find(q: JournalQuery): StoredRecord[];
  /** The records that answer a query, in commit order; at most `limit` of them when it is given. */
  query(q: ResolvedQuery, limit?: number): StoredRecord[];
  /** The last `count` records that answer a query, in commit order; read from the end, so the cost does not follow the journal's size. */
  tail(q: ResolvedQuery, count: number): StoredRecord[];
  /** Highest committed seq, 0 when empty. */
  last(): Seq;
}

/** The journal: one SQLite file, one writer. Synchronous; every method is one transaction. */
export interface Journal extends JournalReader {
  /** Random id of this writer, recorded in the database when the journal was opened. */
  readonly instance: string;
  setGuards(types: readonly RecordType<any>[]): void;
  /** Idempotent by id: same content returns the existing record, different content throws IntegrityError. */
  append(rec: NewRecord): StoredRecord;
  /** All or nothing, in one transaction. */
  appendMany(recs: NewRecord[]): StoredRecord[];
  /** All or nothing, in one transaction, each record with the links it declares. */
  appendAll(entries: AppendEntry[], batch?: RecordId): StoredRecord[];
  /** The records a record depends on, apart from its cause. */
  linksOf(id: RecordId): RecordId[];
  /** The records that grew from a record: what it caused, and what depends on it through a link. */
  dependentsOf(id: RecordId): RecordId[];
  close(): void;
}

/** Built-in record type names written by the core itself. */
export const CORE = {
  recordRefused: "niwa.record.refused",
  handlerFailed: "niwa.handler.failed",           // { handler, record, seq, error }
  stateChanged: "niwa.state.changed",             // { plugin, name, op, value }
  accessIssued: "niwa.access.issued",             // { mac, principal, mcpTurnFence? }
  accessGranted: "niwa.access.granted",           // { principal, rules, parent? }
  accessClosed: "niwa.access.closed",             // { grant, principal, reason }
  accessDecided: "niwa.access.decided",           // { principal, verb, name, grant, outcome, rule?, reason?, missing? }
  accessProfile: "niwa.access.profile",           // { name, rules }
  accessSwitched: "niwa.access.switched",         // { all }
  accessAnswered: "niwa.access.answered",         // { grant, principal, name, target?, scope, request? }
  pluginInstalled: "niwa.plugin.installed",       // { plugin, version, module, hash }
  pluginUninstalled: "niwa.plugin.uninstalled",   // { plugin, hash }
  pluginTrialFailed: "niwa.plugin.trial-failed",  // { plugin, releaseId, version, hash, phase, stage, error, disabled }
  pluginRolledBack: "niwa.plugin.rolled-back",    // { plugin, failedReleaseId, restoredReleaseId, failedVersion, restoredVersion, failedHash, restoredHash, phase, reason }
  subscriptionPosition: "niwa.subscription.position", // { subscription, seq, reason }
  callBegan: "niwa.call.began",                   // { operation, action, digest }
  callSettled: "niwa.call.settled",               // { operation, action, digest, outcome }
} as const;
