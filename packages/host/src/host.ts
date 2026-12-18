// The host: the one process that owns the journal and runs the plugins.
//
// The rules this file keeps:
// - one writer: the journal is opened once, and only here;
// - append first, publish after: nobody sees a record before it is committed;
// - reactive subscriptions track a persisted cursor per handler and advance only after handling;
// - a client is named by the host from the connection, never by what it sends.

import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Database } from "bun:sqlite";
import { homedir } from "node:os";

import { z } from "zod";

import {
  effectOfCall,
  RecordRefused,
  action,
  actionName,
  compactJsonSchema,
  decodeCursor,
  DEFAULT_PAGE_LIMIT,
  encodeCursor,
  hashCursorFilter,
  isFlowAction,
  grant,
  isHarnessStartAction,
  isInternalAction,
  toolNameOf,
  packPageWithinBytes,
  realClock,
  SUMMARY_DEFAULT_MAX_BYTES,
  SUMMARY_HARD_MAX_BYTES,
  toJsonSchema,
  PluginInstallFailed,
  CallError,
  CatchableError,
  effectPossibleAfter,
  LostOwnership,
  MissingNeed,
  MissingProvider,
  MissingReader,
  NotSent,
  UnknownAction,
  UnknownType,
  ValidationError,
  WriterBusy,
  causes,
  trace,
  DeniedError,
  OWNER,
  OWNER_TOKEN_FILE,
  principalOf,
  CORE_TYPES,
  newId,
  newRecordId,
  recordId,
  recordTypeName,
  seq,
  streamId,
  timestamp,
  targetName,
  matchesQuery,
  stableJson,
  overlaps,
  resolveQuery,
  selectsType,
} from "@niwa-labs/core";
import type {
  AccessScope,
  Standing,
  ScopeCallOptions,
  ScopePolicyFn,
  ScopedTool,
  ActionDescription,
  ArtifactStore,
  SecretStore,
  Clock,
  DeniedDetails,
  ActionRef,
  ActionTarget,
  Action,
  ActionName,
  ActionStep,
  ActionStepOptions,
  Ask,
  AskOutcome,
  AuthorizeHow,
  Asker,
  CallOptions,
  Grant,
  AppendEntry,
  Caller,
  McpTurn,
  McpTurnToken,
  Effect,
  ClientId,
  DescribeOptions,
  Description,
  EmitOptions,
  EmitBatch,
  Handler,
  HandlerCallOptions,
  HandlerContext,
  HandlerId,
  Journal,
  JsonSchema,
  LiveFrame,
  NewRecord,
  OperationId,
  Outcome,
  PartialActionDescription,
  PartialDescription,
  PluginDescription,
  PluginName,
  PluginVersion,
  Principal,
  RecordDescription,
  RecordId,
  RecordType,
  RecordTypeName,
  Recovery,
  RuleSpec,
  Seq,
  StreamId,
  Timestamp,
  StoredRecord,
  Token,
  TokenMac,
  TracedRecord,
  Verb,
  RecordReadQuery,
  RecordQuery,
  ResolvedQuery,
} from "@niwa-labs/core";
import {
  buildActionDescription,
  describeRecordType,
  fingerprintAction,
  fingerprintRecordType,
  hashDigestParts,
  resolveDescribeSchemas,
} from "./describe.ts";
import {
  decide,
  permit,
  settleAsk,
  openJournal,
} from "@niwa-labs/core/journal";
import type { Permit, SqliteJournalHandle } from "@niwa-labs/core/journal";
import { Doors, loadHostKey } from "./doors.ts";
import { MCP_TURN_SESSIONS } from "@niwa-labs/plugin";
import { ScopeBindings, resolveScope, scopedStanding, visibleRules } from "./scope.ts";
import {
  readOwnerToken,
  LiveBus,
  LiveFeed,
  channelName,
  frameFor,
  decodeClientMessage,
  diagnosticHintSchema,
  encode,
  lineDecoder,
  requestIdOf,
  socketPath,
  CAUSES_ACTION,
  CausesOutput,
  DESCRIBE_ACTION,
  DescribeInput,
  RECORDS_READ_ACTION,
  RECORDS_SEARCH_ACTION,
  STATUS_ACTION,
  StatusInput,
  STOP_ACTION,
  StatusOutput,
  TRACE_ACTION,
  DescriptionOutput,
  RecordWalkInput,
  RecordsOutput,
  RecordsReadInput,
  RecordsSearchInput,
  TracedRecordsOutput,
} from "@niwa-labs/client";
import {
  ACCESS_PLUGIN_NAME,
  ACCESS_PLUGIN_SUMMARY,
  canCallAction,
  causesJournalRecords,
  HOST_PLUGIN_NAME,
  HOST_PLUGIN_SUMMARY,
  PLUGIN_PLUGIN_NAME,
  PLUGIN_PLUGIN_SUMMARY,
  readJournalRecords,
  searchJournalRecords,
  traceJournalRecords,
} from "./observation-helpers.ts";
import type { RecordsPageResult } from "./observation-helpers.ts";
import { AccessControl } from "./access-control.ts";
import { CallOperations } from "./call-operations.ts";
import { accessActions } from "./access-actions.ts";
import {
  PluginInstalledData,
  PluginRolledBackData,
  pluginInstallAction,
  pluginReleasesAction,
  pluginRollbackAction,
  pluginUninstallAction,
  pruneStaleCopies,
  removeCopyIfUnkept,
  removeStaleCopies,
  restorePluginRelease,
} from "./plugin-install.ts";
import type { PluginInstallation, PluginRollbackResult } from "./plugin-install.ts";
import { PluginReleaseStore } from "./plugin-releases.ts";
import type { PluginRelease } from "./plugin-releases.ts";
import { pluginVersion, pluginName } from "@niwa-labs/plugin";
import { artifactStore, secretStore } from "./stores.ts";
import type { HostMessage, LiveSubscription, RecordFeed } from "@niwa-labs/client";
import { isTrigger } from "@niwa-labs/plugin";
import type { Trigger } from "@niwa-labs/plugin";
import type { ActionDb, ActionDbTransaction, AppliedMigration, DrizzleDb, OfferKey, Offered, HandlerOptions, Plugin, PluginDb, PluginDbTransaction, PluginMigration, PluginNeeds, Service, ServiceContext, ServiceStop, Subscribable, Subscriber, SubscriptionConcurrency, SubscriptionKey, SubscriptionStart, SyncResult } from "@niwa-labs/plugin";
import type { Host, HostDb, HostDbTransaction, HostOptions } from "./host-types.ts";

function readHostVersion(): string {
  for (let dir = dirname(fileURLToPath(import.meta.url)); ; dir = dirname(dir)) {
    const candidate = join(dir, "package.json");
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { version?: unknown };
        if (typeof parsed.version === "string" && parsed.version.length > 0) return parsed.version;
      } catch {
        // Continue walking up to the enclosing package manifest.
      }
    }
    if (dirname(dir) === dir) return "0.0.0";
  }
}

/** The reader of an offer point that the host itself reads. */
const HOST_READER = "host";
const HOST_VERSION = readHostVersion();

type AnyType = RecordType<any>;
type AnyAction = Action<any, any>;

// The brand constructors this file needs: each name is built here from parts that are valid.

function handlerIdOf(value: string): HandlerId {
  return value as HandlerId;
}

function clientIdOf(value: string): ClientId {
  return value as ClientId;
}

function newOperationId(): OperationId {
  return newId("op") as OperationId;
}

/**
 * The clock of the transport: the real time.
 *
 * The probe of the socket is about the transport, not about the domain time of the host, so it
 * waits on the real clock and not on the clock of the host: a host whose clock is moved by hand
 * must not hang its own start.
 */
const TRANSPORT_CLOCK: Clock = realClock();

/** A call a client named with an operation id: the id it runs under, and what to do as it begins. */
interface MadeUnder {
  readonly actor: Caller;
  readonly operation: OperationId;
  began(): void;
}

/**
 * What a call outside an invocation ended with.
 *
 * A call that was denied, or whose input or output did not fit, ends here and not with an
 * exception: `step.outcome` asks for the outcome, and the code that asked decides what to do
 * with it.
 */
type OutsideCall<O> =
  | { kind: "completed"; value: O }
  | { kind: "unknown-action"; action: ActionName }
  | { kind: "denied"; reason: string; denied?: DeniedDetails }
  | { kind: "invalid-input"; message: string; issues: unknown }
  | { kind: "invalid-output"; message: string; issues: unknown };

/** The records the table of the doors is folded from. */
const ACCESS_TYPES = new Set<string>([
  CORE_TYPES.accessIssued,
  CORE_TYPES.accessGranted,
  CORE_TYPES.accessClosed,
  CORE_TYPES.accessProfile,
  CORE_TYPES.accessSwitched,
  CORE_TYPES.accessAnswered,
]);

/** Placement of one emitted record in the journal. */
interface Placement {
  readonly id: RecordId;
  readonly stream: StreamId;
  readonly cause: RecordId | null;
  readonly root: RecordId;
}

/** Synchronous transactional emit helper backing `ActionDb`. */
interface ActionEmitSync {
  emit<T>(type: RecordType<T>, data: T): StoredRecord;
  emitAll<const T extends readonly RecordType<any>[]>(entries: EmitBatch<T>): StoredRecord[];
  snapshot(): unknown;
  restore(saved: unknown): void;
}

/** The types the core writes itself: nothing outside writes them. */
const CORE_TYPE_NAMES = new Set<string>(Object.values(CORE_TYPES));

/** What a handler says about the records it subscribes to, checked when it is registered. */
interface Subscribing {
  /** Equality on paths of the data: records that do not hold it advance the cursor and wake nothing. */
  readonly filter: Readonly<Record<string, unknown>> | undefined;
  /** Where a new subscription starts: now, the start, or the position a subscriber from the journal gives. */
  readonly from: SubscriptionStart | Seq;
  /** A limit on concurrent in-flight records, or one per selected key. */
  readonly concurrency: SubscriptionConcurrency<any>;
  /** How many of its own writes may stand on the chain of a record that wakes it; 0 when none may. */
  readonly depth: number;
}

/** The options of a handler as the host keeps them, refused when they cannot be served. */
function subscribingOf(where: string, options: HandlerOptions<any>): Subscribing {
  const concurrency = options.concurrency === undefined ? 1 : options.concurrency;
  if (typeof concurrency === "number") {
    if (!(concurrency === Infinity || (Number.isInteger(concurrency) && concurrency >= 1))) {
      throw new TypeError(`${where}: concurrency is a whole number from 1 or Infinity, not ${String(concurrency)}`);
    }
  } else if (concurrency === null || typeof concurrency !== "object" || Array.isArray(concurrency) || typeof concurrency.by !== "function") {
    throw new TypeError(`${where}: keyed concurrency requires { by: (data) => key }`);
  }
  const depth = options.reentrant?.depth ?? 0;
  if (options.reentrant !== undefined && !(Number.isInteger(depth) && depth >= 1)) {
    throw new TypeError(`${where}: the depth of a reentrant handler is a whole number from 1, not ${String(depth)}`);
  }
  const from = options.from ?? "now";
  if (from !== "now" && from !== "start") throw new TypeError(`${where}: from is "now" or "start", not ${String(from)}`);
  const filter = options.filter as Readonly<Record<string, unknown>> | undefined;
  if (filter !== undefined && (typeof filter !== "object" || filter === null || Array.isArray(filter))) {
    throw new TypeError(`${where}: a filter is an object of values by field name or dotted path`);
  }
  return { filter, from, concurrency, depth };
}

/** One record source inside a handler registration. */
interface HandlerSource {
  readonly type: AnyType;
  readonly filter: Readonly<Record<string, unknown>> | undefined;
  /** Set when the source is a trigger: the plugin named as the one that writes its records. */
  readonly trigger?: { readonly provider: string | undefined };
}

/** One handler a plugin declared. */
interface HandlerEntry {
  readonly name: string;
  readonly sources: readonly HandlerSource[];
  readonly multi: boolean;
  readonly handler: Handler<any>;
  /** The record types another plugin has to declare for this handler to work. */
  readonly requires: readonly AnyType[];
  readonly subscribing: Subscribing;
}

/** A subscription the host serves: a handler a plugin registered, or a subscriber it reads from the journal. */
interface Served {
  readonly owner: PluginName;
  /** The record types it reads, as names or families: every type of its selectors. */
  readonly types: readonly RecordTypeName[];
  /** What wakes it: a record of one selector's types whose data holds that selector's filter. */
  readonly selectors: readonly Selector[];
  /** Matching sources (with schema versions) for static `api.on` handlers; undefined for dynamic `api.subscribers`. */
  readonly sources: readonly HandlerSource[] | undefined;
  readonly multi: boolean;
  readonly handler: Handler<any>;
  readonly subscribing: Subscribing;
  /** The position after which it admits nothing: the end of a subscriber that ended. */
  readonly until?: Seq;
}

/** In-memory cursor and in-flight execution tracker for one reactive subscription. */
interface SubscriptionRuntime {
  /** Durable contiguous seq persisted in `subscription_cursors`. */
  cursor: Seq;
  /** Currently executing record seqs mapped to their optional concurrency key. */
  readonly running: Map<Seq, SubscriptionKey | undefined>;
  /** Completed or passed-over record seqs > cursor awaiting an earlier in-flight seq. */
  readonly done: Set<Seq>;
  /** Currently active concurrency keys for `{ by }` subscriptions. */
  readonly activeKeys: Set<SubscriptionKey>;
}

/**
 * One part of what wakes a subscription: a query of the core without a position. The types are
 * absent when the query names none, as they are in the core: every type.
 */
type Selector = Omit<ResolvedQuery, "from">;

/** What one installed version of a plugin declared while its setup function ran. */
interface Installed {
  readonly source: Plugin;
  /** Known once the setup has run: the default version covers the handlers it registered. */
  version: PluginVersion;
  readonly types: AnyType[];
  readonly actions: AnyAction[];
  readonly handlers: HandlerEntry[];
  /** The services the plugin declared: they run while the host serves. */
  readonly services: Service[];
  /** The profiles the plugin declared: the only ones it may set. */
  readonly profiles: Set<string>;
  /** Default rules registered via `api.profile` for profile rebuild after rollback/unload. */
  readonly profileDefaults: Map<string, () => readonly RuleSpec[]>;
  /** The actions the plugin reads from the journal as it grows, besides the ones it declared. */
  readonly catalogs: Array<() => readonly AnyAction[]>;
  /** The subscriptions the plugin reads from the journal as it grows, besides the handlers it registered. */
  readonly subscribers: Array<() => readonly Subscriber[]>;
  /** How the plugin puts the question of an `ask` rule to the owner, when it does. */
  asker?: Asker;
  /** The counts the plugin shows in the status of the host. */
  summary?: () => Record<string, number>;
  /** Last collected diagnostic summary for `niwa.host.status` detail views (with age & isolated error). */
  lastSummary?: {
    readonly counts?: Record<string, number>;
    readonly observedAt: number;
    readonly error?: string;
  };
  /** What the plugin offers at the points other plugins read, by the name of the point. */
  readonly offers: Array<{ readonly key: OfferKey<unknown>; readonly value: unknown }>;
  /** The points the plugin read in its setup: a plugin installed after it may not offer there. */
  readonly readInSetup: Set<string>;
  /** What the plugin needs the host to serve, besides what it declares itself. */
  readonly needs: { readonly actions: Set<string>; readonly types: Set<string> };
  /** Synchronous post-commit observers registered via `api.onCommit`. */
  readonly commitListeners: Set<(records: readonly StoredRecord[]) => void>;
  /** Additive SQLite migrations staged by this plugin via `api.db.migrate`. */
  readonly migrations: PluginMigration[];
}

/** A dynamic plugin disabled during this boot, with any staged exports captured before unload. */
interface DisabledBootPlugin {
  readonly release: PluginRelease;
  readonly knownExports: boolean;
  readonly types: ReadonlySet<string>;
  readonly actions: ReadonlySet<string>;
}

/**
 * A live view of the journal. It is subscribed before the history is read, so a record
 * committed in between is buffered and not lost; the cursor makes the handover duplicate-free.
 */
class Feed {
  private readonly queue: StoredRecord[] = [];
  private wake: (() => void) | undefined;
  private closed = false;

  constructor(private readonly query: ResolvedQuery) {}

  push(record: StoredRecord): void {
    if (this.closed) return;
    if (!matchesQuery({ ...this.query, from: undefined }, record)) return;
    this.queue.push(record);
    this.notify();
  }

  close(): void {
    this.closed = true;
    this.notify();
  }

  /** The records that arrive from here on, after the position given, until the feed is closed. */
  async *iterate(from: Seq): AsyncGenerator<StoredRecord, void, undefined> {
    let cursor = from;
    while (!this.closed) {
      const record = this.queue.shift();
      if (record === undefined) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
      } else if (record.seq > cursor) {
        cursor = record.seq;
        yield record;
      }
    }
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }
}

/** Live frames a client may have waiting in its socket queue; the frames past it are dropped. */
const MAX_LIVE_BACKLOG = 256;

interface McpTurnLease {
  readonly turn: McpTurn;
  readonly grant: NonNullable<Extract<Caller, { kind: "client" }>["grant"]>;
  readonly expiresAt: number;
}

const MCP_TURN_LEASE_TTL_MS = 15_000;
const MAX_MCP_TURN_LEASES = 128;

/** One connection of a client. Its caller is named by the host: the label is only for people. */
class Connection {
  readonly mcpTurnLeases = new Map<string, McpTurnLease>();
  mcpTransport?: TokenMac;
  /** The subscriptions this connection opened: closed with it. */
  readonly feeds = new Set<Feed>();
  /** The live channels this connection listens on: closed with it. */
  readonly liveFeeds = new Set<LiveFeed>();
  /**
   * The calls this connection made that it can still cancel, by their request id: the request's
   * answer is the abort of the controller. An entry lives exactly as long as the call runs.
   */
  readonly cancellable = new Map<number, AbortController>();
  private readonly receive: (chunk: Uint8Array | string) => void;
  /** The frames the socket did not take yet; the head may be partly written. */
  private readonly queue: Uint8Array[] = [];
  private open = true;
  private greeted = false;
  private id: ClientId;
  /** Who the token of the connection says it is; a connection with none is a plain client. */
  private who: Principal;
  private named = false;

  constructor(
    private readonly socket: Bun.Socket<Connection>,
    private readonly number: number,
    onMessage: (connection: Connection, raw: unknown) => void,
  ) {
    this.id = clientIdOf(`client#${number}`);
    this.who = principalOf("client", this.id);
    // A line that is too long or is not JSON breaks the framing: the connection is not trusted on.
    this.receive = lineDecoder((raw) => onMessage(this, raw), { onError: () => this.end() });
  }

  get caller(): ClientId {
    return this.id;
  }

  get isOpen(): boolean {
    return this.open;
  }

  get principal(): Principal {
    return this.who;
  }

  /** Does the principal come from a token? A plain client is told apart only by its connection, which a reconnect changes. */
  get isNamed(): boolean {
    return this.named;
  }

  /**
   * Take the label the client gives itself, and the principal its token gave it; only once.
   * Returns false when it was said before. The label is only a name: it decides nothing.
   */
  greet(label: ClientId, principal: Principal | undefined): boolean {
    if (this.greeted) return false;
    this.greeted = true;
    this.id = clientIdOf(`${label}#${this.number}`);
    this.who = principal ?? principalOf("client", this.id);
    this.named = principal !== undefined;
    return true;
  }

  receiveBytes(chunk: Uint8Array | string): void {
    this.receive(chunk);
  }

  /** Write one frame, whole: what the socket does not take waits for the drain. */
  send(message: HostMessage): void {
    if (!this.open) return;
    this.queue.push(new TextEncoder().encode(encode(message)));
    this.flush();
  }

  /**
   * Write a live frame, unless the client is already behind: a frame is not worth waiting for
   * and must not grow the queue of a slow client without bound.
   */
  sendLive(message: HostMessage): void {
    if (this.queue.length >= MAX_LIVE_BACKLOG) return;
    this.send(message);
  }

  flush(): void {
    try {
      for (let head = this.queue[0]; head !== undefined; head = this.queue[0]) {
        const written = this.socket.write(head);
        if (written <= 0) return;
        if (written < head.length) this.queue[0] = head.subarray(written);
        else this.queue.shift();
      }
    } catch {
      this.end();
    }
  }

  /** The socket is gone: nothing more is written, the subscriptions stop. */
  drop(): void {
    this.open = false;
    this.queue.length = 0;
    if (this.mcpTransport !== undefined) {
      this.mcpTurnLeases.clear();
      for (const controller of this.cancellable.values()) controller.abort();
    }
    for (const feed of this.feeds) feed.close();
    for (const feed of this.liveFeeds) feed.close();
  }

  /** The host gives the connection up. */
  end(): void {
    this.drop();
    this.socket.end();
  }
}

/** The longest the host waits for one service to release what it owns. */
const STOP_TIMEOUT_MS = 5_000;

/** The longest the host waits for one dynamic plugin service startup promise to settle. */
const START_TIMEOUT_MS = 5_000;

/** The longest delay a timer takes: a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** What the host does about itself is the owner's: a client of another principal is refused, whatever its grant says. */
function requireOwner(caller: Caller, what: string): void {
  if (caller.kind === "client" && caller.principal?.kind !== "owner") throw new DeniedError(`only the owner ${what}`);
}

/** The answer to a request to stop is sent before the host closes. */
const STOP_DELAY_MS = 100;

/** A stop that hangs must not hang the host: it is given up on after a bound wait. */
function boundedStop(stopping: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`did not stop within ${STOP_TIMEOUT_MS} ms`)), STOP_TIMEOUT_MS);
  });
  return Promise.race([stopping, timeout]).finally(() => clearTimeout(timer));
}

/** A dynamic service startup promise that hangs must fail trial rather than block install or boot. */
function boundedStart(name: PluginName, starting: PromiseLike<ServiceStop>): Promise<ServiceStop> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const wrapped = Promise.resolve(starting).then((stop) => {
    if (timedOut && typeof stop === "function") {
      Promise.resolve(stop()).catch(() => undefined);
    }
    return stop;
  });
  // Prevent unhandled rejections if the timeout fires before the startup promise rejects.
  wrapped.catch(() => undefined);
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`service of "${name}" did not start within ${START_TIMEOUT_MS} ms`));
    }, START_TIMEOUT_MS);
  });
  return Promise.race([wrapped, timeout]).finally(() => clearTimeout(timer));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class Niwa implements Host {
  private readonly mcpTurns = new Map<string, McpTurn>();
  private readonly mcpTurnConnections = new WeakMap<Caller, Connection>();
  private readonly home: string;
  private startedAt = 0;
  private readonly plugins = new Map<PluginName, Installed>();
  private readonly configured = new Set<PluginName>();
  private readonly types = new Map<RecordTypeName, AnyType>();
  /** Reads that wait for a commit: each is called when a record is committed. */
  private readonly commitWaiters = new Set<() => void>();
  /** The types declared as a family (`wf.*`): every name under the prefix is one of them, with the family's schema. */
  private readonly families: AnyType[] = [];
  /** The plugin that declares each type: the only one that writes it over the wire unless it is open. */
  private readonly typeOwners = new Map<RecordTypeName, PluginName>();
  /** The tokens and the grants this host made, folded from the journal; present while the host serves. */
  private doors: Doors | undefined;
  /** The grants and the profiles: what writes the records of access. */
  private readonly access = new AccessControl({
    doors: () => this.requireDoors(),
    commit: (records) => this.append(records),
    read: (id) => this.journal?.get(id),
    effectOf: (name) => this.effectOf(name),
  });
  /** The live policies bound to the principals of active sessions and runs: held to every call they make. */
  private readonly scopes = new ScopeBindings();
  /** The artifacts of this host: data too large for a record, kept whole by its digest under the home. */
  readonly artifacts: ArtifactStore = artifactStore(() => this.realHome());
  /** The secrets of this host's owner, resolved by name where they are used. */
  readonly secrets: SecretStore = secretStore(() => this.realHome());
  /** The calls clients named with an operation id: a retry under one answers the first call. */
  private readonly operations = new CallOperations({
    get: id => this.requireJournal().get(id),
    find: (type, operation) => this.requireJournal().find({ type, field: "operation", equals: operation }),
    commit: (records) => {
      this.append(records);
    },
    artifacts: this.artifacts,
  });
  /** The actions of access: the host registers them for itself. */
  private readonly accessActionList = accessActions(this.access, () => this.requireDoors());
  /** The types each action may write: the ones its own plugin declares. */
  private readonly typesOf = new Map<ActionName, Set<RecordTypeName>>();
  /** The plugin (or `"host"`) that owns each declared action. */
  private readonly actionOwners = new Map<ActionName, PluginName>();
  private readonly actions = new Map<ActionName, AnyAction>();
  /** Cached self-description for statically registered actions and record types. */
  private describedBase: { readonly actions: readonly ActionDescription[]; readonly types: readonly RecordDescription[] } | undefined;
  /** Cached full `describe()` answer, valid while dynamic catalog action references stay unchanged. */
  private describedFull: { readonly catalog: readonly AnyAction[]; readonly description: Description } | undefined;
  /** Cached SHA-256 catalog digest of static registrations (computed without calling `toJsonSchema`). */
  private describedDigestBase: string | undefined;
  /** Cached SHA-256 catalog digest including dynamic catalog actions. */
  private describedDigestFull: { readonly catalog: readonly AnyAction[]; readonly digest: string } | undefined;
  /** Per-action description cache so adding/removing one dynamic action avoids re-rendering the rest. */
  private readonly describedActions = new WeakMap<AnyAction, { readonly owner: PluginName | undefined; readonly description: ActionDescription }>();
  /** Lazy per-action schema caches so targeted `describe({ action, parts: ["input"] })` skips unrequested schemas. */
  private readonly describedActionInputs = new WeakMap<AnyAction, JsonSchema>();
  private readonly describedActionOutputs = new WeakMap<AnyAction, JsonSchema>();
  /** Per-record-type description cache. */
  private readonly describedRecordTypes = new WeakMap<AnyType, RecordDescription>();
  /** Per-action structural fingerprint cache for fast catalog digest calculation. */
  private readonly actionFingerprints = new WeakMap<AnyAction, { readonly owner: PluginName | undefined; readonly text: string }>();
  private readonly handlers = new Map<HandlerId, Served>();
  /** Everything that watches the journal: the host's own subscriptions and the clients'. */
  private readonly feeds = new Set<Feed>();
  private readonly connections = new Set<Connection>();
  /** In-memory cursor and in-flight execution state per reactive subscription. */
  private readonly subscriptions = new Map<HandlerId, SubscriptionRuntime>();
  /** The subscribers read from the journal at the last look: they are read again at the next. */
  private readonly dynamic = new Set<HandlerId>();
  /** The functions that stop the running services, by the plugin that declared them. */
  private readonly stoppers = new Map<PluginName, Array<() => void | Promise<void>>>();
  /** What the services are still releasing: the host waits for it before it is gone. */
  private readonly stopping: Array<Promise<void>> = [];
  private readonly installer = pluginInstallAction({
    check: (name) => this.checkModuleName(pluginName(name)),
    recorded: (id) => {
      const row = this.requireJournal().get(id);
      return row?.type === CORE_TYPES.pluginInstalled ? PluginInstalledData.parse(row.data) : undefined;
    },
    install: async (caller, plugin, data, id) => this.installDynamicPlugin(caller, plugin, data, id),
    cleanupSnapshot: async (snapshotPath) => {
      await removeCopyIfUnkept(snapshotPath, this.requireReleases().keptSnapshotPaths());
    },
  });
  private readonly uninstaller = pluginUninstallAction({
    journal: () => this.requireJournal(),
    current: (name) => {
      const active = this.requireReleases().currentActive(name);
      if (active === undefined) return undefined;
      return { plugin: active.plugin, version: active.version, module: active.module, hash: active.hash };
    },
    remove: async (caller, installation, id) => this.uninstallDynamicPlugin(caller, installation, id),
  });
  private readonly rollbacker = pluginRollbackAction({
    recorded: (id) => {
      const row = this.requireJournal().get(id);
      if (row?.type !== CORE_TYPES.pluginRolledBack) return undefined;
      const parsed = PluginRolledBackData.safeParse(row.data);
      if (!parsed.success) return undefined;
      return {
        plugin: parsed.data.plugin,
        fromReleaseId: parsed.data.failedReleaseId,
        toReleaseId: parsed.data.restoredReleaseId,
        fromVersion: parsed.data.failedVersion,
        toVersion: parsed.data.restoredVersion,
        fromHash: parsed.data.failedHash,
        toHash: parsed.data.restoredHash,
      };
    },
    rollback: async (caller, name, reason, id) => this.rollbackDynamicPlugin(caller, pluginName(name), reason, id),
  });
  private readonly releaseLister = pluginReleasesAction({
    list: (plugin) => this.requireReleases().list(plugin),
    get: (id) => this.requireReleases().get(id),
  });

  private checkModuleName(name: PluginName): void {
    if (this.configured.has(name)) throw new Error(`"${name}" is configured on this host`);
  }

  /** The actions the host registers for itself: observation and the description. */
  private readonly readers = [
    this.recordsReadAction(),
    this.recordsSearchAction(),
    this.traceAction(),
    this.causesAction(),
    this.describeAction(),
    this.statusAction(),
    this.stopAction(),
  ];
  /** The live frames: they go to the listeners of the moment and are never written down. */
  private readonly liveBus = new LiveBus();
  /** This host takes the journal even from a living holder. */
  private readonly takeover: boolean;
  /** Optional SQLite database override (e.g. `":memory:"` for in-memory tests). */
  private readonly database: ":memory:" | undefined;
  /** The clock of this host: everything that reads the time or waits for it asks here. */
  private readonly clock: Clock;
  /** The identity of the socket file this host bound: only that file is this host's to remove. */
  private socketFile: string | undefined;
  private journal: SqliteJournalHandle | undefined;
  /** Release generation store for dynamically installed plugins; open while serving. */
  private releases: PluginReleaseStore | undefined;
  /** Serializes concurrent dynamic plugin lifecycle operations (install / rollback / uninstall). */
  private pluginOp: Promise<void> = Promise.resolve();
  /** Active synchronous `db.transaction` frames buffering records until outermost commit. */
  private readonly txStack: Array<{ readonly committed: StoredRecord[] }> = [];
  /** Queued committed batches awaiting FIFO publication so re-entrant `onCommit` writes never overtake outer commits. */
  private readonly publishQueue: StoredRecord[][] = [];
  private publishing = false;
  private server: Bun.UnixSocketListener<Connection> | undefined;
  private serving: Promise<void> | undefined;
  private pumpQueued = false;
  private connectionCount = 0;
  private closed = false;

  /** What a request to stop does. */
  private readonly onStop: () => void;


  /** The home with its links resolved, once it exists. */
  private realHome(): string {
    return existsSync(this.home) ? realpathSync(this.home) : this.home;
  }

  /** Host-level SQLite + Drizzle database surface. */
  readonly db: HostDb;

  constructor(opts: HostOptions) {
    this.onStop = opts.onStop ?? (() => void this.close());
    this.home = expandHome(opts.home);
    this.database = opts.database;
    this.takeover = opts.takeover === true;
    this.clock = opts.clock ?? realClock();
    const self = this;
    this.db = {
      get client(): DrizzleDb {
        return self.requireJournal().drizzle;
      },
      get drizzle(): DrizzleDb {
        return self.requireJournal().drizzle;
      },
      get sqlite(): Database {
        return self.requireJournal().sqlite;
      },
      get open(): boolean {
        return self.journal !== undefined;
      },
      transaction: <T>(fn: (tx: HostDbTransaction) => T & SyncResult<T>): T => self.runHostTransaction(fn),
      appliedMigrations: (plugin?: string): AppliedMigration[] => self.requireJournal().appliedMigrations(plugin),
    };
    // The actions of the host are registered before any plugin is: a host with none still has them.
    this.rebuild();
  }

  // --- plugins ---------------------------------------------------------------

  use(...plugins: Plugin[]): void {
    for (const [index, plugin] of plugins.entries()) {
      try {
        this.install(plugin);
        this.configured.add(plugin.name);
      } catch (error) {
        throw new PluginInstallFailed(
          plugin.name,
          plugins.slice(0, index).map((done) => done.name),
          plugins.slice(index + 1).map((rest) => rest.name),
          error,
        );
      }
    }
  }

  /**
   * The offers at a point, in the order the plugins were installed. `settingUp` is the plugin whose setup
   * reads them: its own offers count, and its earlier version's do not.
   */
  private offersAt<T>(key: OfferKey<T>, settingUp: Installed | undefined): Offered<T>[] {
    const found: Offered<T>[] = [];
    const add = (name: PluginName, installed: Installed): void => {
      for (const one of installed.offers) if (one.key.name === key.name) found.push({ plugin: name, value: one.value as T });
    };
    for (const [name, installed] of this.plugins) {
      if (settingUp !== undefined && name === settingUp.source.name) continue;
      add(name, installed);
    }
    if (settingUp !== undefined) add(settingUp.source.name, settingUp);
    return found;
  }

  /** The type of this name that an installed plugin declares. */
  private declaredBefore(name: string): AnyType | undefined {
    for (const installed of this.plugins.values()) {
      const found = installed.types.find((type) => type.name === name);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /**
   * Install a plugin, or replace the one of its name.
   *
   * The plugin is staged first: its setup runs against a copy of what it may change in the host
   * besides its own registrations (the profiles it declares). Only a setup that ran to its end is
   * swapped in. Any other outcome puts the shared things back and leaves the installed plugin as
   * it was.
   */
  private install(
    plugin: Plugin,
    options: { restoringVersion?: string; commit?: () => void; checkProviders?: boolean; deferActivation?: boolean } = {},
  ): {
    readonly installed: Installed;
    readonly replaced: Installed | undefined;
    readonly savedProfiles: ReturnType<AccessControl["declaredProfiles"]>;
    readonly refuse: () => void;
  } {
    const savedProfiles = this.access.declaredProfiles();
    // Set when the install is refused: the api of the plugin then changes nothing in the host.
    let refused = false;
    const live = (): void => {
      if (refused) throw new Error(`plugin "${plugin.name}" was not installed: its api changes nothing any more`);
    };
    try {
      const staged = this.stage(plugin, live, options);
      return {
        ...staged,
        savedProfiles,
        refuse: () => {
          refused = true;
        },
      };
    } catch (error) {
      refused = true;
      this.access.restoreProfiles(savedProfiles);
      throw error;
    }
  }

  private stage(
    plugin: Plugin,
    live: () => void,
    options: { restoringVersion?: string; commit?: () => void; checkProviders?: boolean; deferActivation?: boolean },
  ): {
    readonly installed: Installed;
    readonly replaced: Installed | undefined;
  } {
    const installed: Installed = {
      source: plugin,
      version: plugin.version,
      types: [],
      actions: [],
      handlers: [],
      services: [],
      profiles: new Set(),
      profileDefaults: new Map(),
      catalogs: [],
      subscribers: [],
      offers: [],
      readInSetup: new Set(),
      needs: { actions: new Set(), types: new Set() },
      commitListeners: new Set(),
      migrations: [],
    };
    let inSetup = true;
    const self = this;
    const pluginDb: PluginDb = {
      migrate: (migrations: readonly PluginMigration[]) => {
        live();
        if (inSetup) {
          installed.migrations.push(...migrations);
          return;
        }
        if (self.plugins.get(plugin.name) !== installed) {
          throw new Error(`plugin "${plugin.name}" is not installed`);
        }
        installed.migrations.push(...migrations);
        if (self.journal !== undefined) {
          self.journal.migratePlugin(plugin.name, migrations);
        }
      },
      get client(): DrizzleDb {
        return self.requireJournal().drizzle;
      },
      get drizzle(): DrizzleDb {
        return self.requireJournal().drizzle;
      },
      get sqlite(): Database {
        return self.requireJournal().sqlite;
      },
      get open(): boolean {
        return self.journal !== undefined;
      },
      transaction: <T>(fn: (tx: PluginDbTransaction) => T & SyncResult<T>): T => {
        live();
        if (self.plugins.get(plugin.name) !== installed) {
          throw new Error(`plugin "${plugin.name}" is not installed`);
        }
        return self.runPluginTransaction(installed, fn);
      },
      appliedMigrations: (): AppliedMigration[] => self.requireJournal().appliedMigrations(plugin.name),
    };
    const offer = <T>(key: OfferKey<T>, value: T): void => {
        // A plugin that read the point when it was installed would never see this offer: it is refused, not lost. A
        // new version of a plugin installed before the reader keeps its place, and its offers are read as it is.
        for (const [name, other] of this.plugins) {
          if (name === plugin.name) break;
          if (other.readInSetup.has(key.name)) {
            throw new TypeError(`plugin "${plugin.name}" offers "${key.name}", which "${name}" read when it was installed: install "${plugin.name}" before "${name}"`);
          }
        }
        installed.offers.push({ key, value });
    };
    const returned: unknown = plugin.setup({
      db: pluginDb,
      declare: (...types: AnyType[]) => {
        // A trigger is a view of a type, not a type: declaring one would replace the type it narrows.
        for (const type of types as ReadonlyArray<Subscribable<any>>) {
          if (isTrigger(type)) {
            throw new TypeError(`"${type.name}" is a trigger: declare the type it narrows, "${type.type.name}", not the trigger`);
          }
        }
        installed.types.push(...types);
      },
      offer: <T>(key: OfferKey<T>, value: T) => offer(key, value),
      offers: <T>(key: OfferKey<T>): Offered<T>[] => {
        if (inSetup) installed.readInSetup.add(key.name);
        return this.offersAt(key, inSetup ? installed : undefined);
      },
      service: (start: Service) => {
        installed.services.push(start);
      },
      action: (a: AnyAction) => {
        installed.actions.push(a);
      },
      catalog: (read: () => readonly AnyAction[]) => {
        installed.catalogs.push(read);
      },
      subscribers: (read: () => readonly Subscriber[]) => {
        installed.subscribers.push(read);
      },
      live: (channel: string, frame: LiveFrame) => {
        this.liveBus.send(channelName(channel), frameFor(channel, frame));
      },
      on: (
        sourceOrSources: Subscribable<any> | readonly [Subscribable<any>, ...Subscribable<any>[]],
        optsOrHandler: HandlerOptions<any> | Handler<any>,
        maybeHandler?: Handler<any>,
      ) => {
        const multi = Array.isArray(sourceOrSources);
        const rawSources: readonly Subscribable<any>[] = multi
          ? (sourceOrSources as readonly Subscribable<any>[])
          : [sourceOrSources as Subscribable<any>];
        if (rawSources.length === 0) {
          throw new TypeError(`plugin "${plugin.name}": api.on requires at least one record type`);
        }
        const [options, handler]: [HandlerOptions<any>, Handler<any> | undefined] =
          typeof optsOrHandler === "function"
            ? [{}, optsOrHandler]
            : [optsOrHandler, maybeHandler];
        if (handler === undefined) {
          const first = rawSources[0]!;
          throw new TypeError(`a handler of "${(isTrigger(first) ? first.type : first).name}" is missing`);
        }
        const name = multi ? options.id : (options.id ?? (sourceOrSources as Subscribable<any>).name);
        if (name === undefined || name.length === 0) {
          throw new TypeError(`plugin "${plugin.name}": a multi-type handler requires an explicit id`);
        }
        if (name.includes("/")) {
          throw new TypeError(
            `plugin "${plugin.name}" names a handler "${name}": a handler id is the name of the plugin, a "/" and the handler's own name, so the name has none`,
          );
        }
        if (installed.handlers.some((entry) => entry.name === name)) {
          throw new Error(
            `plugin "${plugin.name}" declares two handlers with the id "${name}": a handler id must name one handler`,
          );
        }
        const sources: HandlerSource[] = rawSources.map((src) => {
          const type = isTrigger(src) ? src.type : src;
          const filter = isTrigger(src)
            ? combinedFilter(`plugin "${plugin.name}", handler "${name}"`, src, multi ? undefined : options.filter)
            : (multi ? undefined : options.filter);
          if (isTrigger(src) && src.offer !== undefined) offer(src.offer.key, src.offer.value);
          return {
            type,
            filter: filter as Readonly<Record<string, unknown>> | undefined,
            ...(isTrigger(src) ? { trigger: { provider: src.provider } } : {}),
          };
        });
        const subscribing = subscribingOf(`plugin "${plugin.name}", handler "${name}"`, {
          ...options,
          filter: multi ? undefined : sources[0]!.filter,
        });
        installed.handlers.push({
          name,
          sources,
          multi,
          handler,
          requires: options.requires ?? [],
          subscribing,
        });
      },
      // The reader is a function: the journal opens when the host starts serving, which is
      // after the plugin is installed. A plugin asks for it when it needs it, and gets
      // undefined before the journal is open.
      journal: () => this.journal,
      summarize: (read) => {
        installed.summary = read;
      },
      needs: (needs: PluginNeeds) => {
        for (const action of needs.actions ?? []) installed.needs.actions.add(typeof action === "string" ? action : action.name);
        for (const type of needs.types ?? []) installed.needs.types.add(typeof type === "string" ? type : type.name);
      },
      recordType: (name) => installed.types.find((type) => type.name === name) ?? this.declaredBefore(name),
      untilCommit: (ms, signal) => this.untilCommit(ms, signal),
      socket: () => socketPath(realpathSync(this.home)),
      home: () => realpathSync(this.home),
      artifacts: this.artifacts,
      secrets: this.secrets,
      emit: async <T>(type: RecordType<T>, data: T, opts?: EmitOptions): Promise<StoredRecord> => {
        const declared = this.declaredType(type.name);
        if (this.plugins.get(plugin.name) !== installed || declared === undefined || !installed.types.some((own) => own.name === declared.name)) {
          throw new UnknownType(type.name);
        }
        return this.write({ kind: "host" }, type.name, data, opts);
      },
      emitAll: async entries => {
        if (this.plugins.get(plugin.name) !== installed) throw new Error(`plugin "${plugin.name}" is not installed`);
        return this.writeOwned(installed.types, entries);
      },
      // A plugin starts sessions and runs; the owner and the plugins are the host's to make.
      issueToken: (kind, id, opts) => {
        if (kind !== "session" && kind !== "run") throw new TypeError(`a plugin makes no token for "${String(kind)}"`);
        const principal = principalOf(kind, id);
        if (opts.grant === undefined) {
          const subject = this.callerOfPrincipal(principal);
          const standing = this.access.standing(subject);
          if (standing.kind === "closed") throw new DeniedError(`the subject's grant was closed: ${standing.reason}`);
          if (standing.kind === "off") throw new DeniedError("all access is switched off");
          if (standing.kind !== "limited" || this.access.grantIdOf(subject) === undefined) {
            throw new DeniedError(`cannot reuse grant for ${kind}:${id}: no active grant exists`);
          }
        }
        return this.issue(principal, opts);
      },
      narrow: (caller, requested) => this.access.narrowFor(caller, requested),
      rights: (caller) => this.access.rightsOf(caller),
      effectOf: (name) => this.effectOf(name),
      profile: (name, rules) => {
        live();
        installed.profiles.add(name);
        installed.profileDefaults.set(name, rules);
        this.access.declareProfile(name, rules);
      },
      asker: (ask) => {
        installed.asker = ask;
      },
      setProfile: (name, rules, by) => {
        if (!installed.profiles.has(name)) {
          throw new TypeError(`plugin "${plugin.name}" did not declare the profile "${name}": it sets only its own`);
        }
        return this.access.setProfile(by, name, rules);
      },
      authorize: (caller, verb, name, how) => this.authorize(caller, verb, name, how),
      scope: (principal, policy) => {
        live();
        return this.scope(principal, policy);
      },
      bindScope: (principal, policy) => {
        live();
        return this.bindScope(principal, policy);
      },
      requireScope: (principal) => {
        live();
        return this.requireScope(principal);
      },
      call: async <I, O, In = I>(
        target: ActionTarget<I, O, In>,
        input: NoInfer<In>,
        opts?: {
          readonly as?: Principal;
          readonly operationId?: OperationId;
          readonly reason?: string;
          readonly signal?: AbortSignal;
        },
      ): Promise<O> => {
        live();
        const caller = opts?.as === undefined ? ({ kind: "host" } as const) : this.callerOfPrincipal(opts.as);
        const atDoor = opts?.as !== undefined;
        const made =
          opts?.operationId === undefined
            ? undefined
            : { actor: caller, operation: opts.operationId, began: () => {} };
        return this.runAction(caller, target, input, atDoor, opts?.reason, made, opts?.signal);
      },
      actionMeta: (name: string): { readonly effect: Effect; readonly recovery: Recovery } | undefined => {
        live();
        const found = this.resolveActionByName(name);
        return found === undefined ? undefined : { effect: found.effect, recovery: found.recovery };
      },
      onCommit: (fn: (records: readonly StoredRecord[]) => void): (() => void) => {
        live();
        installed.commitListeners.add(fn);
        return () => {
          installed.commitListeners.delete(fn);
        };
      },
    });

    inSetup = false;
    if (isThenable(returned)) {
      // What the promise does later is nobody's to see: it must not fail the process on its own.
      Promise.resolve(returned).catch(() => undefined);
      throw new TypeError(
        `plugin "${plugin.name}" has an asynchronous setup: a setup runs to its end before the plugin is installed, so it must not return a promise`,
      );
    }
    installed.version = plugin.version;
    if (options.restoringVersion !== undefined && installed.version !== options.restoringVersion) {
      throw new Error(`the restored version of "${plugin.name}" differs from its recorded version`);
    }
    // A plugin that read a point when it was installed keeps what it read: a replacement of the plugin that
    // offered there that offers something else is refused, because the reader would go on with the old.
    const replaced = this.plugins.get(plugin.name);
    if (replaced !== undefined) {
      for (const [name, other] of this.plugins) {
        if (name === plugin.name) continue;
        for (const point of other.readInSetup) {
          if (offeredAt(replaced, point) !== offeredAt(installed, point)) {
            throw new TypeError(
              `plugin "${plugin.name}" changes what it offers at "${point}", which "${name}" read when it was installed: unload "${name}" first and install it again after this one`,
            );
          }
        }
      }
    }
    // The owner of a record type is one plugin: two would each be refused the other's writes, and a
    // name under another plugin's family would have two schemas.
    for (const [name, other] of this.plugins) {
      if (name === plugin.name) continue;
      for (const type of installed.types) {
        const taken = other.types.find((theirs) => overlaps(theirs.name, type.name));
        if (type.guard && other.types.some(theirs => theirs.guard?.group === type.guard!.group)) {
          throw new TypeError(`guard group "${type.guard.group}" is owned by plugin "${name}"`);
        }
        if (taken !== undefined) {
          throw new TypeError(
            `plugin "${plugin.name}" declares "${type.name}", which "${name}" owns as "${taken.name}": a record type has one owner`,
          );
        }
      }
    }
    for (const type of installed.types) {
      if (type.guard && [...CORE_TYPE_NAMES].some(core => overlaps(type.name, core))) {
        throw new TypeError(`plugin "${plugin.name}" cannot guard core records with "${type.name}"`);
      }
    }
    // A plugin that replaces another takes its services over: the old ones stop, the new ones
    // start when the host is already serving.
    this.plugins.set(plugin.name, installed);
    let guardIndexChanged = false;
    try {
      if (options.commit !== undefined || options.checkProviders === true) this.requireProviders();
      this.prepareGuards(plugin.name, installed.types);
      guardIndexChanged = true;
      if (this.journal !== undefined && installed.migrations.length > 0) {
        this.journal.migratePlugin(plugin.name, installed.migrations);
      }
      options.commit?.();
    } catch (error) {
      if (replaced === undefined) this.plugins.delete(plugin.name);
      else this.plugins.set(plugin.name, replaced);
      if (guardIndexChanged) this.prepareGuards(plugin.name, replaced?.types ?? []);
      throw error;
    }
    if (options.restoringVersion !== undefined || options.deferActivation === true) {
      return { installed, replaced };
    }
    this.stopServicesOf(plugin.name);
    this.rebuild();
    if (this.journal !== undefined) this.startServicesOf(plugin.name);
    return { installed, replaced };
  }

  /** A replacement whose fold cannot replay history leaves the previous plugin serving. */
  private prepareGuards(owner: PluginName, next: readonly AnyType[]): void {
    if (!this.journal) return;
    const others = [...this.plugins].flatMap(([name, plugin]) => name === owner ? [] : plugin.types);
    this.journal.setGuards([...others, ...next]);
  }

  /** Rebuild declared profile defaults from the currently installed plugins. */
  private rebuildProfiles(): void {
    const entries: Array<readonly [string, () => readonly RuleSpec[]]> = [];
    for (const installed of this.plugins.values()) {
      for (const pair of installed.profileDefaults) entries.push(pair);
    }
    this.access.rebuildProfiles(entries);
  }

  installed(name: PluginName): Plugin | undefined {
    return this.plugins.get(name)?.source;
  }

  unload(name: PluginName): void {
    this.prepareGuards(name, []);
    this.stopServicesOf(name);
    this.plugins.delete(name);
    this.rebuildProfiles();
    this.rebuild();
  }

  /**
   * Start the services of one configured plugin.
   *
   * Failures are logged rather than aborting configured startup; dynamic plugins use
   * `startServicesStrict` so failures trigger trial rollback.
   */
  private startServicesOf(name: PluginName): void {
    for (const start of this.plugins.get(name)?.services ?? []) {
      const run = { stopped: false };
      try {
        const started = start(this.serviceContext(name, run));
        if (isThenable(started)) {
          Promise.resolve(started)
            .then((stop) => {
              if (run.stopped) {
                if (typeof stop === "function") Promise.resolve(stop()).catch(() => undefined);
                return;
              }
              if (typeof stop !== "function") {
                run.stopped = true;
                this.fail(`starting the service of "${name}"`, new TypeError(`service of "${name}" must return a stop function`));
                return;
              }
              this.stoppers.set(name, [
                ...(this.stoppers.get(name) ?? []),
                () => {
                  run.stopped = true;
                  return stop();
                },
              ]);
            })
            .catch((error: unknown) => {
              run.stopped = true;
              this.fail(`starting the service of "${name}"`, error);
            });
        } else {
          const stop = started;
          this.stoppers.set(name, [
            ...(this.stoppers.get(name) ?? []),
            () => {
              run.stopped = true;
              return stop();
            },
          ]);
        }
      } catch (error) {
        run.stopped = true;
        this.fail(`starting the service of "${name}"`, error);
      }
    }
  }

  /**
   * Start every service of one dynamic plugin and verify startup succeeds.
   *
   * Any synchronous throw, rejected startup promise, startup timeout, or invalid stop return
   * stops all already-started services of this plugin and rethrows so the caller can roll back.
   */
  private async startServicesStrict(name: PluginName): Promise<void> {
    const services = this.plugins.get(name)?.services ?? [];
    for (const start of services) {
      const run = { stopped: false };
      try {
        const started = start(this.serviceContext(name, run));
        const stop = isThenable(started)
          ? await boundedStart(name, started as PromiseLike<ServiceStop>)
          : started;
        if (typeof stop !== "function") {
          throw new TypeError(`service of "${name}" must return a stop function`);
        }
        this.stoppers.set(name, [
          ...(this.stoppers.get(name) ?? []),
          () => {
            run.stopped = true;
            return stop();
          },
        ]);
      } catch (error) {
        run.stopped = true;
        await this.stopServicesOfAndWait(name);
        throw error;
      }
    }
  }

  /** Stop the services of one plugin: they do not outlive the plugin that declared them. */
  private stopServicesOf(name: PluginName): Array<Promise<void>> {
    const stoppers = this.stoppers.get(name);
    if (stoppers === undefined) return [];
    this.stoppers.delete(name);
    const pending: Array<Promise<void>> = [];
    for (const stop of stoppers) {
      try {
        const stopping = stop();
        if (stopping instanceof Promise) {
          // A service that owns something releases it asynchronously: the host waits for it, so
          // what the service owns is gone before the host is gone.
          const tracked = boundedStop(stopping).catch((error: unknown) => {
            this.fail(`stopping the service of "${name}"`, error);
          });
          this.stopping.push(tracked);
          pending.push(tracked);
        }
      } catch (error) {
        this.fail(`stopping the service of "${name}"`, error);
      }
    }
    return pending;
  }

  /** Stop all services of one plugin and wait for any asynchronous stop hooks to finish. */
  private async stopServicesOfAndWait(name: PluginName): Promise<void> {
    const pending = this.stopServicesOf(name);
    if (pending.length > 0) await Promise.all(pending);
  }

  private requireReleases(): PluginReleaseStore {
    if (this.releases === undefined) throw new Error("the host is not serving");
    return this.releases;
  }

  /** Serialize dynamic plugin mutations (install, rollback, uninstall) so trials never interleave. */
  private async withPluginLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.pluginOp;
    let releaseLock!: () => void;
    this.pluginOp = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      releaseLock();
    }
  }

  /** Run SQLite mutations and journal appends in one transaction, deferring `publish` until commit. */
  private inHostAtomic<T>(fn: () => T): T {
    const journal = this.requireJournal();
    const frame = { committed: [] as StoredRecord[] };
    this.txStack.push(frame);
    let result: T;
    try {
      result = journal.runInTransaction(fn);
    } catch (error) {
      this.txStack.pop();
      throw error;
    }
    this.txStack.pop();
    if (this.txStack.length > 0) {
      this.txStack.at(-1)!.committed.push(...frame.committed);
    } else if (frame.committed.length > 0) {
      for (const row of frame.committed) if (ACCESS_TYPES.has(row.type)) this.doors?.fold(row);
      this.publish(frame.committed);
    }
    return result;
  }

  private emitPluginTrialFailed(
    actor: Caller,
    data: {
      readonly plugin: string;
      readonly releaseId: string;
      readonly version: string;
      readonly hash: string;
      readonly phase: "install" | "boot";
      readonly stage: "load" | "stage" | "providers" | "trial" | "service";
      readonly error: string;
      readonly disabled: boolean;
      readonly fallbackError?: string;
      readonly missingKey?: string;
      readonly disabledPlugin?: string;
    },
  ): void {
    const id = newRecordId("ptf");
    this.append([{
      id,
      stream: streamId("plugin"),
      type: CORE_TYPES.pluginTrialFailed,
      schema: 1,
      data,
      actor,
      cause: null,
      root: id,
    }]);
  }

  private emitPluginRolledBack(
    actor: Caller,
    data: {
      readonly plugin: string;
      readonly failedReleaseId: string;
      readonly restoredReleaseId: string;
      readonly failedVersion: string;
      readonly restoredVersion: string;
      readonly failedHash: string;
      readonly restoredHash: string;
      readonly phase: "install" | "boot" | "manual";
      readonly reason: string;
    },
    id: RecordId = newRecordId("prb"),
  ): void {
    this.append([{
      id,
      stream: streamId("plugin"),
      type: CORE_TYPES.pluginRolledBack,
      schema: 1,
      data,
      actor,
      cause: null,
      root: id,
    }]);
  }

  private async prunePluginSnapshots(plugin?: string, extraDirs?: Iterable<string>): Promise<void> {
    const releases = this.releases;
    if (releases === undefined) return;
    const dirs = releases.watchedDirectories(plugin);
    if (extraDirs !== undefined) {
      for (const dir of extraDirs) dirs.add(dir);
    }
    await pruneStaleCopies(dirs, releases.keptSnapshotPaths());
  }

  /**
   * Live dynamic plugin install/upgrade through `candidate -> trial -> active`, with automatic
   * rollback to the previous active release if trial startup fails.
   */
  private async installDynamicPlugin(
    caller: Caller,
    plugin: Plugin,
    data: Omit<PluginInstallation, "version"> & { readonly snapshotPath: string },
    id: RecordId,
  ): Promise<{ plugin: string; version: string; hash: string }> {
    return this.withPluginLock(async () => {
      const journal = this.requireJournal();
      const existing = journal.get(id);
      if (existing?.type === CORE_TYPES.pluginInstalled) {
        const parsed = PluginInstalledData.parse(existing.data);
        return { plugin: parsed.plugin, version: parsed.version, hash: parsed.hash };
      }
      const releases = this.requireReleases();
      const name = pluginName(data.plugin);
      this.checkModuleName(name);

      const prevRelease = releases.currentActive(name);
      const previousId =
        prevRelease === undefined
          ? null
          : prevRelease.hash === data.hash
            ? prevRelease.previousId
            : prevRelease.id;

      const candidate = releases.create({
        plugin: name,
        version: plugin.version,
        module: data.module,
        snapshotPath: data.snapshotPath,
        hash: data.hash,
        status: "candidate",
        previousId,
        now: this.clock.now(),
      });

      // Stage candidate: setup, version seal, offer/type/guard checks, provider checks, migrations.
      let staged: ReturnType<Niwa["install"]>;
      try {
        staged = this.install(plugin, { checkProviders: true, deferActivation: true });
      } catch (error) {
        const errMsg = errorMessage(error);
        const now = this.clock.now();
        this.inHostAtomic(() => {
          releases.markFailed(candidate.id, errMsg, now, plugin.version);
          this.emitPluginTrialFailed(caller, {
            plugin: name,
            releaseId: candidate.id,
            version: plugin.version,
            hash: data.hash,
            phase: "install",
            stage: "stage",
            error: errMsg,
            disabled: prevRelease === undefined,
          });
        });
        await this.prunePluginSnapshots(name, [dirname(data.snapshotPath)]);
        throw error;
      }

      const candidateVersion = staged.installed.version;
      releases.markTrial(candidate.id, candidateVersion, this.clock.now());

      // Swap live registrations and trial candidate services.
      await this.stopServicesOfAndWait(name);
      this.rebuild();

      try {
        await this.startServicesStrict(name);
      } catch (trialError) {
        const errMsg = errorMessage(trialError);
        await this.stopServicesOfAndWait(name);
        staged.refuse();

        let restoredPrevOk = false;
        let fallbackError: string | undefined;
        if (staged.replaced !== undefined) {
          this.plugins.set(name, staged.replaced);
          this.access.restoreProfiles(staged.savedProfiles);
          this.prepareGuards(name, staged.replaced.types);
          this.rebuild();
          try {
            await this.startServicesStrict(name);
            restoredPrevOk = true;
          } catch (restoreError) {
            fallbackError = errorMessage(restoreError);
            await this.stopServicesOfAndWait(name);
            this.plugins.delete(name);
            this.prepareGuards(name, []);
            this.rebuildProfiles();
            this.rebuild();
          }
        } else {
          this.plugins.delete(name);
          this.access.restoreProfiles(staged.savedProfiles);
          this.prepareGuards(name, []);
          this.rebuild();
        }

        const now = this.clock.now();
        this.inHostAtomic(() => {
          if (prevRelease !== undefined && restoredPrevOk) {
            releases.markRolledBack(candidate.id, errMsg, now, candidateVersion);
            this.emitPluginTrialFailed(caller, {
              plugin: name,
              releaseId: candidate.id,
              version: candidateVersion,
              hash: data.hash,
              phase: "install",
              stage: "trial",
              error: errMsg,
              disabled: false,
            });
            this.emitPluginRolledBack(caller, {
              plugin: name,
              failedReleaseId: candidate.id,
              restoredReleaseId: prevRelease.id,
              failedVersion: candidateVersion,
              restoredVersion: prevRelease.version,
              failedHash: data.hash,
              restoredHash: prevRelease.hash,
              phase: "install",
              reason: errMsg,
            });
          } else {
            releases.markFailed(candidate.id, errMsg, now, candidateVersion);
            if (prevRelease !== undefined && fallbackError !== undefined) {
              releases.markFailed(prevRelease.id, fallbackError, now);
            }
            this.emitPluginTrialFailed(caller, {
              plugin: name,
              releaseId: candidate.id,
              version: candidateVersion,
              hash: data.hash,
              phase: "install",
              stage: "trial",
              error: errMsg,
              disabled: true,
              ...(fallbackError === undefined ? {} : { fallbackError }),
            });
          }
        });
        await this.prunePluginSnapshots(name, [dirname(data.snapshotPath)]);

        if (prevRelease !== undefined && restoredPrevOk) {
          throw new Error(
            `plugin "${name}" failed trial startup (${errMsg}); rolled back to "${prevRelease.version}"`,
            { cause: trialError },
          );
        }
        throw new Error(
          `plugin "${name}" failed trial startup (${errMsg}); install aborted`,
          { cause: trialError },
        );
      }

      // Trial succeeded: atomically promote release to active and record `niwa.plugin.installed`.
      const installedRecordData = {
        plugin: name,
        version: candidateVersion,
        module: data.module,
        hash: data.hash,
      };
      this.inHostAtomic(() => {
        releases.promoteActive(candidate.id, name, candidateVersion, this.clock.now());
        this.append([{
          id,
          stream: streamId("plugin"),
          type: CORE_TYPES.pluginInstalled,
          schema: 1,
          data: installedRecordData,
          actor: caller,
          cause: null,
          root: id,
        }]);
      });

      // Prune snapshots older than active + previous-good.
      await this.prunePluginSnapshots(name, [dirname(data.snapshotPath)]);
      return { plugin: name, version: candidateVersion, hash: data.hash };
    });
  }

  /** Uninstall a dynamically installed plugin, unloading it and pruning all of its snapshots. */
  private async uninstallDynamicPlugin(
    caller: Caller,
    installation: PluginInstallation,
    id: RecordId,
  ): Promise<void> {
    return this.withPluginLock(async () => {
      const releases = this.requireReleases();
      const name = pluginName(installation.plugin);
      if (this.configured.has(name)) throw new Error(`"${name}" is configured on this host`);
      const installed = this.plugins.get(name);
      if (installed !== undefined) {
        for (const [other, entry] of this.plugins) {
          if (other === name) continue;
          for (const point of entry.readInSetup) {
            if (installed.offers.some(({ key }) => key.name === point)) {
              throw new Error(`"${other}" read offers from "${name}" at "${point}" during setup`);
            }
          }
        }
      }
      this.requireProviders(name);
      const active = releases.currentActive(name);
      const data = { plugin: installation.plugin, hash: installation.hash };
      this.inHostAtomic(() => {
        if (active !== undefined) releases.markUninstalled(active.id, this.clock.now());
        this.append([{
          id,
          stream: streamId("plugin"),
          type: CORE_TYPES.pluginUninstalled,
          schema: 1,
          data,
          actor: caller,
          cause: null,
          root: id,
        }]);
      });
      this.prepareGuards(name, []);
      await this.stopServicesOfAndWait(name);
      this.plugins.delete(name);
      this.rebuildProfiles();
      this.rebuild();
      await this.prunePluginSnapshots(name, [dirname(installation.module)]);
    });
  }

  /** Manually roll back a dynamic plugin to its previous working release snapshot. */
  private async rollbackDynamicPlugin(
    caller: Caller,
    name: PluginName,
    reason: string | undefined,
    id: RecordId,
  ): Promise<PluginRollbackResult> {
    return this.withPluginLock(async () => {
      const releases = this.requireReleases();
      this.checkModuleName(name);
      const current = releases.currentActive(name);
      if (current === undefined) throw new Error(`"${name}" is not installed from a module`);
      const target = current.previousId === null ? undefined : releases.get(current.previousId);
      if (target === undefined) throw new Error(`"${name}" has no previous release to roll back to`);

      const restoredPlugin = await restorePluginRelease(target);
      const staged = this.install(restoredPlugin, {
        restoringVersion: target.version,
        checkProviders: true,
        deferActivation: true,
      });

      await this.stopServicesOfAndWait(name);
      this.rebuild();

      try {
        await this.startServicesStrict(name);
      } catch (error) {
        const errMsg = errorMessage(error);
        await this.stopServicesOfAndWait(name);
        staged.refuse();
        if (staged.replaced !== undefined) {
          this.plugins.set(name, staged.replaced);
          this.access.restoreProfiles(staged.savedProfiles);
          this.prepareGuards(name, staged.replaced.types);
          this.rebuild();
          await this.startServicesStrict(name).catch((restartError: unknown) => {
            this.fail(`restarting "${name}" after failed rollback`, restartError);
          });
        }
        throw new Error(
          `rollback of "${name}" to "${target.version}" failed (${errMsg}); kept "${current.version}" active`,
          { cause: error },
        );
      }

      const rollbackReason = reason ?? "manual rollback";
      this.inHostAtomic(() => {
        const now = this.clock.now();
        releases.markRolledBack(current.id, rollbackReason, now);
        releases.markActive(target.id, name, now);
        this.emitPluginRolledBack(
          caller,
          {
            plugin: name,
            failedReleaseId: current.id,
            restoredReleaseId: target.id,
            failedVersion: current.version,
            restoredVersion: target.version,
            failedHash: current.hash,
            restoredHash: target.hash,
            phase: "manual",
            reason: rollbackReason,
          },
          id,
        );
        const restoredId = recordId(`${id}/installed`);
        this.append([{
          id: restoredId,
          stream: streamId("plugin"),
          type: CORE_TYPES.pluginInstalled,
          schema: 1,
          data: {
            plugin: name,
            version: target.version,
            module: target.module,
            hash: target.hash,
          },
          actor: caller,
          cause: id,
          root: id,
        }]);
      });

      await this.prunePluginSnapshots(name, [dirname(current.snapshotPath), dirname(target.snapshotPath)]);
      return {
        plugin: name,
        fromReleaseId: current.id,
        toReleaseId: target.id,
        fromVersion: current.version,
        toVersion: target.version,
        fromHash: current.hash,
        toHash: target.hash,
      };
    });
  }

  /** Load and stage one release during host boot (without starting its services yet). */
  private async restoreOneRelease(release: PluginRelease, onLoaded?: () => void): Promise<void> {
    const name = pluginName(release.plugin);
    this.checkModuleName(name);
    const restored = await restorePluginRelease(release);
    onLoaded?.();
    this.install(restored, { restoringVersion: release.version });
  }

  /** Promote a `trial` release that survived a crash and booted cleanly to `active`. */
  private promoteInterruptedTrial(release: PluginRelease): void {
    const releases = this.requireReleases();
    const id = newRecordId("pi");
    this.inHostAtomic(() => {
      releases.promoteActive(release.id, release.plugin, release.version, this.clock.now());
      this.append([{
        id,
        stream: streamId("plugin"),
        type: CORE_TYPES.pluginInstalled,
        schema: 1,
        data: {
          plugin: release.plugin,
          version: release.version,
          module: release.module,
          hash: release.hash,
        },
        actor: { kind: "host" },
        cause: null,
        root: id,
      }]);
    });
  }

  /**
   * Unbrickable boot recovery for one failed dynamic plugin release.
   *
   * Attempts automatic rollback to `previous_id` from its preserved snapshot; if no previous
   * working release exists or the previous release also fails, disables the plugin cleanly with
   * status `failed` so the host and core communication channel always finish booting.
   */
  private async rollbackOrDisableOnBoot(
    failedRelease: PluginRelease,
    stage: "load" | "stage" | "providers" | "service",
    error: unknown,
    servicesStarted: boolean,
    restoredDynamic: Map<PluginName, PluginRelease>,
    disabledThisBoot: Map<PluginName, DisabledBootPlugin>,
  ): Promise<boolean> {
    const releases = this.requireReleases();
    const name = pluginName(failedRelease.plugin);
    const errMsg = errorMessage(error);
    restoredDynamic.delete(name);

    // If a plugin is now statically configured on this host, never unload the configured plugin.
    if (this.configured.has(name)) {
      this.inHostAtomic(() => {
        releases.markFailed(failedRelease.id, errMsg, this.clock.now());
        this.emitPluginTrialFailed({ kind: "host" }, {
          plugin: name,
          releaseId: failedRelease.id,
          version: failedRelease.version,
          hash: failedRelease.hash,
          phase: "boot",
          stage,
          error: errMsg,
          disabled: true,
        });
      });
      console.error(`niwa: dynamic plugin "${name}" skipped on boot (${errMsg}); configured plugin kept`);
      return false;
    }

    const stagedBeforeUnload = this.plugins.get(name);
    const disabledSnapshot: DisabledBootPlugin =
      stagedBeforeUnload === undefined
        ? { release: failedRelease, knownExports: false, types: new Set(), actions: new Set() }
        : {
            release: failedRelease,
            knownExports: true,
            types: new Set(stagedBeforeUnload.types.map((t) => String(t.name))),
            actions: new Set(stagedBeforeUnload.actions.map((a) => String(a.name))),
          };

    if (servicesStarted) await this.stopServicesOfAndWait(name);
    if (this.plugins.has(name)) {
      this.plugins.delete(name);
      this.prepareGuards(name, []);
      this.rebuildProfiles();
      if (servicesStarted) this.rebuild();
    }

    const previous = failedRelease.previousId === null ? undefined : releases.get(failedRelease.previousId);
    if (previous !== undefined) {
      try {
        await this.restoreOneRelease(previous);
        if (servicesStarted) {
          this.rebuild();
          await this.startServicesStrict(name);
        }
        this.inHostAtomic(() => {
          const now = this.clock.now();
          releases.markRolledBack(failedRelease.id, errMsg, now);
          releases.markActive(previous.id, name, now);
          this.emitPluginTrialFailed({ kind: "host" }, {
            plugin: name,
            releaseId: failedRelease.id,
            version: failedRelease.version,
            hash: failedRelease.hash,
            phase: "boot",
            stage,
            error: errMsg,
            disabled: false,
          });
          const rollbackId = newRecordId("prb");
          this.emitPluginRolledBack(
            { kind: "host" },
            {
              plugin: name,
              failedReleaseId: failedRelease.id,
              restoredReleaseId: previous.id,
              failedVersion: failedRelease.version,
              restoredVersion: previous.version,
              failedHash: failedRelease.hash,
              restoredHash: previous.hash,
              phase: "boot",
              reason: errMsg,
            },
            rollbackId,
          );
          const restoredId = newRecordId("pi");
          this.append([{
            id: restoredId,
            stream: streamId("plugin"),
            type: CORE_TYPES.pluginInstalled,
            schema: 1,
            data: {
              plugin: name,
              version: previous.version,
              module: previous.module,
              hash: previous.hash,
            },
            actor: { kind: "host" },
            cause: rollbackId,
            root: rollbackId,
          }]);
        });
        restoredDynamic.set(name, previous);
        console.error(
          `niwa: dynamic plugin "${name}" (${failedRelease.version}) failed on boot (${errMsg}); rolled back to "${previous.version}"`,
        );
        return true;
      } catch (fallbackError) {
        const fallbackErrMsg = errorMessage(fallbackError);
        if (servicesStarted) await this.stopServicesOfAndWait(name);
        if (this.plugins.has(name)) {
          this.plugins.delete(name);
          this.prepareGuards(name, []);
          this.rebuildProfiles();
          if (servicesStarted) this.rebuild();
        }
        disabledThisBoot.set(name, disabledSnapshot);
        this.inHostAtomic(() => {
          const now = this.clock.now();
          releases.markFailed(failedRelease.id, errMsg, now);
          releases.markFailed(previous.id, fallbackErrMsg, now);
          this.emitPluginTrialFailed({ kind: "host" }, {
            plugin: name,
            releaseId: failedRelease.id,
            version: failedRelease.version,
            hash: failedRelease.hash,
            phase: "boot",
            stage,
            error: errMsg,
            disabled: true,
            fallbackError: fallbackErrMsg,
          });
        });
        console.error(
          `niwa: dynamic plugin "${name}" (${failedRelease.version}) failed on boot (${errMsg}) and rollback to "${previous.version}" also failed (${fallbackErrMsg}); disabled`,
        );
        return false;
      }
    }

    disabledThisBoot.set(name, disabledSnapshot);
    this.inHostAtomic(() => {
      releases.markFailed(failedRelease.id, errMsg, this.clock.now());
      this.emitPluginTrialFailed({ kind: "host" }, {
        plugin: name,
        releaseId: failedRelease.id,
        version: failedRelease.version,
        hash: failedRelease.hash,
        phase: "boot",
        stage,
        error: errMsg,
        disabled: true,
      });
    });
    console.error(
      `niwa: dynamic plugin "${name}" (${failedRelease.version}) failed on boot (${errMsg}) with no prior release; disabled`,
    );
    return false;
  }

  /** Match a configured plugin's missing provider/need/reader against dynamic plugins disabled this boot. */
  private matchDisabledBootProvider(
    error: MissingProvider | MissingNeed | MissingReader,
    disabledThisBoot: ReadonlyMap<PluginName, DisabledBootPlugin>,
  ): { readonly source: DisabledBootPlugin; readonly missingKey: string } | undefined {
    if (disabledThisBoot.size === 0 || !this.configured.has(pluginName(error.plugin))) return undefined;
    if (error instanceof MissingReader) {
      let readerName: PluginName;
      try {
        readerName = pluginName(error.reader);
      } catch {
        return undefined;
      }
      const source = disabledThisBoot.get(readerName);
      return source === undefined ? undefined : { source, missingKey: error.point };
    }
    if (error instanceof MissingNeed) {
      let unknownFallback: DisabledBootPlugin | undefined;
      for (const entry of disabledThisBoot.values()) {
        if (entry.knownExports) {
          const has = error.kind === "action" ? entry.actions.has(error.needed) : entry.types.has(error.needed);
          if (has) return { source: entry, missingKey: error.needed };
        } else {
          unknownFallback ??= entry;
        }
      }
      return unknownFallback === undefined ? undefined : { source: unknownFallback, missingKey: error.needed };
    }
    let unknownFallback: DisabledBootPlugin | undefined;
    for (const entry of disabledThisBoot.values()) {
      if (entry.knownExports) {
        if (entry.types.has(String(error.type))) return { source: entry, missingKey: String(error.type) };
      } else {
        unknownFallback ??= entry;
      }
    }
    return unknownFallback === undefined ? undefined : { source: unknownFallback, missingKey: String(error.type) };
  }

  /**
   * Re-validate provider constraints across restored dynamic plugins during boot.
   *
   * Any dynamic plugin missing a provider, need, or offer reader is rolled back to its previous
   * release (or disabled). If a configured plugin loses a provider only because a dynamic plugin
   * was disabled on this boot, record a diagnostic and continue booting instead of bricking the
   * host; genuine static-composition errors still throw.
   */
  private async validateBootProviders(
    restoredDynamic: Map<PluginName, PluginRelease>,
    startedServices: Set<PluginName>,
    disabledThisBoot: Map<PluginName, DisabledBootPlugin>,
    reportedConfiguredMissing: Set<string>,
  ): Promise<void> {
    const tolerateConfigured = (error: MissingProvider | MissingNeed | MissingReader): boolean => {
      const matched = this.matchDisabledBootProvider(error, disabledThisBoot);
      if (matched === undefined) return false;
      const dedupeKey = `${error.plugin}:${matched.missingKey}`;
      if (!reportedConfiguredMissing.has(dedupeKey)) {
        reportedConfiguredMissing.add(dedupeKey);
        const configuredEntry = this.plugins.get(pluginName(error.plugin));
        this.emitPluginTrialFailed({ kind: "host" }, {
          plugin: error.plugin,
          releaseId: matched.source.release.id,
          version: configuredEntry === undefined ? "configured" : String(configuredEntry.version),
          hash: matched.source.release.hash,
          phase: "boot",
          stage: "providers",
          error: error.message,
          disabled: false,
          missingKey: matched.missingKey,
          disabledPlugin: matched.source.release.plugin,
        });
        console.error(
          `niwa: configured plugin "${error.plugin}" is missing "${matched.missingKey}" because dynamic plugin "${matched.source.release.plugin}" was disabled on boot; continuing host boot`,
        );
      }
      return true;
    };

    for (;;) {
      try {
        this.requireProviders(undefined, tolerateConfigured);
        return;
      } catch (error) {
        const offending =
          error instanceof MissingProvider || error instanceof MissingNeed || error instanceof MissingReader
            ? pluginName(error.plugin)
            : undefined;
        const dynamicRelease = offending === undefined ? undefined : restoredDynamic.get(offending);
        if (dynamicRelease === undefined || offending === undefined) throw error;
        const hadStarted = startedServices.has(offending);
        const rolledBack = await this.rollbackOrDisableOnBoot(
          dynamicRelease,
          "providers",
          error,
          hadStarted,
          restoredDynamic,
          disabledThisBoot,
        );
        if (hadStarted && !rolledBack) startedServices.delete(offending);
        if (hadStarted) this.rebuild();
      }
    }
  }

  /** What a service of one plugin is given: it writes only what that plugin declared. */
  private serviceContext(name: PluginName, run: { stopped: boolean }): ServiceContext {
    const installed = this.plugins.get(name);
    const own = installed?.types ?? [];
    return {
      emit: async <T>(type: RecordType<T>, data: T, opts?: EmitOptions): Promise<StoredRecord> => {
        if (run.stopped) throw new Error(`the service of "${name}" has stopped: it writes nothing more`);
        const declared = this.declaredType(type.name);
        if (declared === undefined || !own.some((entry) => entry.name === declared.name)) {
          throw new UnknownType(type.name);
        }
        return this.write({ kind: "host" }, type.name, data, opts);
      },
      emitAll: async entries => {
        if (run.stopped) throw new Error(`the service of "${name}" has stopped`);
        return this.writeOwned(own, entries);
      },
      now: (): Timestamp => timestamp(this.clock.now()),
      schedule: (at, fn) => this.clock.schedule(at, fn),
    };
  }

  /**
   * The action the host registers for itself: read the records of the journal.
   *
   * The read is one-shot: it answers with the records that are committed now and ends. It reads
   * the history and never waits for more, so a caller knows when the answer is the whole thing.
   */
  private recordsReadAction(): AnyAction {
    return action(RECORDS_READ_ACTION, {
      description:
        "Read committed journal records by stream, type pattern, or field filter. Defaults to latest 20 summaries; pass from to read forward or includeData for full payloads.",
      input: RecordsReadInput,
      output: RecordsOutput,
      // A read writes nothing: it may be made again.
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: async (input: z.infer<typeof RecordsReadInput>) =>
        this.untilFound(input.waitMs, () => readJournalRecords(this.requireJournal(), input)),
    });
  }

  /**
   * The action the host registers for itself: search the records as a person looks for them — by
   * who wrote them, what they are about, a text, a span of time. It is not a record query: what it
   * finds may depend on the journal around a record (a run is all it grew into).
   */
  private recordsSearchAction(): AnyAction {
    return action(RECORDS_SEARCH_ACTION, {
      description:
        "Search journal records by type, actor, run/session/task id, text, or span. Defaults to latest 20 non-noise summaries; pass includeData or includeNoise for full records.",
      input: RecordsSearchInput,
      output: RecordsOutput,
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: async (input: z.infer<typeof RecordsSearchInput>) =>
        this.untilFound(input.waitMs, () => searchJournalRecords(this.requireJournal(), input)),
    });
  }

  /** Read until something is found or the time is over: a read with nothing waits for a commit and looks again. */
  private async untilFound(waitMs: number | undefined, read: () => RecordsPageResult): Promise<RecordsPageResult> {
    const deadline = Date.now() + (waitMs ?? 0);
    for (;;) {
      const found = read();
      const left = deadline - Date.now();
      if (found.records.length > 0 || left <= 0) return found;
      // The wait is registered in the step that looked, so a record committed in between is not missed.
      await this.untilCommit(left);
    }
  }

  /**
   * Wait until a record is committed, or the time is over. A signal releases the wait at once:
   * the caller that was cancelled stops holding a waiter the journal will never answer for it.
   */
  private untilCommit(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      // A wait that was cancelled before it began does not start: its caller is gone.
      if (signal?.aborted) return resolve();
      const done = (): void => {
        clearTimeout(timer);
        this.commitWaiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      // A timer longer than the runtime's limit fires at once, and a wait would then spin.
      const timer = setTimeout(done, Math.min(ms, MAX_TIMER_MS));
      this.commitWaiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  /**
   * The action the host registers for itself: everything that grew from a record.
   *
   * The walk goes down, through causes and links, depth-bounded and deterministically paginated.
   */
  private traceAction(): AnyAction {
    return action(TRACE_ACTION, {
      description:
        "Trace downstream journal records caused by a record id. Defaults to 20 summaries (maxDepth 8); pass cursor, maxDepth, or includeData for deeper payloads.",
      input: RecordWalkInput,
      output: TracedRecordsOutput,
      // A walk reads the records and writes nothing: it may be made again.
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: async (input: z.infer<typeof RecordWalkInput>) =>
        traceJournalRecords(this.requireJournal(), input),
    });
  }

  /**
   * The action the host registers for itself: what a record depends on.
   *
   * The walk goes up, through the cause and the links of the record, depth-bounded and paginated.
   */
  private causesAction(): AnyAction {
    return action(CAUSES_ACTION, {
      description:
        "Trace upstream causal ancestors and linked records for a record id. Defaults to 20 summaries; pass cursor or includeData for full payloads.",
      input: RecordWalkInput,
      output: CausesOutput,
      // A walk reads the records and writes nothing: it may be made again.
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: async (input: z.infer<typeof RecordWalkInput>) =>
        causesJournalRecords(this.requireJournal(), input),
    });
  }

  /**
   * The action the host registers for itself: say what niwa is.
   *
   * Filters before rendering/compacting JSON Schemas so bare `{}` stays compact (< 4 KiB).
   */
  private describeAction(): AnyAction {
    return action(DESCRIBE_ACTION, {
      description:
        'Inspect registered host actions and journal record types. Defaults to action summaries (limit 20); pass names, schemas, or section="types" for full contracts.',
      input: DescribeInput,
      output: DescriptionOutput,
      // A description reads the registrations and writes nothing: it may be made again.
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: async (input: z.infer<typeof DescribeInput>, ctx) => this.runDescribeAction(input, ctx.caller),
    });
  }

  /** Paginated, grant-filtered `niwa.describe` implementation with compact schemas on demand. */
  private runDescribeAction(
    input: z.infer<typeof DescribeInput>,
    caller: Caller,
  ): z.output<typeof DescriptionOutput> {
    const section = input.section ?? "actions";
    const limit = input.limit ?? DEFAULT_PAGE_LIMIT;
    const parts = input.parts;
    const explicitNames = input.names === undefined ? undefined : new Set(input.names);
    const hasExplicitTarget =
      input.action !== undefined || (input.names !== undefined && input.names.length >= 1 && input.names.length <= 5);
    const resolvedSchemas = resolveDescribeSchemas({
      ...(input.schemas === undefined ? {} : { schemas: input.schemas }),
      ...(parts === undefined ? {} : { parts }),
      ...(input.includeOutputSchema === undefined ? {} : { includeOutputSchema: input.includeOutputSchema }),
      hasExplicitTarget,
    });
    const schemasMode = resolvedSchemas.mode;
    const filterHash = hashCursorFilter({
      section,
      action: input.action ?? null,
      plugin: input.plugin ?? null,
      parts: parts ?? null,
      names: input.names ?? null,
      prefix: input.prefix ?? null,
      schemas: schemasMode,
      includeOutputSchema: input.includeOutputSchema ?? false,
      includeInternal: input.includeInternal ?? false,
      includeGenerated: input.includeGenerated ?? false,
    });
    const afterName =
      input.cursor === undefined
        ? undefined
        : decodeCursor(input.cursor, {
            action: DESCRIBE_ACTION,
            filterHash,
            keySchema: z.string().min(1),
          }).key;

    const maxBytes =
      input.action !== undefined || input.names !== undefined ? SUMMARY_HARD_MAX_BYTES : SUMMARY_DEFAULT_MAX_BYTES;
    const digest = this.catalogDigest();

    if (section === "types") {
      let typeEntries = [...this.types.values()];
      if (input.plugin !== undefined) {
        typeEntries = typeEntries.filter((t) => this.typeOwners.get(t.name) === input.plugin);
      }
      if (explicitNames !== undefined) {
        typeEntries = typeEntries.filter((t) => explicitNames.has(t.name));
      }
      if (input.prefix !== undefined) {
        typeEntries = typeEntries.filter((t) => t.name.startsWith(input.prefix!));
      }
      typeEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const total = typeEntries.length;
      if (afterName !== undefined) {
        typeEntries = typeEntries.filter((t) => t.name > afterName);
      }
      const hasMoreByLimit = typeEntries.length > limit;
      const candidates = hasMoreByLimit ? typeEntries.slice(0, limit) : typeEntries;
      const includeSchema = parts !== undefined ? parts.includes("records") || schemasMode !== "none" : schemasMode !== "none";
      const formatted = candidates.map((entry) => ({
        name: String(entry.name),
        version: entry.version,
        ...(entry.provider === undefined ? {} : { provider: entry.provider }),
        ...(includeSchema ? { schema: compactJsonSchema(this.describeOneRecordType(entry).schema) } : {}),
      }));
      const packed = packPageWithinBytes(
        formatted,
        maxBytes,
        (items, more) => ({
          types: items,
          total,
          digest,
          ...(more ? { hasMore: true, nextCursor: "x".repeat(64) } : {}),
        }),
        hasMoreByLimit,
      );
      const hasMore = hasMoreByLimit || packed.stoppedByBytes;
      const last = packed.items.at(-1);
      return {
        types: packed.items,
        total,
        digest,
        ...(hasMore && last !== undefined
          ? {
              hasMore: true as const,
              nextCursor: encodeCursor({ a: DESCRIBE_ACTION, f: filterHash, k: last.name }),
            }
          : {}),
      };
    }

    const rights = this.doors === undefined ? "unlimited" : this.access.rightsOf(caller);
    const includeInputSchema = resolvedSchemas.includeInput;
    const includeOutputSchema = resolvedSchemas.includeOutput;
    const outputSchemaHint = resolvedSchemas.outputSchemaHint;
    const includeRecordsPart = parts?.includes("records") === true;

    const formatActionItem = (entry: AnyAction, plugin: PluginName) => ({
      name: String(entry.name),
      description: entry.description,
      recovery: entry.recovery,
      effect: entry.effect,
      plugin: String(plugin),
      ...(entry.world === undefined ? {} : { world: entry.world }),
      ...(entry.idempotent === undefined ? {} : { idempotent: entry.idempotent }),
      ...(entry.destructive === undefined ? {} : { destructive: entry.destructive }),
      ...(entry.internal === true ? { internal: true } : {}),
      ...(entry.blocking === undefined ? {} : { blocking: entry.blocking }),
      ...(includeInputSchema ? { input: compactJsonSchema(this.describeActionInput(entry)) } : {}),
      ...(includeOutputSchema ? { output: compactJsonSchema(this.describeActionOutput(entry)) } : {}),
    });

    const formatRecordItems = () => {
      let typeEntries = [...this.types.values()];
      if (input.plugin !== undefined) {
        typeEntries = typeEntries.filter((t) => this.typeOwners.get(t.name) === input.plugin);
      }
      if (explicitNames !== undefined) {
        typeEntries = typeEntries.filter((t) => explicitNames.has(t.name));
      }
      if (input.prefix !== undefined) {
        typeEntries = typeEntries.filter((t) => t.name.startsWith(input.prefix!));
      }
      typeEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return typeEntries.map((entry) => ({
        name: String(entry.name),
        version: entry.version,
        ...(entry.provider === undefined ? {} : { provider: entry.provider }),
        schema: compactJsonSchema(this.describeOneRecordType(entry).schema),
      }));
    };

    // Targeted O(1) single-action path: skips enumerating and compiling all other actions.
    if (input.action !== undefined) {
      const target = this.lookupOwnedAction(input.action);
      const matched =
        target !== undefined &&
        canCallAction(rights, target.action) &&
        (input.plugin === undefined || target.plugin === input.plugin) &&
        (explicitNames === undefined || explicitNames.has(target.action.name)) &&
        (input.prefix === undefined || target.action.name.startsWith(input.prefix))
          ? [formatActionItem(target.action, target.plugin)]
          : [];
      const types = includeRecordsPart ? formatRecordItems() : undefined;
      return {
        actions: matched,
        ...(types === undefined ? {} : { types }),
        total: matched.length,
        digest,
        ...(outputSchemaHint === undefined ? {} : { outputSchemaHint }),
      };
    }

    const catalogEntries = this.catalogued().filter((entry) => !this.actions.has(entry.action.name));
    let allOwned: Array<{ readonly action: AnyAction; readonly plugin: PluginName }> = [
      ...[...this.actions.values()].map((entry) => ({
        action: entry,
        plugin: this.actionOwners.get(entry.name) ?? HOST_PLUGIN_NAME,
      })),
      ...catalogEntries.map((entry) => ({
        action: entry.action,
        plugin: entry.installed.source.name,
      })),
    ];

    if (input.plugin !== undefined) {
      allOwned = allOwned.filter(({ plugin }) => plugin === input.plugin);
    }

    // Filter by caller permissions first.
    const permitted = allOwned.filter(({ action: entry }) => canCallAction(rights, entry));

    // Hide internal actions unless `includeInternal: true` or explicitly requested by name.
    const visibleInternal = permitted.filter(
      ({ action: entry }) =>
        !isInternalAction(entry) || input.includeInternal === true || explicitNames?.has(entry.name) === true,
    );

    // Hide generated families (`flow.*`, `session.start.*`) by default while reporting their counts.
    const showGenerated =
      input.includeGenerated === true ||
      explicitNames !== undefined ||
      (input.prefix !== undefined && (isFlowAction(input.prefix) || isHarnessStartAction(input.prefix)));

    const generatedCounts = { "flow.": 0, "session.start.": 0 };
    const afterGenerated = visibleInternal.filter(({ action: entry }) => {
      if (showGenerated) return true;
      if (isFlowAction(entry.name)) {
        generatedCounts["flow."] += 1;
        return false;
      }
      if (isHarnessStartAction(entry.name)) {
        generatedCounts["session.start."] += 1;
        return false;
      }
      return true;
    });

    const generatedFamilies: Array<{ prefix: "flow." | "session.start."; count: number }> = [];
    if (generatedCounts["flow."] > 0) generatedFamilies.push({ prefix: "flow.", count: generatedCounts["flow."] });
    if (generatedCounts["session.start."] > 0) {
      generatedFamilies.push({ prefix: "session.start.", count: generatedCounts["session.start."] });
    }

    let filtered = afterGenerated;
    if (explicitNames !== undefined) {
      filtered = filtered.filter(({ action: entry }) => explicitNames.has(entry.name));
    }
    if (input.prefix !== undefined) {
      filtered = filtered.filter(({ action: entry }) => entry.name.startsWith(input.prefix!));
    }
    filtered.sort((a, b) => (a.action.name < b.action.name ? -1 : a.action.name > b.action.name ? 1 : 0));
    const total = filtered.length;

    const afterCursor = afterName === undefined ? filtered : filtered.filter(({ action: entry }) => entry.name > afterName);
    const hasMoreByLimit = afterCursor.length > limit;
    const candidates = hasMoreByLimit ? afterCursor.slice(0, limit) : afterCursor;

    const formatted = candidates.map(({ action: entry, plugin }) => formatActionItem(entry, plugin));

    const plugins =
      input.cursor === undefined && input.prefix === undefined && explicitNames === undefined
        ? this.visiblePlugins(caller, permitted.map(({ action: entry, plugin }) => ({
            name: entry.name,
            effect: entry.effect,
            internal: entry.internal,
            plugin,
          })))
        : undefined;
    const types = includeRecordsPart ? formatRecordItems() : undefined;

    const packed = packPageWithinBytes(
      formatted,
      maxBytes,
      (items, more) => ({
        actions: items,
        ...(types === undefined ? {} : { types }),
        ...(generatedFamilies.length === 0 ? {} : { generatedFamilies }),
        ...(plugins === undefined || plugins.length === 0 ? {} : { plugins }),
        total,
        digest,
        ...(more ? { hasMore: true, nextCursor: "x".repeat(64) } : {}),
      }),
      hasMoreByLimit,
    );

    const hasMore = hasMoreByLimit || packed.stoppedByBytes;
    const last = packed.items.at(-1);
    return {
      actions: packed.items,
      ...(types === undefined ? {} : { types }),
      ...(generatedFamilies.length === 0 ? {} : { generatedFamilies }),
      ...(plugins === undefined || plugins.length === 0 ? {} : { plugins }),
      total,
      digest,
      ...(outputSchemaHint === undefined ? {} : { outputSchemaHint }),
      ...(hasMore && last !== undefined
        ? {
            hasMore: true as const,
            nextCursor: encodeCursor({ a: DESCRIBE_ACTION, f: filterHash, k: last.name }),
          }
        : {}),
    };
  }

  /** The action that says whether the host is up and what it holds. */
  private statusAction(): AnyAction {
    return action(STATUS_ACTION, {
      description:
        "Read running host PID, version, uptime, health, journal sequence, and loaded plugin count. Pass detail:\"full\" or plugin for per-plugin pages and diagnostic counters.",
      input: StatusInput,
      output: StatusOutput,
      // It reads and writes nothing: it may be made again.
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: (input: z.infer<typeof StatusInput>, ctx) => {
        requireOwner(ctx.caller, "sees the status of the host");
        const now = this.clock.now();
        const uptimeMs = this.startedAt > 0 ? Math.max(0, now - this.startedAt) : 0;
        const health: "ok" | "degraded" = this.closed ? "degraded" : "ok";
        const fullDetail =
          input.detail === "full" || input.plugin !== undefined || input.cursor !== undefined;

        if (!fullDetail) {
          // Fast minimal base status: zero plugin page traversal and zero user/plugin callbacks.
          return {
            pid: process.pid,
            version: HOST_VERSION,
            uptimeMs,
            health,
            home: this.home,
            seq: this.requireJournal().last(),
            pluginCount: this.plugins.size,
            plugins: [],
          };
        }

        const limit = input.limit ?? DEFAULT_PAGE_LIMIT;
        const filterHash = hashCursorFilter({
          plugin: input.plugin ?? null,
          detail: "full",
        });
        const afterName =
          input.cursor === undefined
            ? undefined
            : decodeCursor(input.cursor, {
                action: STATUS_ACTION,
                filterHash,
                keySchema: z.string().min(1),
              }).key;

        let entries = [...this.plugins.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        if (input.plugin !== undefined) {
          entries = entries.filter(([name]) => name === input.plugin);
        }
        if (afterName !== undefined) {
          entries = entries.filter(([name]) => name > afterName);
        }
        const slice = entries.slice(0, limit + 1);
        const hasMore = slice.length > limit;
        const page = hasMore ? slice.slice(0, limit) : slice;
        const plugins = page.map(([name, installed]) => {
          if (installed.summary === undefined) {
            return { name, version: installed.version };
          }
          let counts: Record<string, number> | undefined;
          let summaryError: string | undefined;
          let observedAt = now;
          try {
            counts = installed.summary();
            installed.lastSummary = { counts, observedAt: now };
          } catch (err) {
            summaryError = errorMessage(err);
            const prev = installed.lastSummary;
            counts = prev?.counts;
            observedAt = prev?.observedAt ?? now;
            installed.lastSummary = {
              ...(counts === undefined ? {} : { counts }),
              observedAt,
              error: summaryError,
            };
          }
          const summaryAgeMs = Math.max(0, now - observedAt);
          return {
            name,
            version: installed.version,
            ...(counts === undefined ? {} : { summary: counts }),
            summaryAgeMs,
            ...(summaryError === undefined ? {} : { summaryError }),
          };
        });
        const last = page.at(-1);
        return {
          pid: process.pid,
          version: HOST_VERSION,
          uptimeMs,
          health,
          home: this.home,
          seq: this.requireJournal().last(),
          pluginCount: this.plugins.size,
          plugins,
          ...(hasMore && last !== undefined
            ? {
                hasMore: true as const,
                nextCursor: encodeCursor({ a: STATUS_ACTION, f: filterHash, k: String(last[0]) }),
              }
            : {}),
        };
      },
    });
  }

  /** The action that stops the host: it answers first, and the host closes after. */
  private stopAction(): AnyAction {
    return action(STOP_ACTION, {
      description:
        "Stop the host gracefully: the work in flight stays in the journal and goes on when the host is served again.",
      input: z.object({}),
      output: z.object({ stopping: z.literal(true) }),
      // A stop that was cut off is not made again: it would stop the host that took its place.
      recovery: "do-not-repeat",
      effect: "write",
      world: "local",
      internal: true,
      run: (_input, ctx) => {
        requireOwner(ctx.caller, "stops the host");
        setTimeout(this.onStop, STOP_DELAY_MS);
        return { stopping: true as const };
      },
    });
  }

  /** The declared type of a name: the type itself, or the family whose prefix the name is under. */
  private declaredType(name: RecordTypeName): AnyType | undefined {
    return this.types.get(name) ?? this.families.find((family) => name.startsWith(family.name.slice(0, -1)));
  }

  /** The action of a name: a declared one, or one a plugin's catalog reads from the journal now. */
  private actionOf(name: ActionName): AnyAction | undefined {
    return this.actions.get(name) ?? this.catalogued().find((entry) => entry.action.name === name)?.action;
  }

  /** The effect of an action by its name; undefined for a name nothing serves. */
  private effectOf(name: string): Effect | undefined {
    try {
      return this.actionOf(actionName(name))?.effect;
    } catch {
      return undefined;
    }
  }

  /** Dynamic catalog actions not shadowed by a declared action, with owning plugin. */
  private catalogActionEntries(): Array<{ readonly action: AnyAction; readonly plugin: PluginName }> {
    return this.catalogued()
      .filter((entry) => !this.actions.has(entry.action.name))
      .map((entry) => ({ action: entry.action, plugin: entry.installed.source.name }));
  }

  /** Clear cached self-description after registrations or journal availability change. */
  private invalidateDescription(): void {
    this.describedBase = undefined;
    this.describedFull = undefined;
    this.describedDigestBase = undefined;
    this.describedDigestFull = undefined;
  }

  /** Find a declared or dynamic catalog action by exact name with its owning plugin. */
  private lookupOwnedAction(
    name: string,
    catalogEntries?: readonly { readonly action: AnyAction; readonly plugin: PluginName }[],
  ): { readonly action: AnyAction; readonly plugin: PluginName } | undefined {
    const declared = this.actions.get(name as ActionName);
    if (declared !== undefined) {
      return { action: declared, plugin: this.actionOwners.get(declared.name) ?? HOST_PLUGIN_NAME };
    }
    const catalog = catalogEntries ?? this.catalogActionEntries();
    return catalog.find((entry) => entry.action.name === name);
  }

  private describeActionInput(entry: AnyAction): JsonSchema {
    const fromFull = this.describedActions.get(entry)?.description.input;
    if (fromFull !== undefined) return fromFull;
    const cached = this.describedActionInputs.get(entry);
    if (cached !== undefined) return cached;
    const built = toJsonSchema(entry.input, "input");
    this.describedActionInputs.set(entry, built);
    return built;
  }

  private describeActionOutput(entry: AnyAction): JsonSchema {
    const fromFull = this.describedActions.get(entry)?.description.output;
    if (fromFull !== undefined) return fromFull;
    const cached = this.describedActionOutputs.get(entry);
    if (cached !== undefined) return cached;
    const built = toJsonSchema(entry.output, "output");
    this.describedActionOutputs.set(entry, built);
    return built;
  }

  private describeOneAction(entry: AnyAction, owner?: PluginName): ActionDescription {
    const cached = this.describedActions.get(entry);
    if (cached !== undefined && cached.owner === owner) return cached.description;
    const built = buildActionDescription(entry, owner, {
      input: this.describeActionInput(entry),
      output: this.describeActionOutput(entry),
    }) as ActionDescription;
    this.describedActions.set(entry, { owner, description: built });
    return built;
  }

  private describeActionWithParts(
    entry: AnyAction,
    owner: PluginName | undefined,
    includeInput: boolean,
    includeOutput: boolean,
  ): PartialActionDescription {
    if (includeInput && includeOutput) return this.describeOneAction(entry, owner);
    return buildActionDescription(entry, owner, {
      ...(includeInput ? { input: this.describeActionInput(entry) } : {}),
      ...(includeOutput ? { output: this.describeActionOutput(entry) } : {}),
    });
  }

  private describeOneRecordType(entry: AnyType): RecordDescription {
    const cached = this.describedRecordTypes.get(entry);
    if (cached !== undefined) return cached;
    const built = describeRecordType(entry);
    this.describedRecordTypes.set(entry, built);
    return built;
  }

  private fingerprintOneAction(entry: AnyAction, owner?: PluginName): string {
    const cached = this.actionFingerprints.get(entry);
    if (cached !== undefined && cached.owner === owner) return cached.text;
    const text = fingerprintAction(entry, owner);
    this.actionFingerprints.set(entry, { owner, text });
    return text;
  }

  /** Stable SHA-256 hex digest of the current catalog, computed without calling `toJsonSchema`. */
  private catalogDigest(
    catalogEntries?: readonly { readonly action: AnyAction; readonly plugin: PluginName }[],
  ): string {
    const entries = catalogEntries ?? this.catalogActionEntries();
    const catalog = entries.map((entry) => entry.action);
    const cachedFull = this.describedDigestFull;
    if (cachedFull !== undefined && sameReferences(cachedFull.catalog, catalog)) {
      return cachedFull.digest;
    }
    let base = this.describedDigestBase;
    if (base === undefined) {
      const parts: string[] = [];
      for (const entry of this.actions.values()) {
        parts.push(`a:${this.fingerprintOneAction(entry, this.actionOwners.get(entry.name) ?? HOST_PLUGIN_NAME)}`);
      }
      for (const type of this.types.values()) {
        parts.push(`t:${fingerprintRecordType(type, this.typeOwners.get(type.name))}`);
      }
      for (const [name, installed] of this.plugins) {
        parts.push(
          `p:${JSON.stringify([name, installed.source.version ?? null, installed.source.summary ?? null, installed.source.skill ?? null])}`,
        );
      }
      base = hashDigestParts(parts);
      this.describedDigestBase = base;
    }
    const digest =
      entries.length === 0
        ? base
        : hashDigestParts([
            base,
            ...entries.map((entry) => `c:${this.fingerprintOneAction(entry.action, entry.plugin)}`),
          ]);
    this.describedDigestFull = { catalog, digest };
    return digest;
  }

  /** Plugins visible to `caller`: non-empty summary and at least one permitted public action. */
  private visiblePlugins(
    caller: Caller | undefined,
    actions: readonly Pick<ActionDescription, "name" | "effect" | "internal" | "plugin">[],
  ): PluginDescription[] {
    const rights = caller === undefined || this.doors === undefined ? "unlimited" : this.access.rightsOf(caller);
    const activePlugins = new Set<PluginName>();
    for (const entry of actions) {
      if (isInternalAction(entry) || entry.plugin === undefined) continue;
      if (canCallAction(rights, entry)) activePlugins.add(entry.plugin);
    }
    const out: PluginDescription[] = [];
    const seen = new Set<PluginName>();
    for (const builtin of [
      { name: HOST_PLUGIN_NAME, summary: HOST_PLUGIN_SUMMARY },
      { name: ACCESS_PLUGIN_NAME, summary: ACCESS_PLUGIN_SUMMARY },
      { name: PLUGIN_PLUGIN_NAME, summary: PLUGIN_PLUGIN_SUMMARY },
    ]) {
      if (activePlugins.has(builtin.name)) {
        out.push(builtin);
        seen.add(builtin.name);
      }
    }
    for (const [name, installed] of this.plugins) {
      if (seen.has(name)) continue;
      const summary = installed.source.summary;
      const skill = installed.source.skill;
      if ((summary === undefined || summary.length === 0) && (skill === undefined || skill.length === 0)) continue;
      if (activePlugins.has(name)) {
        out.push({
          name,
          ...(summary !== undefined && summary.length > 0 ? { summary } : {}),
          ...(skill !== undefined && skill.length > 0 ? { skill } : {}),
        });
      }
    }
    return out;
  }

  /** The record types an action may write: the ones of the plugin that declares or catalogs it. */
  private typesOfAction(name: ActionName): Set<RecordTypeName> | undefined {
    const declared = this.typesOf.get(name);
    if (declared !== undefined) return declared;
    const owner = this.catalogued().find((entry) => entry.action.name === name)?.installed;
    return owner === undefined ? undefined : new Set(owner.types.map((type) => type.name));
  }

  /** The actions the catalogs of the loaded plugins hold now, each with its plugin. */
  private catalogued(): Array<{ action: AnyAction; installed: Installed }> {
    if (this.journal === undefined) return [];
    return [...this.plugins.values()].flatMap((installed) =>
      installed.catalogs.flatMap((read) => read().map((action) => ({ action, installed }))),
    );
  }

  /** The current registrations: what the loaded plugins declare. Then look for new work. */
  private rebuild(): void {
    this.types.clear();
    this.actions.clear();
    this.actionOwners.clear();
    this.typesOf.clear();
    this.typeOwners.clear();
    this.families.length = 0;
    this.handlers.clear();
    for (const [name, installed] of this.plugins) {
      for (const type of installed.types) {
        if (type.providerOnly !== undefined && type.providerOnly !== name) throw new TypeError(`"${type.name}" requires provider "${type.providerOnly}"`);
        this.types.set(type.name, type);
        this.typeOwners.set(type.name, name);
        if (type.name.endsWith(".*")) this.families.push(type);
      }
      for (const declared of installed.actions) {
        this.actions.set(declared.name, declared);
        this.actionOwners.set(declared.name, name);
        this.typesOf.set(declared.name, new Set(installed.types.map((type) => type.name)));
      }
      for (const entry of installed.handlers) {
        const types = [...new Set(entry.sources.map((src) => src.type.name))];
        const selectors: Selector[] = entry.sources.map((src) => ({
          types: [src.type.name],
          ...(src.filter === undefined ? {} : { filter: src.filter }),
        }));
        this.handlers.set(handlerIdOf(`${name}/${entry.name}`), {
          owner: name,
          types,
          selectors,
          sources: entry.sources,
          multi: entry.multi,
          handler: entry.handler,
          subscribing: entry.subscribing,
        });
      }
    }
    // Dynamic plugin lifecycle actions: install, uninstall, rollback, and releases.
    for (const entry of [this.installer, this.uninstaller, this.rollbacker, this.releaseLister]) {
      this.actions.set(entry.name, entry);
      this.actionOwners.set(entry.name, PLUGIN_PLUGIN_NAME);
    }
    // Observation actions: reading what happened is an action.
    for (const reader of this.readers) {
      this.actions.set(reader.name, reader);
      this.actionOwners.set(reader.name, HOST_PLUGIN_NAME);
    }
    // Access actions: profiles, a grant changed or closed, the switch, and the explanation.
    for (const entry of this.accessActionList) {
      this.actions.set(entry.name, entry);
      this.actionOwners.set(entry.name, ACCESS_PLUGIN_NAME);
    }
    this.invalidateDescription();
    // A subscription installed while the host serves starts where the journal is now, not where
    // it is when the host next looks for work.
    if (this.journal !== undefined) this.placeSubscriptions(this.journal);
    this.requestPump();
  }

  private requireJournal(): SqliteJournalHandle {
    if (this.journal === undefined) throw new Error("the host is not serving");
    return this.journal;
  }

  // --- serving ---------------------------------------------------------------

  serve(): Promise<void> {
    this.serving ??= this.start().catch((error: unknown) => {
      this.serving = undefined;
      throw error;
    });
    return this.serving;
  }

  private async start(): Promise<void> {
    if (this.closed) throw new Error("the host is closed");
    const path = socketPath(this.home);
    // The socket is checked before the journal is opened: a living host on this home is refused,
    // and taking the journal from it would be a take-over the owner did not ask for. An explicit
    // take-over skips the check: the old host learns it lost the journal from its next write.
    if (!this.takeover && (await isLiveSocket(path))) {
      throw new WriterBusy(`another host is listening on ${path}`);
    }
    if (this.database === ":memory:") mkdirSync(this.home, { recursive: true });
    const journal = openJournal(this.database ?? this.home, { takeover: this.takeover, clock: this.clock });
    this.journal = journal;
    this.startedAt = this.clock.now();
    try {
      for (const [name, installed] of this.plugins) {
        if (installed.migrations.length > 0) journal.migratePlugin(name, installed.migrations);
      }
      journal.setGuards([...this.types.values()]);
      this.openDoors(journal);
      const releases = new PluginReleaseStore(journal.drizzle, journal.sqlite);
      this.releases = releases;
      releases.syncFromJournal(journal, this.clock.now());
      // Remove orphaned copies while preserving active/trial snapshots and their previous-good fallbacks.
      await removeStaleCopies(journal, releases.keptSnapshotPaths(), releases.watchedDirectories());

      const restoredDynamic = new Map<PluginName, PluginRelease>();
      const disabledThisBoot = new Map<PluginName, DisabledBootPlugin>();
      const reportedConfiguredMissing = new Set<string>();
      for (const candidate of releases.bootCandidates()) {
        const name = pluginName(candidate.plugin);
        let stage: "load" | "stage" = "load";
        try {
          await this.restoreOneRelease(candidate, () => {
            stage = "stage";
          });
          restoredDynamic.set(name, candidate);
        } catch (error) {
          await this.rollbackOrDisableOnBoot(candidate, stage, error, false, restoredDynamic, disabledThisBoot);
        }
      }
      const startedDynamicServices = new Set<PluginName>();
      await this.validateBootProviders(restoredDynamic, startedDynamicServices, disabledThisBoot, reportedConfiguredMissing);
      this.subscriptions.clear();
      this.rebuild();
      this.pump(journal);
      rmSync(path, { force: true }); // the old holder's file: this host binds its own
      this.server = Bun.listen<Connection>({
        unix: path,
        socket: {
          open: (socket) => {
            const connection = new Connection(socket, ++this.connectionCount, (c, raw) => {
              void this.handleMessage(c, raw);
            });
            socket.data = connection;
            this.connections.add(connection);
          },
          data: (socket, chunk) => {
            socket.data.receiveBytes(chunk);
          },
          drain: (socket) => {
            socket.data.flush();
          },
          close: (socket) => {
            this.connections.delete(socket.data);
            socket.data.drop();
          },
          error: (socket) => {
            this.connections.delete(socket.data);
            socket.data.drop();
          },
        },
      });
      this.socketFile = socketIdentity(path);
      // Started last: configured services start first, then dynamic plugin services run under
      // strict startup verification with automatic rollback to previous-good on failure.
      for (const name of this.plugins.keys()) {
        if (this.configured.has(name)) this.startServicesOf(name);
      }
      for (const name of [...restoredDynamic.keys()]) {
        if (startedDynamicServices.has(name)) continue;
        const release = restoredDynamic.get(name);
        if (release === undefined) continue;
        try {
          await this.startServicesStrict(name);
          startedDynamicServices.add(name);
          if (release.status === "trial") {
            this.promoteInterruptedTrial(release);
          }
        } catch (error) {
          const rolledBack = await this.rollbackOrDisableOnBoot(
            release,
            "service",
            error,
            true,
            restoredDynamic,
            disabledThisBoot,
          );
          if (rolledBack) startedDynamicServices.add(name);
          this.rebuild();
          await this.validateBootProviders(restoredDynamic, startedDynamicServices, disabledThisBoot, reportedConfiguredMissing);
        }
      }
      await this.prunePluginSnapshots();
    } catch (error) {
      // The host could not serve: the journal is given back, so the next host may take it over.
      journal.close();
      this.journal = undefined;
      this.releases = undefined;
      this.doors = undefined;
      for (const name of this.plugins.keys()) if (!this.configured.has(name)) this.plugins.delete(name);
      this.rebuildProfiles();
      this.rebuild();
      throw error;
    }
  }

  /**
   * The tokens: folded from the journal, so a restart knows every token it made. The owner's
   * token is made on the first start and kept in the home for the owner's own tools; a missing
   * or unknown one is made again, and the old one stops working.
   */
  private openDoors(journal: Journal): void {
    const doors = new Doors(loadHostKey(this.home));
    const types = [
      CORE_TYPES.accessIssued,
      CORE_TYPES.accessGranted,
      CORE_TYPES.accessClosed,
      CORE_TYPES.accessProfile,
      CORE_TYPES.accessSwitched,
      CORE_TYPES.accessAnswered,
    ];
    // The table is what the records say, in the order they were written.
    for (const row of journal.since(seq(0), types)) doors.fold(row);
    this.doors = doors;
    const known = readOwnerToken(this.home);
    if (known !== undefined && doors.holderOf(known)?.kind === "owner") return;
    const secret = this.issue(OWNER, {});
    const path = `${this.home}/${OWNER_TOKEN_FILE}`;
    writeFileSync(path, `${secret}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
  }

  private requireDoors(): Doors {
    if (this.doors === undefined) throw new Error("the host is not serving");
    return this.doors;
  }

  /**
   * Make a token for a principal, keep its MAC in the journal, and give the token to the caller.
   * A principal that is given a grant has it recorded with the grant it came from.
   */
  private issue(principal: Principal, opts: { grant?: Grant; parent?: Caller; mcpTurnFence?: McpTurnToken }): Token {
    if (opts.mcpTurnFence !== undefined && principal.kind !== "session") {
      throw new DeniedError("Only a session can use protected MCP credentials");
    }
    const doors = this.requireDoors();
    const newlyProtected = opts.mcpTurnFence !== undefined && !doors.isProtectedMcpMark(principal.id);
    if (opts.parent !== undefined) {
      const parent = this.access.standing(opts.parent);
      if (parent.kind === "closed") throw new DeniedError(`the parent's grant was closed: ${parent.reason}`);
      if (parent.kind === "off") throw new DeniedError("all access is switched off");
    }
    const secret = doors.fresh();
    const id = newRecordId("acc");
    const issued: NewRecord = {
      id,
      stream: streamId("access"),
      type: CORE_TYPES.accessIssued,
      schema: 1,
      data: {
        mac: doors.macOf(secret), principal,
        ...(opts.mcpTurnFence === undefined ? {} : { mcpTurnFence: opts.mcpTurnFence }),
      },
      actor: { kind: "host" },
      cause: null,
      root: id,
    };
    const parent = opts.parent === undefined ? undefined : this.access.parentOf(opts.parent);
    const granted = opts.grant === undefined ? [] : [this.access.grantRecord(principal, opts.grant, parent)];
    if (this.append([issued, ...granted]).length === 0) throw new Error("the token was not recorded");
    if (newlyProtected || opts.mcpTurnFence === "transport") {
      // Retire old subscriptions and credentials when entering protected mode or replacing a server.
      for (const connection of this.connections) {
        if (connection.principal.kind === "session" && connection.principal.id === principal.id) connection.end();
      }
    }
    return secret;
  }

  /** The caller of a message of a connection: who its token says it is, and the grant that limits it. */
  private callerOf(connection: Connection): Caller {
    const caller: Caller = { kind: "client", id: connection.caller, principal: connection.principal };
    const grant = this.access.grantIdOf(caller);
    return grant === undefined ? caller : { ...caller, grant };
  }

  /** The client caller for a principal, carrying its active grant when limited. */
  private callerOfPrincipal(principal: Principal): Caller {
    const caller = { kind: "client" as const, id: clientIdOf(`${principal.kind}:${principal.id}`), principal };
    const grant = this.access.grantIdOf(caller);
    return grant === undefined ? caller : { ...caller, grant };
  }

  /**
   * May this caller write this record type over the wire?
   *
   * An open type is anyone's. A closed one is written by the plugin that declares it, and by a
   * subject whose grant has an `emit:` rule for it. A subject whose grant is closed, or while the
   * switch is off, writes nothing. A type nobody declares is `UnknownType` when written.
   */
  private permitEmit(caller: Caller, type: RecordTypeName): void {
    const standing = this.access.standing(caller);
    const principal = caller.kind === "client" ? caller.principal : undefined;
    const declared = this.declaredType(type);
    const owner = this.typeOwners.get(declared?.name ?? type);
    // A plugin writes its own types: over the wire as its principal, and from a handler of its own. A
    // handler id is the plugin's name, a "/" and a name with none, so the plugin is all before the last.
    const handler = caller.kind === "handler" ? String(caller.handler) : undefined;
    const writer = handler !== undefined ? handler.slice(0, handler.lastIndexOf("/")) : principal?.kind === "plugin" ? String(principal.id) : undefined;
    const own = writer !== undefined && writer === String(owner);
    const closed = `"${type}" is closed: only the "${owner}" plugin writes it`;
    let answer: Permit;
    if (standing.kind === "closed" || standing.kind === "off") {
      answer = permit(standing, "emit", type);
    } else if (declared?.providerOnly !== undefined) {
      answer = caller.kind === "handler" && own ? { allowed: true } : { allowed: false, reason: closed };
    } else if (declared === undefined || declared.open === true || own) {
      answer = { allowed: true };
    } else {
      const found = standing.kind === "limited" ? permit(standing, "emit", type) : undefined;
      answer =
        found === undefined
          ? { allowed: false, reason: closed }
          : found.allowed
            ? found
            : { ...found, reason: found.reason === "ask" ? "ask" : closed };
    }
    if (!answer.allowed) {
      const decision = this.access.decided(caller, standing, "emit", type, answer);
      throw new DeniedError(answer.reason, this.detailsOf(answer, decision));
    }
  }

  /**
   * The question of a rule that asks, for a call a client makes at the door: an answer in
   * force settles it; else the plugin that asks for the host puts it to the owner and the call
   * waits. Nobody to ask, or a question that could not be asked, is no answer.
   */
  private askOwner(): Ask {
    return async (question) => {
      if (this.access.answeredRun(question)) return "run";
      const asker = [...this.plugins.values()].reverse().find((entry) => entry.asker !== undefined)?.asker;
      if (asker === undefined) return "unanswered";
      let outcome: AskOutcome;
      try {
        outcome = await asker(question, timestamp(this.clock.now()));
      } catch {
        return "unanswered";
      }
      if (outcome !== "refused" && outcome !== "unanswered") this.access.answered(question, outcome);
      return outcome;
    };
  }

  /**
   * One `verb` on one `name` of a caller, held to its grant: denials are recorded and throw.
   * A call under a rule that asks puts the question to the owner as a call at the door does; an
   * emit or a read under such a rule is a denial.
   */
  private async authorize(caller: Caller, verb: Verb, name: string, how?: AuthorizeHow): Promise<void> {
    if (!this.stillMcpTurn(caller)) throw new DeniedError("The protected MCP turn ended before authorization");
    let standing = this.access.standing(caller);
    // A principal bound to a live policy is held to it here too: what it does through a plugin that
    // asks `authorize` before each thing is held to the grant and the policy together.
    const live = await this.liveStanding(caller, standing);
    if (live !== undefined) {
      if ("failed" in live) {
        this.access.decided(caller, standing, verb, name, { allowed: false, reason: live.failed }, {
          ...(how?.step === undefined ? {} : { step: how.step }),
          ...(how?.policy === undefined ? {} : { policy: how.policy }),
        });
        throw new DeniedError(live.failed);
      }
      standing = live.standing;
    }
    const found = verb === "call" ? this.actionOf(actionName(name)) : undefined;
    const checked = found?.input.safeParse(how?.input);
    const input = checked?.success === true ? checked.data : how?.input;
    const target = found?.target === undefined || checked?.success !== true ? undefined : found.target(checked.data);
    // The class of this call when its input is known; else the most the action can be.
    const classed = found === undefined ? undefined : checked?.success === true ? await effectOfCall(found, checked.data) : { effect: found.effect };
    let answer: Permit =
      classed !== undefined && "refused" in classed
        ? { allowed: false, reason: classed.refused }
        : permit(standing, verb, name, target, classed?.effect);
    if (!answer.allowed && answer.asks === true && how?.read === true) {
      answer = { ...answer, reason: `"${name}" asks the owner, and a read is not asked: it is denied` };
    } else if (verb === "call") {
      answer = await settleAsk(answer, {
        caller,
        name,
        input,
        ask: this.askOwner(),
        ...(target === undefined ? {} : { target }),
        ...(how?.reason === undefined ? {} : { reason: how.reason }),
      });
    }
    if (!answer.allowed) {
      const decision = this.access.decided(caller, standing, verb, name, answer, {
        ...(how?.step === undefined ? {} : { step: how.step }),
        ...(how?.policy === undefined ? {} : { policy: how.policy }),
      });
      throw new DeniedError(answer.reason, this.detailsOf(answer, decision));
    }
    if (!this.stillMcpTurn(caller)) throw new DeniedError("The protected MCP turn ended during authorization");
  }

  private detailsOf(answer: Extract<Permit, { allowed: false }>, record: RecordId | undefined): DeniedDetails | undefined {
    if (answer.grant === undefined || answer.missing === undefined) return undefined;
    return { grant: answer.grant, missing: answer.missing, ...(record === undefined ? {} : { record }) };
  }

  issueToken(principal: Principal, opts?: { grant?: Grant; parent?: Caller }): Token {
    return this.issue(principal, opts ?? {});
  }

  private mcpTurnSessions() {
    return this.offersAt(MCP_TURN_SESSIONS, undefined).find((offer) => offer.plugin === "sessions")?.value;
  }

  mcpTurnFenceOf(sessionId: string): "protected" | "legacy" | undefined {
    const session = this.mcpTurnSessions()?.byId(sessionId);
    return session === undefined ? undefined : session.protected ? "protected" : "legacy";
  }

  beginMcpTurn(sessionId: string): McpTurn {
    const session = this.mcpTurnSessions()?.byId(sessionId);
    if (!session?.protected || session.ended || session.mark === "") {
      throw new DeniedError("The session is not open in protected MCP mode");
    }
    if (this.access.standing(this.callerOfPrincipal(principalOf("session", session.mark))).kind !== "limited") {
      throw new DeniedError("The protected session does not have an active grant");
    }
    const turn = Object.freeze({ sessionId: session.id, id: randomUUID() });
    this.mcpTurns.set(turn.sessionId, turn);
    return turn;
  }

  endMcpTurn(turn: McpTurn): boolean {
    if (this.mcpTurns.get(turn.sessionId)?.id !== turn.id) return false;
    return this.mcpTurns.delete(turn.sessionId);
  }

  private protectedMcpCaller(caller: Caller): boolean {
    const mark = caller.kind === "client" && caller.principal?.kind === "session" ? caller.principal.id : undefined;
    return mark !== undefined && (this.doors?.isProtectedMcpMark(mark) === true ||
      this.mcpTurnSessions()?.byMark(mark)?.protected === true);
  }

  private activeMcpTurn(connection: Connection, caller: Caller): McpTurn {
    if (caller.kind !== "client" || caller.principal?.kind !== "session" ||
        this.doors?.isCurrentMcpTransport(caller.principal.id, connection.mcpTransport) !== true) {
      throw new DeniedError("Protected MCP calls require a dedicated transport");
    }
    const session = this.mcpTurnSessions()?.byMark(caller.principal.id);
    if (!session?.protected || session.ended || session.mark !== caller.principal.id) {
      throw new DeniedError("This MCP transport no longer belongs to the protected session");
    }
    const turn = this.mcpTurns.get(session.id);
    if (turn === undefined) throw new DeniedError("No protected MCP turn is active");
    return turn;
  }

  private leaseMcpTurn(connection: Connection, caller: Caller): string {
    const turn = this.activeMcpTurn(connection, caller);
    const standing = this.access.standing(caller);
    if (standing.kind !== "limited") throw new DeniedError("No active grant for the protected MCP transport");
    const now = Date.now();
    const leases = connection.mcpTurnLeases;
    for (const [id, lease] of leases) {
      if (lease.expiresAt <= now || lease.turn.id !== turn.id) leases.delete(id);
    }
    if (leases.size >= MAX_MCP_TURN_LEASES) throw new DeniedError("Too many pending protected MCP calls");
    const key = randomUUID();
    leases.set(key, { turn, grant: standing.id, expiresAt: now + MCP_TURN_LEASE_TTL_MS });
    return key;
  }

  private pinnedMcpCaller(connection: Connection, caller: Caller, key: string | undefined, operation: string | undefined): Caller {
    if (!this.protectedMcpCaller(caller) && key === undefined && connection.mcpTransport === undefined) return caller;
    if (key === undefined || operation !== undefined || caller.kind !== "client") {
      throw new DeniedError("Protected MCP calls require a fresh turn lease and do not accept operation replay");
    }
    const lease = connection.mcpTurnLeases.get(key);
    connection.mcpTurnLeases.delete(key);
    const turn = this.activeMcpTurn(connection, caller);
    const standing = this.access.standing(caller);
    if (lease === undefined || lease.expiresAt <= Date.now() ||
        lease.turn.id !== turn.id || standing.kind !== "limited" || lease.grant !== standing.id) {
      throw new DeniedError("The protected MCP call expired or has already been used");
    }
    const pinned: Caller = Object.freeze({ ...caller, mcpTurn: turn });
    this.mcpTurnConnections.set(pinned, connection);
    return pinned;
  }

  private stillMcpTurn(caller: Caller): boolean {
    if (caller.kind !== "client" || caller.mcpTurn === undefined) return true;
    const connection = this.mcpTurnConnections.get(caller);
    const mark = caller.principal?.id;
    if (!connection?.isOpen || mark === undefined || !this.doors?.isCurrentMcpTransport(mark, connection.mcpTransport)) return false;
    const live = this.mcpTurnSessions()?.byId(caller.mcpTurn.sessionId);
    const standing = this.access.standing(caller);
    return live?.protected === true && !live.ended && live.mark === caller.principal?.id &&
      this.mcpTurns.get(live.id)?.id === caller.mcpTurn.id &&
      standing.kind === "limited" && standing.id === caller.grant;
  }

  /**
   * A principal held to its standing grant and to a live policy at once: the policy is computed for
   * each request, and a request goes through only when both let it through. Neither the grant nor
   * the policy is ever written by it.
   */
  scope(principal: Principal, policy: ScopePolicyFn): AccessScope {
    if (typeof policy !== "function") throw new TypeError("a scope policy is a function");
    const own: readonly ScopePolicyFn[] = [policy];
    const effective = async (): Promise<Grant> => {
      const caller = this.callerOfPrincipal(principal);
      const live = await this.liveStanding(caller, this.access.standing(caller), own);
      if (live === undefined || "failed" in live) throw new DeniedError(live === undefined ? "no live scope" : live.failed);
      return live.standing.kind === "limited" ? live.standing.grant : grant([]);
    };
    return {
      principal,
      call: <I, O, In = I>(target: ActionTarget<I, O, In>, input: NoInfer<In>, opts?: ScopeCallOptions): Promise<O> =>
        this.runAction(this.callerOfPrincipal(principal), target, input, true, opts?.reason, undefined, opts?.signal, own),
      visible: async () => visibleRules(await effective()),
      tools: async (): Promise<ScopedTool[]> => {
        const rights = await effective();
        const catalog = await this.describe();
        return catalog.actions
          .filter((entry) => !isInternalAction(entry) && canCallAction(rights, entry))
          .map((entry) => ({
            name: entry.name,
            tool: toolNameOf(entry.name),
            description: entry.description,
            effect: entry.effect,
            recovery: entry.recovery,
            ...(entry.plugin === undefined ? {} : { plugin: entry.plugin }),
            input: entry.input,
          }));
      },
    };
  }

  /**
   * Hold every call of a principal to a live policy for as long as the binding stands: a session or a
   * run turn cannot reach past it by a direct `niwa.call`, the session's MCP or a nested call made as it.
   */
  bindScope(principal: Principal, policy: ScopePolicyFn): () => void {
    return this.scopes.bind(principal, policy);
  }

  /** Declare a principal scoped: with no policy bound, every call it makes is denied. */
  requireScope(principal: Principal): () => void {
    return this.scopes.require(principal);
  }

  /**
   * The standing of a caller once the live policies that hold it are held to it: bound ones, and the
   * `extra` of a scope that makes the call. Undefined when nothing scopes the caller; a failure is
   * a denial.
   */
  private async liveStanding(
    caller: Caller,
    standing: Standing,
    extra?: readonly ScopePolicyFn[],
  ): Promise<{ readonly standing: Standing } | { readonly failed: string } | undefined> {
    const principal = caller.kind === "client" ? caller.principal : undefined;
    const bound = principal === undefined || !this.scopes.any ? undefined : this.scopes.of(principal);
    if (bound === undefined && extra === undefined) return undefined;
    if (standing.kind === "closed" || standing.kind === "off") return { standing };
    const verdict = await resolveScope([...(bound ?? []), ...(extra ?? [])], caller);
    if (verdict.kind === "failed") return { failed: verdict.reason };
    return { standing: scopedStanding(standing, verdict.grant, { irreversible: this.access.irreversible }) };
  }

  /**
   * A trigger is waited for, so something has to produce it: a handler of a filtered type whose
   * record type no installed plugin declares would wait forever, and the host says so before it
   * serves. A plain type is not checked: its records may come from a client or another host.
   */
  private requireProviders(
    excluding?: PluginName,
    tolerateConfigured?: (error: MissingProvider | MissingNeed | MissingReader) => boolean,
  ): void {
    const plugins = [...this.plugins].filter(([name]) => name !== excluding);
    const names = new Set(plugins.map(([name]) => String(name)));
    const actions = new Set([
      this.installer.name, this.uninstaller.name, this.rollbacker.name, this.releaseLister.name,
      ...this.readers.map((reader) => reader.name), ...this.accessActionList.map((entry) => entry.name),
      ...plugins.flatMap(([, entry]) => entry.actions.map((declared) => declared.name)),
    ]);
    // What a plugin offers is read by another: an offer to a reader that is not installed would be lost.
    for (const [name, entry] of plugins) {
      for (const { key } of entry.offers) {
        // The host reads the points that name it: no plugin has to be installed to read them.
        // Optional offer keys degrade gracefully when their reader plugin is not installed.
        if (key.reader !== HOST_READER && !key.optional && !names.has(key.reader)) {
          const error = new MissingReader(name, key.name, key.reader);
          if (tolerateConfigured?.(error) === true) continue;
          throw error;
        }
      }
    }
    const declared = new Set<string>();
    for (const [, entry] of plugins) for (const type of entry.types) declared.add(type.name);
    let catalog: Set<ActionName> | undefined;
    for (const [name, entry] of plugins) {
      for (const handler of entry.handlers) {
        for (const source of handler.sources) {
          if (source.trigger === undefined || declared.has(source.type.name) || CORE_TYPE_NAMES.has(source.type.name)) continue;
          const error = new MissingProvider(name, handler.name, source.type.name, source.trigger.provider ?? source.type.provider);
          if (tolerateConfigured?.(error) === true) continue;
          throw error;
        }
      }
      for (const needed of entry.needs.actions) {
        const action = actionName(needed);
        if (actions.has(action)) continue;
        // At startup and during install or removal, use the catalog of the plugin set being checked.
        catalog ??= new Set(this.catalogued()
          .filter(({ installed }) => installed.source.name !== excluding)
          .map(({ action }) => action.name));
        if (!catalog.has(action)) {
          const error = new MissingNeed(name, "action", needed);
          if (tolerateConfigured?.(error) === true) continue;
          throw error;
        }
      }
      for (const needed of entry.needs.types) {
        if (!declared.has(needed) && !CORE_TYPE_NAMES.has(needed)) {
          const error = new MissingNeed(name, "type", needed);
          if (tolerateConfigured?.(error) === true) continue;
          throw error;
        }
      }
      // What a handler needs from another plugin is checked for every handler, filtered or not.
      for (const handler of entry.handlers) {
        for (const needed of handler.requires) {
          if (declared.has(needed.name) || CORE_TYPE_NAMES.has(needed.name)) continue;
          const error = new MissingProvider(name, handler.name, needed.name, needed.provider, "needs");
          if (tolerateConfigured?.(error) === true) continue;
          throw error;
        }
      }
    }
  }

  // --- reactive subscriptions ------------------------------------------------

  /** Look for new work, once after the current step of the event loop. */
  private requestPump(): void {
    // close() discards the in-flight delivery map before draining services. Let already
    // running handlers finish, but never start a second delivery from the old cursor.
    if (this.closed || this.pumpQueued || this.journal === undefined) return;
    this.pumpQueued = true;
    queueMicrotask(() => {
      this.pumpQueued = false;
      const journal = this.journal;
      if (this.closed || journal === undefined) return;
      try {
        this.pump(journal);
      } catch (error) {
        this.fail("subscription pump", error);
      }
    });
  }

  /**
   * Deliver new records to every reactive subscription in ascending `seq` order.
   *
   * Each subscription tracks a persisted cursor in `subscription_cursors` that advances only
   * after the handler finishes (or skips a non-matching / self-caused record). On boot, missed
   * records after the persisted cursor are caught up automatically.
   */
  private pump(journal: SqliteJournalHandle): void {
    this.readSubscribers(journal);
    for (const [id, entry] of this.handlers) {
      const rt = this.runtimeOf(journal, id, entry);
      if (entry.until !== undefined && rt.cursor >= entry.until) continue;
      const concurrency = entry.subscribing.concurrency;
      for (const record of journal.query({ types: entry.types, from: rt.cursor })) {
        if (entry.until !== undefined && record.seq > entry.until) break;
        if (rt.running.has(record.seq) || rt.done.has(record.seq)) continue;
        if (record.type === CORE_TYPES.subscriptionPosition || record.type === CORE_TYPES.handlerFailed) {
          rt.done.add(record.seq);
          continue;
        }
        if (this.passOver(journal, id, entry, record)) {
          rt.done.add(record.seq);
          continue;
        }
        let parsed: unknown;
        try {
          parsed = this.parseFor(entry, record);
        } catch (error) {
          this.recordHandlerFailure(id, record, error);
          rt.done.add(record.seq);
          continue;
        }
        let key: SubscriptionKey | undefined;
        if (typeof concurrency === "number") {
          if (rt.running.size >= concurrency) break;
        } else {
          try {
            const selected: unknown = concurrency.by(parsed);
            if (typeof selected !== "string" && !(typeof selected === "number" && Number.isFinite(selected))) {
              if (selected instanceof Promise) void selected.catch(() => {});
              throw new TypeError("concurrency.by must return a string or a finite number synchronously");
            }
            key = selected;
          } catch (error) {
            this.recordHandlerFailure(id, record, error);
            rt.done.add(record.seq);
            continue;
          }
          if (rt.activeKeys.has(key)) continue;
        }
        rt.running.set(record.seq, key);
        if (key !== undefined) rt.activeKeys.add(key);
        void this.dispatchHandler(id, entry, rt, record, parsed, key);
      }
      this.advanceCursor(journal, id, rt, entry);
    }
  }

  /** Advance and persist the contiguous cursor of a subscription past all completed/skipped records. */
  private advanceCursor(journal: SqliteJournalHandle, id: HandlerId, rt: SubscriptionRuntime, entry: Served): void {
    if (rt.done.size === 0) return;
    let minRunning = Number.POSITIVE_INFINITY;
    for (const activeSeq of rt.running.keys()) {
      if (activeSeq < minRunning) minRunning = activeSeq;
    }
    let advanced = rt.cursor;
    for (const record of journal.query({ types: entry.types, from: rt.cursor })) {
      if (entry.until !== undefined && record.seq > entry.until) break;
      if (record.seq >= minRunning) break;
      if (!rt.done.has(record.seq)) break;
      rt.done.delete(record.seq);
      advanced = record.seq;
    }
    if (advanced > rt.cursor) {
      rt.cursor = advanced;
      journal.setSubscriptionCursor(id, advanced);
    }
  }

  /** Parse record payload according to a subscription's declared source schema(s). */
  private parseFor(entry: Served, record: StoredRecord): unknown {
    if (entry.sources === undefined) return record.data;
    if (!entry.multi) return entry.sources[0]!.type.schema.parse(record.data);
    const source = entry.sources.find((src) => selectsType({ types: [src.type.name] }, record.type));
    if (source === undefined) return { type: record.type, data: record.data };
    return { type: record.type, data: source.type.schema.parse(record.data) };
  }

  /** Run a reactive handler for one record and advance the cursor once it settles. */
  private async dispatchHandler(
    id: HandlerId,
    entry: Served,
    rt: SubscriptionRuntime,
    record: StoredRecord,
    data: unknown,
    key: SubscriptionKey | undefined,
  ): Promise<void> {
    let keepCursor = false;
    try {
      const ctx = this.makeHandlerContext(id, entry.owner, record);
      await entry.handler(data, ctx, record);
    } catch (error) {
      if (this.journal === undefined) {
        keepCursor = true;
      } else if (error instanceof LostOwnership) {
        keepCursor = true;
        this.fail(`running ${id} on ${record.id}`, error);
      } else {
        this.recordHandlerFailure(id, record, error);
      }
    } finally {
      rt.running.delete(record.seq);
      if (key !== undefined) rt.activeKeys.delete(key);
      if (!keepCursor && this.journal !== undefined) {
        rt.done.add(record.seq);
        try {
          this.advanceCursor(this.journal, id, rt, entry);
        } catch (error) {
          this.fail(`advancing cursor of ${id}`, error);
        }
        this.requestPump();
      }
    }
  }

  /** Record a handler failure in the journal and log it without crashing or looping. */
  private recordHandlerFailure(id: HandlerId, record: StoredRecord, error: unknown): void {
    const message = errorMessage(error);
    console.error(`niwa: handler ${id} failed on ${record.id} (seq ${String(record.seq)}): ${message}`);
    if (this.journal === undefined) return;
    try {
      this.append([
        {
          id: newRecordId("hf"),
          stream: streamId(`handler:${id}`),
          type: CORE_TYPES.handlerFailed,
          schema: 1,
          data: { handler: id, record: record.id, seq: record.seq, error: message },
          actor: { kind: "host" },
          cause: record.id,
          root: record.root,
        },
      ]);
    } catch (writeError) {
      this.fail(`recording failure of ${id}`, writeError);
    }
  }

  /** Build the direct reactive `HandlerContext` for one record delivery. */
  private makeHandlerContext(id: HandlerId, owner: PluginName, record: StoredRecord): HandlerContext {
    const actor: Caller = { kind: "handler", handler: id };
    const causal = { cause: record.id, root: record.root };
    let emitOrdinal = 0;
    let batchOrdinal = 0;
    const callOrdinals = new Map<string, number>();

    const writeHandlerEntries = (
      entries: readonly { type: RecordType<any>; data: unknown; opts?: EmitOptions }[],
      batch?: RecordId,
    ): StoredRecord[] => {
      const writes: AppendEntry[] = entries.map(({ type, data, opts }) => {
        const declared = this.declaredType(type.name);
        if (declared === undefined) throw new UnknownType(type.name);
        if (declared.providerOnly !== undefined && declared.providerOnly !== owner) {
          throw new DeniedError(`only "${declared.providerOnly}" may emit "${type.name}"`);
        }
        this.permitEmit(actor, type.name);
        const parsed = declared.schema.safeParse(data);
        if (!parsed.success) throw new ValidationError(`the data of "${type.name}" is not valid`, parsed.error.issues);
        const recId = opts?.id === undefined ? newRecordId("he") : recordId(opts.id);
        return {
          record: {
            id: recId,
            stream: streamId(`handler:${id}`),
            type: type.name,
            schema: declared.version,
            data: parsed.data,
            actor: declared.providerOnly === undefined ? actor : { ...actor, issuedBy: declared.providerOnly },
            cause: record.id,
            root: record.root,
          },
          ...(opts?.links === undefined ? {} : { links: opts.links }),
        };
      });
      return this.appendAll(writes, batch);
    };

    const handlerEmitSync: ActionEmitSync = {
      emit: (type, data) => {
        emitOrdinal += 1;
        return writeHandlerEntries([{ type, data }])[0]!;
      },
      emitAll: (entries) => {
        batchOrdinal += 1;
        return writeHandlerEntries(entries, recordId(`hb:${id}:${record.id}:${String(batchOrdinal)}`));
      },
      snapshot: () => ({ emitOrdinal, batchOrdinal }),
      restore: (saved) => {
        const state = saved as { emitOrdinal: number; batchOrdinal: number };
        emitOrdinal = state.emitOrdinal;
        batchOrdinal = state.batchOrdinal;
      },
    };

    const callDirect = async <I, O, In = I>(
      target: ActionTarget<I, O, In>,
      input: NoInfer<In>,
      opts?: HandlerCallOptions,
    ): Promise<OutsideCall<O>> => {
      const caller = opts?.as === undefined ? actor : this.callerOfPrincipal(opts.as);
      const targetName = typeof target === "string" ? target : String(target.name);
      const ordinal = (callOrdinals.get(targetName) ?? 0) + 1;
      callOrdinals.set(targetName, ordinal);
      const made: MadeUnder = {
        operation: opts?.operationId ?? (`${id}:${record.id}:${targetName}:${String(ordinal)}` as OperationId),
        actor,
        began: () => {},
      };
      return this.outsideCall<I, O, In>(
        caller,
        target,
        input,
        false,
        opts?.reason,
        made,
        opts?.signal,
        causal,
        opts?.as !== undefined,
      );
    };

    return {
      record,
      handler: id,
      now: () => timestamp(this.clock.now()),
      db: this.makeActionDb(handlerEmitSync),
      emit: async (type, data, opts) => writeHandlerEntries([{ type, data, opts }])[0]!,
      emitAll: async (entries) => writeHandlerEntries(entries),
      call: async <I, O, In = I>(target: ActionTarget<I, O, In>, input: NoInfer<In>, opts?: HandlerCallOptions): Promise<O> => {
        const result = await callDirect(target, input, opts);
        switch (result.kind) {
          case "completed":
            return result.value;
          case "unknown-action":
            throw new UnknownAction(result.action);
          case "denied":
            throw new DeniedError(result.reason, result.denied);
          case "invalid-input":
          case "invalid-output":
            throw new ValidationError(result.message, result.issues);
        }
      },
      outcome: async <I, O, In = I>(
        target: ActionTarget<I, O, In>,
        input: NoInfer<In>,
        opts?: HandlerCallOptions,
      ): Promise<Outcome<O>> => {
        let result: OutsideCall<O>;
        try {
          result = await callDirect(target, input, opts);
        } catch (error) {
          if (error instanceof CatchableError) throw error;
          return {
            status: "failed",
            error: error instanceof Error ? error.message : String(error),
            effectPossible: effectPossibleAfter(error),
          };
        }
        switch (result.kind) {
          case "completed":
            return { status: "completed", value: result.value };
          case "denied":
            return { status: "denied", reason: result.reason };
          case "unknown-action":
            return { status: "failed", error: new UnknownAction(result.action).message, effectPossible: false };
          case "invalid-input":
            return { status: "failed", error: result.message, effectPossible: false };
          case "invalid-output":
            return { status: "failed", error: result.message, effectPossible: true };
        }
      },
    };
  }

  /** Whether a subscription passes over a record (schema version mismatch, filter mismatch, or own-chain reentry). */
  private passOver(
    journal: Journal,
    id: HandlerId,
    entry: Served,
    record: StoredRecord,
  ): boolean {
    if (entry.sources !== undefined) {
      const matched = entry.sources.some(
        (src, idx) =>
          src.type.version === record.schema &&
          entry.selectors[idx] !== undefined &&
          matchesQuery(entry.selectors[idx]!, record),
      );
      if (!matched) return true;
    } else if (!entry.selectors.some((one) => matchesQuery(one, record))) {
      return true;
    }
    const chain = this.ownChain(journal, id, record);
    if (chain.length > entry.subscribing.depth) {
      if (entry.subscribing.depth > 0) {
        console.error(
          `niwa: ${id} is not woken by ${record.id}: its own handlers caused it ${String(chain.length)} times, past its depth ${String(entry.subscribing.depth)} (${chain.join(" <- ")})`,
        );
      }
      return true;
    }
    return false;
  }

  /** The records on a record's chain of causes written by this subscription's own handler. */
  private ownChain(journal: Journal, id: HandlerId, record: StoredRecord): RecordId[] {
    const own: RecordId[] = [];
    for (let row: StoredRecord | undefined = record; row !== undefined; row = row.cause === null ? undefined : journal.get(row.cause)) {
      if (row.actor.kind === "handler" && row.actor.handler === id) own.push(row.id);
    }
    return own;
  }

  /** Initialize persisted cursors for any newly installed subscriptions. */
  private placeSubscriptions(journal: SqliteJournalHandle): void {
    this.readSubscribers(journal);
    for (const [id, entry] of this.handlers) {
      this.runtimeOf(journal, id, entry);
    }
  }

  /** Dynamic subscriptions read from plugins via `api.subscribers`. */
  private readSubscribers(journal: SqliteJournalHandle): void {
    for (const id of this.dynamic) this.handlers.delete(id);
    this.dynamic.clear();
    for (const [name, installed] of this.plugins) {
      for (const read of installed.subscribers) {
        let found: readonly Subscriber[];
        try {
          found = read();
        } catch (error) {
          this.fail(`reading the subscribers of "${name}"`, error);
          continue;
        }
        for (const one of found) {
          if (one.id.includes("/")) {
            this.fail(`reading the subscribers of "${name}"`, new TypeError(`a subscriber's id has no "/": "${one.id}"`));
            continue;
          }
          const id = handlerIdOf(`${name}/${one.id}`);
          if (this.handlers.has(id)) continue;
          let subscribing: Subscribing;
          let selectors: Selector[];
          try {
            subscribing = subscribingOf(`plugin "${name}", subscriber "${one.id}"`, {
              ...(one.concurrency === undefined ? {} : { concurrency: one.concurrency }),
            });
            selectors = one.queries.map((query) => {
              if ((query as RecordQuery).from !== undefined) throw new TypeError("a query of a subscriber has no position: the subscriber has its own");
              const { types, filter, stream } = resolveQuery(query);
              return { ...(types === undefined ? {} : { types }), ...(filter === undefined ? {} : { filter }), ...(stream === undefined ? {} : { stream }) };
            });
          } catch (error) {
            this.fail(`reading the subscribers of "${name}"`, new TypeError(`subscriber "${one.id}": ${error instanceof Error ? error.message : String(error)}`));
            continue;
          }
          this.handlers.set(id, {
            owner: name,
            types: selectors.some((query) => query.types === undefined || query.types.length === 0) ? [] : [...new Set(selectors.flatMap((query) => query.types ?? []))],
            selectors,
            sources: undefined,
            multi: false,
            handler: one.handler,
            subscribing: { ...subscribing, from: seq(one.from) },
            ...(one.until === undefined ? {} : { until: seq(one.until) }),
          });
          this.dynamic.add(id);
        }
      }
    }
    void journal;
  }

  /** Get or initialize the durable-cursor runtime state of a subscription. */
  private runtimeOf(journal: SqliteJournalHandle, id: HandlerId, entry: Served): SubscriptionRuntime {
    const existing = this.subscriptions.get(id);
    if (existing !== undefined) return existing;
    let cursor = journal.getSubscriptionCursor(id);
    if (cursor === undefined) {
      const { from } = entry.subscribing;
      cursor = typeof from === "number" ? from : from === "start" ? seq(0) : journal.last();
      journal.setSubscriptionCursor(id, cursor);
    }
    const created: SubscriptionRuntime = {
      cursor,
      running: new Map(),
      done: new Set(),
      activeKeys: new Set(),
    };
    this.subscriptions.set(id, created);
    return created;
  }

  /** A failure nobody is waiting for: the journal was taken over, or it is told to the operator. */
  private fail(what: string, error: unknown): void {
    if (error instanceof LostOwnership) {
      // The journal was taken over: this host is no longer the writer and writes nothing more.
      console.error(`niwa: ${error.name}: lost the journal of ${this.home}: ${error.message}; this host stops`);
      void this.close();
    } else if (this.journal !== undefined) {
      console.error(`niwa: ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // --- writing ---------------------------------------------------------------

  /** Commit the records, then publish them. */
  private append(records: NewRecord[]): StoredRecord[] {
    return this.appendAll(records.map((record) => ({ record })));
  }

  /** Commit the records with their links, then publish them (or defer until outer db transaction commits). */
  private appendAll(entries: AppendEntry[], batch?: RecordId): StoredRecord[] {
    let committed: StoredRecord[];
    try {
      committed = this.requireJournal().appendAll(entries, batch);
    } catch (error) {
      if (error instanceof RecordRefused && error.newlyRecorded) {
        if (this.txStack.length > 0) this.txStack.at(-1)!.committed.push(error.audit);
        else this.publish([error.audit]);
      }
      throw error;
    }
    if (this.txStack.length > 0) {
      this.txStack.at(-1)!.committed.push(...committed);
      return committed;
    }
    // What a record of access says takes effect before anything that watches the journal reacts.
    for (const row of committed) if (ACCESS_TYPES.has(row.type)) this.doors?.fold(row);
    this.publish(committed);
    return committed;
  }

  /** Execute a synchronous plugin Drizzle + SQLite transaction with atomic transactional emit. */
  private runPluginTransaction<T>(
    owner: Installed,
    fn: (tx: PluginDbTransaction) => T & SyncResult<T>,
  ): T {
    return this.runDbTransaction(
      (type, data, opts) => {
        const declared = this.declaredType(type.name);
        if (
          this.plugins.get(owner.source.name) !== owner ||
          declared === undefined ||
          !owner.types.some((own) => own.name === declared.name)
        ) {
          throw new UnknownType(type.name);
        }
        return this.appendAll([this.externalEntry({ kind: "host" }, type.name, data, opts)])[0]!;
      },
      (entries) => {
        if (this.plugins.get(owner.source.name) !== owner) {
          throw new Error(`plugin "${owner.source.name}" is not installed`);
        }
        return this.writeOwned(owner.types, entries);
      },
      (nested) => this.runPluginTransaction(owner, nested),
      fn,
    );
  }

  /** Build an action-scoped `ctx.db` handle whose `tx.emit` preserves caller attribution and placement. */
  private makeActionDb(emit: ActionEmitSync): ActionDb {
    const self = this;
    return {
      get client(): DrizzleDb {
        return self.requireJournal().drizzle;
      },
      get drizzle(): DrizzleDb {
        return self.requireJournal().drizzle;
      },
      get sqlite(): Database {
        return self.requireJournal().sqlite;
      },
      get open(): boolean {
        return self.journal !== undefined;
      },
      transaction: <T>(fn: (tx: ActionDbTransaction) => T & SyncResult<T>): T =>
        self.runActionTransaction(emit, fn),
    };
  }

  /** Execute a synchronous action Drizzle + SQLite transaction preserving caller attribution and causal placement. */
  private runActionTransaction<T>(
    emit: ActionEmitSync,
    fn: (tx: ActionDbTransaction) => T & SyncResult<T>,
  ): T {
    const journal = this.requireJournal();
    const frame = { committed: [] as StoredRecord[] };
    const saved = emit.snapshot();
    let active = true;
    const assertActive = (): void => {
      if (!active) throw new Error("cannot emit on a finished database transaction");
    };
    const tx = Object.create(journal.drizzle, {
      client: { value: journal.drizzle, enumerable: true },
      sqlite: { value: journal.sqlite, enumerable: true },
      emit: {
        value: <R>(type: RecordType<R>, data: R): StoredRecord => {
          assertActive();
          return emit.emit(type, data);
        },
        enumerable: true,
      },
      emitAll: {
        value: <const R extends readonly AnyType[]>(entries: EmitBatch<R>): StoredRecord[] => {
          assertActive();
          return emit.emitAll(entries);
        },
        enumerable: true,
      },
      transaction: {
        value: <U>(inner: (innerTx: ActionDbTransaction) => U & SyncResult<U>): U => {
          assertActive();
          return this.runActionTransaction(emit, inner);
        },
        enumerable: true,
      },
    }) as ActionDbTransaction;

    this.txStack.push(frame);
    let result: T;
    try {
      result = journal.runInTransaction(() => fn(tx));
    } catch (error) {
      active = false;
      this.txStack.pop();
      emit.restore(saved);
      throw error;
    }
    active = false;
    this.txStack.pop();

    if (this.txStack.length > 0) {
      this.txStack.at(-1)!.committed.push(...frame.committed);
    } else if (frame.committed.length > 0) {
      for (const row of frame.committed) if (ACCESS_TYPES.has(row.type)) this.doors?.fold(row);
      this.publish(frame.committed);
    }
    return result;
  }

  /** Execute a synchronous host Drizzle + SQLite transaction with atomic transactional emit. */
  private runHostTransaction<T>(fn: (tx: HostDbTransaction) => T & SyncResult<T>): T {
    return this.runDbTransaction(
      (type, data, opts) => this.appendAll([this.externalEntry({ kind: "host" }, type.name, data, opts)])[0]!,
      (entries) =>
        this.appendAll(
          entries.map(({ type, data, opts }) => this.externalEntry({ kind: "host" }, type.name, data, opts)),
        ),
      (nested) => this.runHostTransaction(nested),
      fn,
    );
  }

  private runDbTransaction<Tx extends PluginDbTransaction | HostDbTransaction, T>(
    emitOne: <R>(type: RecordType<R>, data: R, opts?: EmitOptions) => StoredRecord,
    emitBatch: <const R extends readonly AnyType[]>(entries: EmitBatch<R, EmitOptions>) => StoredRecord[],
    nested: <U>(fn: (tx: Tx) => U & SyncResult<U>) => U,
    fn: (tx: Tx) => T & SyncResult<T>,
  ): T {
    const journal = this.requireJournal();
    const frame = { committed: [] as StoredRecord[] };
    let active = true;
    const assertActive = (): void => {
      if (!active) throw new Error("cannot emit on a finished database transaction");
    };
    const tx = Object.create(journal.drizzle, {
      client: { value: journal.drizzle, enumerable: true },
      sqlite: { value: journal.sqlite, enumerable: true },
      emit: {
        value: <R>(type: RecordType<R>, data: R, opts?: EmitOptions): StoredRecord => {
          assertActive();
          return emitOne(type, data, opts);
        },
        enumerable: true,
      },
      emitAll: {
        value: <const R extends readonly AnyType[]>(entries: EmitBatch<R, EmitOptions>): StoredRecord[] => {
          assertActive();
          return emitBatch(entries);
        },
        enumerable: true,
      },
      transaction: {
        value: <U>(inner: (innerTx: Tx) => U & SyncResult<U>): U => {
          assertActive();
          return nested(inner);
        },
        enumerable: true,
      },
    }) as Tx;

    this.txStack.push(frame);
    let result: T;
    try {
      result = journal.runInTransaction(() => fn(tx));
    } catch (error) {
      active = false;
      this.txStack.pop();
      throw error;
    }
    active = false;
    this.txStack.pop();

    if (this.txStack.length > 0) {
      this.txStack.at(-1)!.committed.push(...frame.committed);
    } else if (frame.committed.length > 0) {
      for (const row of frame.committed) if (ACCESS_TYPES.has(row.type)) this.doors?.fold(row);
      this.publish(frame.committed);
    }
    return result;
  }

  /** Snapshot of synchronous `api.onCommit` observers across currently installed plugins. */
  private commitListenersSnapshot(): Array<(records: readonly StoredRecord[]) => void> {
    const listeners: Array<(records: readonly StoredRecord[]) => void> = [];
    for (const installed of this.plugins.values()) {
      for (const fn of installed.commitListeners) listeners.push(fn);
    }
    return listeners;
  }

  /**
   * Hand committed records to the observers, and wake the work that waits for them.
   *
   * Publication is strictly FIFO and non-re-entrant: if a synchronous `onCommit` listener
   * commits follow-up records of its own, those queue behind the current batch so feeds and
   * later listeners always observe commits in monotonic journal sequence order.
   */
  private publish(records: StoredRecord[]): void {
    if (records.length === 0) return;
    this.publishQueue.push(records);
    if (this.publishing) return;
    this.publishing = true;
    try {
      while (this.publishQueue.length > 0) {
        const batch = this.publishQueue.shift()!;
        for (const wake of [...this.commitWaiters]) wake();
        for (const feed of this.feeds) {
          for (const record of batch) feed.push(record);
        }
        let needPump = false;
        for (const listener of this.commitListenersSnapshot()) {
          try {
            listener(batch);
          } catch (error) {
            this.fail("commit listener", error);
          }
        }
        for (const record of batch) {
          if (CORE_TYPE_NAMES.has(record.type)) {
            // A closed grant is the one core record that plugins react to: they stop what it covered.
            if (record.type === CORE_TYPES.accessClosed) needPump = true;
            continue;
          }
          needPump = true;
        }
        if (needPump) this.requestPump();
      }
    } finally {
      this.publishing = false;
    }
  }

  // --- the public API --------------------------------------------------------

  async emit<T>(type: RecordType<T>, data: T, opts?: EmitOptions): Promise<StoredRecord> {
    return this.write({ kind: "host" }, type.name, data, opts);
  }

  async emitAll<const T extends readonly AnyType[]>(entries: EmitBatch<T, EmitOptions>): Promise<StoredRecord[]> {
    return this.appendAll(entries.map(({type, data, opts}) => this.externalEntry({kind: "host"}, type.name, data, opts)));
  }

  async trace(id: RecordId): Promise<TracedRecord[]> {
    return trace(this.requireJournal(), id);
  }

  async causes(id: RecordId): Promise<StoredRecord[]> {
    return causes(this.requireJournal(), id);
  }

  async call<I, O, In = I>(target: ActionTarget<I, O, In>, input: NoInfer<In>, opts?: CallOptions): Promise<O> {
    return this.runAction({ kind: "host" }, target, input, false, opts?.reason, undefined, opts?.signal);
  }

  readonly records = {
    // The host reads its own journal: nothing stands between the call and the subscription, so it is ready as made.
    since: (query?: RecordQuery<any>): RecordFeed => Object.assign(this.subscribe(resolveQuery(query)), { ready: Promise.resolve() }),
    read: async (query?: RecordReadQuery<any>): Promise<StoredRecord[]> => this.readHistory(resolveQuery(query), query?.limit),
  };

  /**
   * The history that answers a query, read once.
   *
   * The read is a plain question to the journal: the records that are committed now, in commit
   * order, and nothing that comes later. It ends by itself, so a reader never has to guess when
   * the history is read.
   */
  private readHistory(query: ResolvedQuery, limit?: number): StoredRecord[] {
    const journal = this.requireJournal();
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new TypeError(`the limit of a read must be a positive integer, got ${String(limit)}`);
    }
    return journal.query(query, limit);
  }

  /**
   * History after a position, then the live records, with no gap and no duplicate. The feed is
   * registered in the same step that reads the history, so nothing is committed in between.
   */
  private async *subscribe(
    query: ResolvedQuery,
    owner?: Set<Feed>,
  ): AsyncGenerator<StoredRecord, void, undefined> {
    const journal = this.requireJournal();
    const feed = new Feed(query);
    this.feeds.add(feed);
    owner?.add(feed);
    try {
      let cursor = query.from ?? seq(0);
      for (const record of journal.query(query)) {
        cursor = record.seq;
        yield record;
      }
      yield* feed.iterate(cursor);
    } finally {
      this.feeds.delete(feed);
      owner?.delete(feed);
    }
  }

  /** What niwa is: the actions and record types the loaded plugins declared, with optional filters. */
  async describe(): Promise<Description>;
  async describe(opts: DescribeOptions & { readonly parts?: undefined }): Promise<Description>;
  async describe(opts?: DescribeOptions): Promise<PartialDescription>;
  async describe(opts?: DescribeOptions): Promise<Description | PartialDescription> {
    return this.buildDescription(undefined, opts);
  }

  /** Lightweight caller-scoped wire `describe` sharing cached action/type schemas and skipping unrequested parts. */
  private async describeFor(caller: Caller, opts?: DescribeOptions, standingOnly = false): Promise<Description | PartialDescription> {
    const described = await this.buildDescription(caller, opts);
    if (standingOnly) return described;
    // A principal bound to a live policy sees only the actions that grant and policy both let it call on
    // at least one target; a policy that cannot be had shows none.
    const live = this.scopes.any ? await this.liveStanding(caller, this.access.standing(caller)) : undefined;
    if (live === undefined) return described;
    const rights: Grant | "unlimited" = "failed" in live ? grant([]) : live.standing.kind === "limited" ? live.standing.grant : grant([]);
    const actions = described.actions.filter((entry) => canCallAction(rights, entry));
    const kept = new Set(actions.map((entry) => entry.plugin));
    return {
      ...described,
      actions,
      ...(described.plugins === undefined ? {} : { plugins: described.plugins.filter((entry) => kept.has(entry.name)) }),
    } as Description | PartialDescription;
  }

  private async buildDescription(
    caller: Caller | undefined,
    opts?: DescribeOptions,
  ): Promise<Description | PartialDescription> {
    const catalogEntries = this.catalogActionEntries();
    const isTargeted =
      opts !== undefined &&
      (opts.action !== undefined || opts.plugin !== undefined || opts.parts !== undefined);

    if (!isTargeted) {
      const catalog = catalogEntries.map((entry) => entry.action);
      let full: Description;
      const cached = this.describedFull;
      if (cached !== undefined && sameReferences(cached.catalog, catalog)) {
        full = cached.description;
      } else {
        let base = this.describedBase;
        if (base === undefined) {
          base = {
            actions: [...this.actions.values()].map((entry) =>
              this.describeOneAction(entry, this.actionOwners.get(entry.name) ?? HOST_PLUGIN_NAME),
            ),
            types: [...this.types.values()].map((type) => this.describeOneRecordType(type)),
          };
          this.describedBase = base;
        }
        const actions =
          catalogEntries.length === 0
            ? [...base.actions]
            : [...base.actions, ...catalogEntries.map((entry) => this.describeOneAction(entry.action, entry.plugin))];
        const plugins = this.visiblePlugins(undefined, actions);
        full = {
          actions,
          types: [...base.types],
          plugins,
          digest: this.catalogDigest(catalogEntries),
        };
        this.describedFull = { catalog, description: full };
      }
      if (caller === undefined) return full;
      const rights = this.doors === undefined ? "unlimited" : this.access.rightsOf(caller);
      if (rights === "unlimited") return full;
      return {
        actions: full.actions,
        types: full.types,
        plugins: this.visiblePlugins(caller, full.actions),
        digest: full.digest,
      };
    }

    const includeInput = opts.parts === undefined || opts.parts.includes("input");
    const includeOutput = opts.parts === undefined || opts.parts.includes("output");
    const includeRecords = opts.parts === undefined || opts.parts.includes("records");

    let selected: Array<{ readonly action: AnyAction; readonly plugin: PluginName }>;
    if (opts.action !== undefined) {
      const found = this.lookupOwnedAction(opts.action, catalogEntries);
      selected =
        found !== undefined && (opts.plugin === undefined || found.plugin === opts.plugin) ? [found] : [];
    } else if (opts.plugin !== undefined) {
      selected = [];
      for (const entry of this.actions.values()) {
        const owner = this.actionOwners.get(entry.name) ?? HOST_PLUGIN_NAME;
        if (owner === opts.plugin) selected.push({ action: entry, plugin: owner });
      }
      for (const entry of catalogEntries) {
        if (entry.plugin === opts.plugin) selected.push(entry);
      }
    } else {
      selected = [
        ...[...this.actions.values()].map((entry) => ({
          action: entry,
          plugin: this.actionOwners.get(entry.name) ?? HOST_PLUGIN_NAME,
        })),
        ...catalogEntries,
      ];
    }

    const actions = selected.map(({ action: entry, plugin }) =>
      this.describeActionWithParts(entry, plugin, includeInput, includeOutput),
    );

    let types: RecordDescription[];
    if (!includeRecords) {
      types = [];
    } else if (opts.plugin !== undefined) {
      types = [...this.types.values()]
        .filter((type) => this.typeOwners.get(type.name) === opts.plugin)
        .map((type) => this.describeOneRecordType(type));
    } else if (this.describedBase !== undefined) {
      types = [...this.describedBase.types];
    } else {
      types = [...this.types.values()].map((type) => this.describeOneRecordType(type));
    }

    const plugins = this.visiblePlugins(caller, actions);
    const digest = this.catalogDigest(catalogEntries);
    return {
      actions,
      types,
      plugins,
      digest,
    };
  }

  readonly live = {
    send: async (channel: string, frame: LiveFrame): Promise<void> => {
      this.liveBus.send(channelName(channel), frameFor(channel, frame));
    },
    subscribe: (channel: string): LiveSubscription => this.liveBus.subscribe(channelName(channel)).iterate(),
  };

  /**
   * Write an external input: it starts its own chain.
   *
   * With an explicit id the write is idempotent: the same id with the same content returns the
   * record that is already committed, and the same id with different content is an integrity
   * error that writes nothing. Only a declared type is written: the core's own are not.
   */
  private async write(
    caller: NewRecord["actor"],
    name: RecordTypeName,
    data: unknown,
    opts?: EmitOptions,
  ): Promise<StoredRecord> {
    return this.appendAll([this.externalEntry(caller, name, data, opts)])[0]!;
  }

  private writeOwned(own: readonly AnyType[], entries: EmitBatch<readonly AnyType[], EmitOptions>): StoredRecord[] {
    return this.appendAll(entries.map(({type, data, opts}) => {
      const declared = this.declaredType(type.name);
      if (declared === undefined || !own.some(entry => entry.name === declared.name)) throw new UnknownType(type.name);
      return this.externalEntry({ kind: "host" }, type.name, data, opts);
    }));
  }

  private externalEntry(caller: NewRecord["actor"], name: RecordTypeName, data: unknown, opts?: EmitOptions): AppendEntry {
    const declared = this.declaredType(name);
    if (declared === undefined) throw new UnknownType(name);
    const parsed = declared.schema.safeParse(data);
    if (!parsed.success) {
      throw new ValidationError(`the data of "${name}" is not valid`, parsed.error.issues);
    }
    const id = opts?.id === undefined ? newRecordId("rec") : recordId(opts.id);
    return {
      record: {id, stream: streamId(`input:${name}`), type: name, schema: declared.version,
        data: parsed.data, actor: caller, cause: null, root: id},
      links: opts?.links,
    };
  }

  /**
   * The action of this host under this name, when there is one.
   *
   * A name nobody serves is nothing: the caller is told so instead of being given an action
   * that is not there.
   */
  private resolveActionByName(name: string): AnyAction | undefined {
    try {
      return this.actionOf(actionName(name));
    } catch {
      return undefined; // not a valid name: no such action
    }
  }

  /**
   * Write a record on behalf of a call.
   *
   * The record is written under the stream of the caller: a handler's write belongs to the
   * invocation it runs in, and a call outside an invocation starts a chain of its own. The
   * schema of the type is the one that was declared, so the data is checked before it is kept.
   */
  private emitAs(
    action: ActionName, caller: Caller,
    entries: readonly { type: AnyType; data: unknown; place: Placement }[], batch?: RecordId, terminalClaimOf?: OperationId,
  ): StoredRecord[] {
    const owned = this.typesOfAction(action);
    return this.appendAll(entries.map(({type, data, place}) => {
      const declared = this.declaredType(type.name);
      if (declared === undefined || !owned?.has(declared.name)) throw new UnknownType(type.name);
      const parsed = declared.schema.safeParse(data);
      if (!parsed.success) throw new ValidationError(`the data of "${type.name}" is not valid`, parsed.error.issues);
      const actor = declared.providerOnly === undefined ? caller : { ...caller, issuedBy: declared.providerOnly };
      return { record: { ...place, type: type.name, schema: declared.version, data: parsed.data, actor }, terminalClaimOf };
    }), batch);
  }

  /** Call an action outside any invocation: not a step, not journaled. */
  private async runAction<I, O, In = I>(
    caller: Caller,
    target: ActionTarget<I, O, In>,
    input: NoInfer<In>,
    atDoor = false,
    reason?: string,
    made?: MadeUnder,
    signal?: AbortSignal,
    scope?: readonly ScopePolicyFn[],
  ): Promise<O> {
    const result = await this.outsideCall<I, O, In>(caller, target, input, atDoor, reason, made, signal, undefined, false, scope);
    switch (result.kind) {
      case "completed":
        return result.value;
      case "unknown-action":
        throw new UnknownAction(result.action);
      case "denied":
        throw new DeniedError(result.reason, result.denied);
      case "invalid-input":
      case "invalid-output":
        throw new ValidationError(result.message, result.issues);
    }
  }

  /**
   * The call itself: the action runs, and what it ended with is here.
   *
   * `atDoor` is the call a client made over the socket: its grant decides it. What an action calls
   * inside itself is the plugin's own work and is not matched against the caller's grant again.
   */
  private async outsideCall<I, O, In = I>(
    caller: Caller,
    target: ActionTarget<I, O, In>,
    input: NoInfer<In>,
    atDoor = false,
    reason?: string,
    made?: MadeUnder,
    signal?: AbortSignal,
    causal?: { readonly cause: RecordId; readonly root: RecordId },
    madeAs = false,
    scope?: readonly ScopePolicyFn[],
  ): Promise<OutsideCall<O>> {
    const name = targetName(target);
    const found =
      this.actionOf(name) ??
      (!atDoor && typeof target === "object" && "run" in target && typeof target.run === "function"
        ? (target as Action<any, any, any>)
        : undefined);
    if (found === undefined) {
      // A subject that may not call a name is not told whether it exists.
      const standing = atDoor ? this.access.standing(caller) : undefined;
      const answer = standing === undefined ? undefined : permit(standing, "call", name);
      if (standing === undefined || answer === undefined || answer.allowed) return { kind: "unknown-action", action: name };
      const record = this.access.decided(caller, standing, "call", name, answer);
      const denied = this.detailsOf(answer, record);
      return { kind: "denied", reason: answer.reason, ...(denied === undefined ? {} : { denied }) };
    }
    // The same point every call passes through: schema, effect, and grant decide.
    const heldAs = !atDoor && madeAs ? this.access.standing(caller) : undefined;
    let standing = atDoor
      ? this.access.standing(caller)
      : heldAs !== undefined && (heldAs.kind === "closed" || heldAs.kind === "off")
        ? heldAs
        : undefined;
    // A live scope holds the call too: the stored grant and the policy both decide, and the policy
    // is read for this request alone. A call made at the door, or as a principal, cannot go around it.
    const scoped = atDoor || madeAs || scope !== undefined;
    const live = scoped ? await this.liveStanding(caller, this.access.standing(caller), scope) : undefined;
    if (live !== undefined) {
      if ("failed" in live) {
        const held = this.access.standing(caller);
        this.access.decided(caller, held, "call", name, { allowed: false, reason: live.failed });
        return { kind: "denied", reason: live.failed };
      }
      standing = live.standing;
    }
    const decision = await decide({
      action: found,
      input,
      caller,
      ...(standing === undefined ? {} : { standing, ...(atDoor ? { ask: this.askOwner() } : {}) }),
      ...(reason === undefined ? {} : { reason }),
    });
    if (decision.kind === "invalid") {
      return {
        kind: "invalid-input",
        // The wire carries only the message, so what the schema said goes in it: a caller that
        // is told only "not valid" cannot tell which field to fix.
        message: refusalMessage(name, decision.issues),
        issues: decision.issues,
      };
    }
    if (decision.kind === "denied") {
      // Only denials are journaled in `niwa.access.decided`, so `access.explain` works for refusals
      // without bloating the journal on every allowed call.
      const written =
        standing === undefined
          ? undefined
          : this.access.decided(
              caller,
              standing,
              "call",
              name,
              decision.access ?? { allowed: false, reason: decision.reason },
            );
      const denied = decision.access === undefined ? undefined : this.detailsOf(decision.access, written);
      return { kind: "denied", reason: decision.reason, ...(denied === undefined ? {} : { denied }) };
    }
    // The owner was asked and answered, and that took time: the grant and the live policy are read again,
    // so a restriction that came in while the call waited stops it. A rule that still asks is the question
    // that was just answered; anything else it now says is a denial.
    if (live !== undefined && decision.access?.allowed === true && decision.access.answered !== undefined) {
      const again = await this.liveStanding(caller, this.access.standing(caller), scope);
      const classed = decision.effect;
      const where = found.target?.(decision.final);
      const verdict =
        again === undefined
          ? ({ allowed: true } as Permit)
          : "failed" in again
            ? ({ allowed: false, reason: again.failed } as Permit)
            : permit(again.standing, "call", name, where, classed);
      if (!verdict.allowed && verdict.asks !== true) {
        const reason = `the policy changed while the owner was asked, so the call is denied: ${verdict.reason}`;
        const written = this.access.decided(caller, standing ?? this.access.standing(caller), "call", name, { ...verdict, reason });
        const denied = verdict.grant === undefined || verdict.missing === undefined ? undefined : this.detailsOf({ ...verdict, reason }, written);
        return { kind: "denied", reason, ...(denied === undefined ? {} : { denied }) };
      }
    }
    // Authorization may have awaited live policies. The action must enter under the same turn.
    if (!this.stillMcpTurn(caller) || (caller.kind === "client" && caller.mcpTurn !== undefined && signal?.aborted)) {
      return { kind: "denied", reason: "The protected MCP turn ended before dispatch" };
    }
    // Host-registered snapshot read mode: normal auth + denial audit already ran above;
    // skip durable operation bookkeeping and strictly forbid journal emits or write transactions.
    if (found.snapshotRead === true) {
      const readOnlyDb: ActionDb = {
        get client() {
          return selfDb.client;
        },
        get drizzle() {
          return selfDb.drizzle;
        },
        get sqlite() {
          return selfDb.sqlite;
        },
        get open() {
          return selfDb.open;
        },
        transaction: () => {
          throw new Error(`snapshot read action "${name}" may not open a write transaction`);
        },
      };
      const selfDb = this.makeActionDb({
        emit: () => {
          throw new Error(`snapshot read action "${name}" may not emit records`);
        },
        emitAll: () => {
          throw new Error(`snapshot read action "${name}" may not emit records`);
        },
        snapshot: () => undefined,
        restore: () => {},
      });
      const snapshotOperation = newOperationId();
      const output = await found.run(decision.final, {
        db: readOnlyDb,
        operationId: snapshotOperation,
        caller,
        ...(signal === undefined ? {} : { signal }),
        ...(decision.access?.allowed === true && decision.access.answered !== undefined
          ? { answered: decision.access.answered }
          : {}),
        emit: async () => {
          throw new Error(`snapshot read action "${name}" may not emit records`);
        },
        emitAll: async () => {
          throw new Error(`snapshot read action "${name}" may not emit records`);
        },
        step: this.outsideStep(caller, signal, undefined, causal),
      });
      const checked = found.output.safeParse(output);
      if (!checked.success) {
        return {
          kind: "invalid-output",
          message: `the output of "${name}" is not valid`,
          issues: checked.error.issues,
        };
      }
      return { kind: "completed", value: checked.data };
    }
    // A call the client named runs under the operation id made from its name, and says it began.
    const operation = made?.operation ?? newOperationId();
    made?.began();
    let previous: Pick<StoredRecord, "id" | "root"> | undefined;
    let ordinal = 0;
    let batchSeq = 0;
    const writeOutside = (
      entries: readonly { type: RecordType<any>; data: unknown; ordinal: number }[],
      batch?: number,
    ): StoredRecord[] => {
      let tail = previous;
      const placed = entries.map(({ type, data, ordinal: ord }) => {
        const id = recordId(`${operation}/emit/${ord}`);
        const place: Placement = {
          id,
          stream: streamId(`input:${type.name}`),
          cause: tail?.id ?? causal?.cause ?? null,
          root: tail?.root ?? causal?.root ?? id,
        };
        tail = place;
        return { type, data, place };
      });
      try {
        const rows = this.emitAs(
          name,
          made?.actor ?? caller,
          placed,
          batch === undefined ? undefined : recordId(`${operation}/batch/${batch}`),
        );
        previous = rows.at(-1) ?? previous;
        return rows;
      } catch (error) {
        if (error instanceof RecordRefused) previous = error.audit;
        throw error;
      }
    };
    const outsideEmitSync: ActionEmitSync = {
      emit: (type, data) => writeOutside([{ type, data, ordinal: ++ordinal }])[0]!,
      emitAll: (entries) => writeOutside(entries.map(({ type, data }) => ({ type, data, ordinal: ++ordinal })), ++batchSeq),
      snapshot: () => ({ ordinal, batchSeq, previous }),
      restore: (saved) => {
        const state = saved as { ordinal: number; batchSeq: number; previous: Pick<StoredRecord, "id" | "root"> | undefined };
        ordinal = state.ordinal;
        batchSeq = state.batchSeq;
        previous = state.previous;
      },
    };
    const output = await found.run(decision.final, {
      db: this.makeActionDb(outsideEmitSync),
      operationId: operation,
      caller,
      ...(signal === undefined ? {} : { signal }),
      ...(decision.access?.allowed === true && decision.access.answered !== undefined ? { answered: decision.access.answered } : {}),
      emit: async (type, data) => outsideEmitSync.emit(type, data),
      emitAll: async (entries) => outsideEmitSync.emitAll(entries),
      step: this.outsideStep(
        caller,
        signal,
        made === undefined ? undefined : { operation, ...(made.actor === undefined ? {} : { actor: made.actor }) },
        causal,
      ),
    });
    const checked = found.output.safeParse(output);
    if (!checked.success) {
      return {
        kind: "invalid-output",
        message: `the output of "${name}" is not valid`,
        issues: checked.error.issues,
      };
    }
    return { kind: "completed", value: checked.data };
  }

  /** Direct nested action call available inside an action's `run` body. */
  private outsideStep(
    caller: Caller,
    signal?: AbortSignal,
    parent?: { operation: OperationId; actor?: Caller },
    causal?: { readonly cause: RecordId; readonly root: RecordId },
  ): ActionStep {
    let ordinal = 0;
    const childMade = (): MadeUnder | undefined =>
      parent === undefined
        ? undefined
        : {
            operation: `${parent.operation}/step-${String(++ordinal)}` as OperationId,
            actor: parent.actor ?? caller,
            began: () => {},
          };
    const call = async <I, O, In = I>(
      target: ActionTarget<I, O, In>,
      input: NoInfer<In>,
      opts?: ActionStepOptions,
    ): Promise<O> => {
      const nextCaller = opts?.as === undefined ? caller : this.callerOfPrincipal(opts.as);
      const result = await this.outsideCall<I, O, In>(
        nextCaller,
        target,
        input,
        false,
        undefined,
        childMade(),
        signal,
        causal,
        opts?.as !== undefined,
      );
      switch (result.kind) {
        case "completed":
          return result.value;
        case "unknown-action":
          throw new UnknownAction(result.action);
        case "denied":
          throw new DeniedError(result.reason);
        case "invalid-input":
        case "invalid-output":
          throw new ValidationError(result.message, result.issues);
      }
    };
    return Object.assign(call, {
      outcome: async <I, O, In = I>(
        target: ActionTarget<I, O, In>,
        input: NoInfer<In>,
        opts?: ActionStepOptions,
      ): Promise<Outcome<O>> => {
        const nextCaller = opts?.as === undefined ? caller : this.callerOfPrincipal(opts.as);
        let result: Awaited<ReturnType<typeof this.outsideCall<I, O, In>>>;
        try {
          result = await this.outsideCall<I, O, In>(
            nextCaller,
            target,
            input,
            false,
            undefined,
            childMade(),
            signal,
            causal,
            opts?.as !== undefined,
          );
        } catch (error) {
          if (error instanceof CatchableError) throw error;
          return { status: "failed", error: error instanceof Error ? error.message : String(error), effectPossible: effectPossibleAfter(error) };
        }
        switch (result.kind) {
          case "completed":
            return { status: "completed", value: result.value };
          case "denied":
            return { status: "denied", reason: result.reason };
          case "unknown-action":
            return {
              status: "failed",
              error: new UnknownAction(result.action).message,
              effectPossible: false,
            };
          case "invalid-input":
            return { status: "failed", error: result.message, effectPossible: false };
          case "invalid-output":
            return { status: "failed", error: result.message, effectPossible: true };
        }
      },
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // A read that waits for a commit is let go: the host serves no more.
    for (const wake of [...this.commitWaiters]) wake();
    // Bun removes the socket path when a listener stops, so a listener is stopped only while
    // the file on the path is still this host's: after a take-over it is the new holder's.
    const owned = this.ownsSocketFile();
    if (owned) this.server?.stop(true);
    this.server = undefined;
    for (const connection of this.connections) connection.drop();
    this.connections.clear();
    this.mcpTurns.clear();
    for (const feed of this.feeds) feed.close();
    this.feeds.clear();
    this.liveBus.close();
    this.subscriptions.clear();
    // The services stop before the journal closes: a service that is still writing must find the
    // journal open, and a service that writes after the close would fail for no good reason.
    for (const name of [...this.stoppers.keys()]) this.stopServicesOf(name);
    // A service that owns processes releases them asynchronously: the host waits for it, so no
    // child of the host outlives the host.
    while (this.stopping.length > 0) {
      await Promise.all(this.stopping.splice(0));
    }
    this.journal?.close();
    this.journal = undefined;
    this.invalidateDescription();
    this.releases = undefined;
    this.doors = undefined;
    this.socketFile = undefined;
  }

  /** Is the socket file on the path still the one this host bound? */
  private ownsSocketFile(): boolean {
    return this.socketFile !== undefined && socketIdentity(socketPath(this.home)) === this.socketFile;
  }

  // --- the socket ------------------------------------------------------------

  private async handleMessage(connection: Connection, raw: unknown): Promise<void> {
    let message;
    try {
      message = decodeClientMessage(raw);
    } catch (error) {
      const id = requestIdOf(raw);
      if (id !== undefined) refuse(connection, id, error);
      return;
    }
    const caller = this.callerOf(connection);
    const protectedSession = this.protectedMcpCaller(caller);
    if (protectedSession && message.op !== "hello" && message.op !== "mcp.turn-lease" &&
        message.op !== "call" && message.op !== "cancel" && message.op !== "describe") {
      // Raw wire reads, subscriptions and writes cannot be authorized for an individual tool call.
      refuse(connection, message.id, new DeniedError("Use a protected MCP tool for this operation"));
      return;
    }
    switch (message.op) {
      case "hello":
        if (connection.greet(message.client, this.doors?.holderOf(message.token))) {
          connection.mcpTransport = this.doors?.mcpTransportCredential(message.token);
          connection.send({ id: message.id, ok: true, value: { client: connection.caller } });
        } else {
          refuse(connection, message.id, new Error("this connection said hello already"));
        }
        return;
      case "mcp.turn-lease":
        return reply(connection, message.id, async () => this.leaseMcpTurn(connection, caller));
      case "call": {
        const { action: target, input, operation } = message;
        return reply(connection, message.id, async () => {
          const pinned = this.pinnedMcpCaller(connection, caller, message.mcpTurnLease, operation);
          // The right to cancel this call is held from the moment the work starts, so a cancel that
          // follows the call onto the wire finds it; it is given up when the call ends, whatever it ended with.
          const cancelled = new AbortController();
          connection.cancellable.set(message.id, cancelled);
          try {
            // The work is awaited, not handed back: the finally below runs when the work ends, not
            // when it starts, so a cancel that comes while it runs still finds its controller.
            const registered = this.resolveActionByName(target);
            if (operation === undefined || registered?.snapshotRead === true) {
              return await this.runAction(pinned, target, input, true, message.reason, undefined, cancelled.signal);
            }
            this.operations.requireNamed(connection.isNamed, operation);
            const recovery = registered?.recovery;
            return await this.operations.once(pinned, operation, target, input, recovery, (id, began, actor) =>
              this.runAction(pinned, target, input, true, message.reason, { operation: id, began, actor }, cancelled.signal),
            );
          } finally {
            if (connection.cancellable.get(message.id) === cancelled) connection.cancellable.delete(message.id);
          }
        });
      }
      case "cancel": {
        // The caller gave up on its call: the work that can stop stops, and the reply it will not
        // read is the one the call itself makes when it ends.
        connection.cancellable.get(message.id)?.abort();
        return;
      }
      case "emit": {
        const { type, data, record, links } = message;
        return reply(connection, message.id, async () => {
          this.permitEmit(caller, type);
          return this.write(caller, type, data, { id: record, links });
        });
      }
      case "emitAll":
        return reply(connection, message.id, async () => this.appendAll(message.entries.map(({type, data, record, links}) => {
          this.permitEmit(caller, type);
          return this.externalEntry(caller, type, data, {id: record, links});
        })));
      case "trace":
        return reply(connection, message.id, async () => {
          await this.authorize(caller, "call", TRACE_ACTION);
          return this.trace(message.record);
        });
      case "causes":
        return reply(connection, message.id, async () => {
          await this.authorize(caller, "call", CAUSES_ACTION);
          return this.causes(message.record);
        });
      case "describe": {
        const filter =
          message.action === undefined && message.plugin === undefined && message.parts === undefined
            ? undefined
            : {
                ...(message.action === undefined ? {} : { action: message.action }),
                ...(message.plugin === undefined ? {} : { plugin: message.plugin }),
                ...(message.parts === undefined ? {} : { parts: message.parts }),
              };
        return reply(connection, message.id, () => {
          if (protectedSession && this.doors?.isCurrentMcpTransport(connection.principal.id, connection.mcpTransport) !== true) {
            throw new DeniedError("Protected MCP catalog requires its registered transport");
          }
          // Principals may list static schemas in their standing ceiling. No contextual data is read here.
          return this.describeFor(caller, filter, protectedSession);
        });
      }
      case "live.send": {
        const { channel, data } = message;
        return reply(connection, message.id, async () => {
          await this.authorize(caller, "call", actionName("niwa.live.send"));
          this.liveBus.send(channel, { channel, data });
          return null;
        });
      }
      case "live.subscribe": {
        const { id, channel } = message;
        try {
          await this.authorize(caller, "call", actionName("niwa.live.subscribe"));
        } catch (error) {
          refuse(connection, id, error);
          return;
        }
        // Registered before the answer goes out: a frame sent right after it is not lost.
        const feed = this.liveBus.subscribe(channel);
        connection.liveFeeds.add(feed);
        connection.send({ id, ok: true, value: null });
        try {
          for await (const frame of feed.iterate()) {
            if (!connection.isOpen) break;
            connection.sendLive({ id, frame });
          }
        } finally {
          feed.close();
          connection.liveFeeds.delete(feed);
        }
        return;
      }
      case "read": {
        const { query, limit } = message;
        return reply(connection, message.id, async () => {
          await this.authorize(caller, "call", RECORDS_READ_ACTION);
          return this.readHistory(resolveQuery(query), limit);
        });
      }
      case "since": {
        const { id, query } = message;
        // The subscription is a read of the same journal: it is held to the same grant, and a
        // refusal is the first answer, before any record.
        try {
          await this.authorize(caller, "call", RECORDS_READ_ACTION);
        } catch (error) {
          refuse(connection, id, error);
          return;
        }
        connection.send({ id, ok: true, value: null });
        try {
          for await (const record of this.subscribe(resolveQuery(query), connection.feeds)) {
            if (!connection.isOpen) break;
            connection.send({ id, record });
          }
        } catch {
          connection.end();
        }
        return;
      }
    }
  }
}

/** Answer a request with what the work gives, or say what went wrong. */
async function reply(
  connection: Connection,
  id: number,
  work: () => Promise<unknown>,
): Promise<void> {
  try {
    connection.send({ id, ok: true, value: await work() });
  } catch (error) {
    refuse(connection, id, error);
  }
}

const WireHintsSchema = z.array(diagnosticHintSchema).min(1).max(8);

function hintsOfError(error: unknown) {
  if (typeof error !== "object" || error === null || !("hints" in error)) return undefined;
  const raw = (error as { readonly hints?: unknown }).hints;
  const bounded = Array.isArray(raw) ? raw.slice(0, 8) : raw;
  const parsed = WireHintsSchema.safeParse(bounded);
  return parsed.success ? parsed.data : undefined;
}

/** Tell the client that the request failed, and why. */
function refuse(connection: Connection, id: number, error: unknown): void {
  const hints = hintsOfError(error);
  const details = error instanceof CallError ? error.details : undefined;
  connection.send({
    id,
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    code: error instanceof CallError || error instanceof NotSent || error instanceof CatchableError ? error.code : error instanceof Error ? error.name : undefined,
    ...(error instanceof RecordRefused ? {refusal: {
      code: error.code, reason: error.reason, entity: error.entity, recordType: error.recordType, audit: error.audit,
    }} : {}),
    ...(error instanceof DeniedError && error.denied !== undefined ? { denied: error.denied } : {}),
    ...(hints === undefined ? {} : { hints }),
    ...(details === undefined ? {} : { details }),
  });
}

/** The host: create it with a home directory. */
export function createNiwa(opts: HostOptions): Host {
  return new Niwa(opts);
}

/**
 * The filter of a handler of a trigger: what the trigger holds and what the handler adds, both at once. A
 * path that the two give different values would wake the handler on no record, or on the ones the trigger
 * does not stand for, so it is refused.
 */
function combinedFilter(where: string, source: Trigger<any>, added: unknown): Readonly<Record<string, unknown>> {
  const own = source.filter as Readonly<Record<string, unknown>>;
  const extra = (added ?? {}) as Readonly<Record<string, unknown>>;
  for (const path of Object.keys(extra)) {
    if (Object.hasOwn(own, path) && stableJson(own[path]) !== stableJson(extra[path])) {
      throw new TypeError(
        `${where}: the filter has ${path} = ${stableJson(extra[path])}, but the trigger "${source.name}" holds ${path} = ${stableJson(own[path])}`,
      );
    }
  }
  return { ...own, ...extra };
}

/** A value of an offer as text that is the same for the same code: a record type by its name and version, a function by its source. */
function offerText(value: unknown): string {
  const plain = (one: unknown): unknown => {
    if (typeof one === "function") return `fn:${one.toString()}`;
    if (Array.isArray(one)) return one.map(plain);
    if (typeof one === "object" && one !== null) {
      const typed = one as { kind?: unknown; name?: unknown; version?: unknown };
      if (typed.kind === "record" && typeof typed.name === "string") return `record:${typed.name}@${String(typed.version)}`;
      return Object.fromEntries(Object.entries(one).map(([key, inner]) => [key, plain(inner)]));
    }
    return one;
  };
  return stableJson(plain(value));
}

/** What a plugin offers at a point, in order, as one text: two versions that offer the same are the same here. */
function offeredAt(installed: Installed, point: string): string {
  return offerText(installed.offers.filter((one) => one.key.name === point).map((one) => one.value));
}

/** Does a value behave as a promise? */
function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === "object" || typeof value === "function") && value !== null && typeof (value as { then?: unknown }).then === "function";
}

function sameReferences<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** `~` at the start of a home is the home of the user. */
function expandHome(home: string): string {
  if (home === "~") return homedir();
  if (home.startsWith("~/")) return `${homedir()}${home.slice(1)}`;
  return home;
}

/** The device and inode of the socket file on a path; undefined when there is none. */
function socketIdentity(path: string): string | undefined {
  try {
    const info = statSync(path);
    return `${info.dev}:${info.ino}`;
  } catch {
    return undefined;
  }
}

/** Is another host listening on this socket? */
async function isLiveSocket(path: string): Promise<boolean> {
  let cancel: (() => void) | undefined;
  try {
    const socket = await Promise.race([
      Bun.connect({ unix: path, socket: { data: () => undefined } }),
      new Promise<never>((_resolve, reject) => {
        // The transport waits on the real clock: the probe is about the socket, not about the
        // domain time of the host, and a clock a test moves by hand must not hang it.
        cancel = TRANSPORT_CLOCK.schedule(Date.now() + 500, () => reject(new Error("timeout")));
      }),
    ]);
    socket.end();
    return true;
  } catch {
    return false;
  } finally {
    cancel?.();
  }
}

/** The most issues, and the most characters, a refusal message carries: keys the caller sent are echoed by the schema. */
const REFUSAL_ISSUES_MAX = 8;
const REFUSAL_TEXT_MAX = 600;

function refusalMessage(
  name: string,
  issues: ReadonlyArray<{ readonly path: ReadonlyArray<PropertyKey>; readonly message: string }>,
): string {
  const lines = issues
    .slice(0, REFUSAL_ISSUES_MAX)
    .map((issue) => `${issue.path.length > 0 ? issue.path.map(String).join(".") : "<root>"}: ${issue.message}`);
  if (issues.length > REFUSAL_ISSUES_MAX) lines.push(`and ${issues.length - REFUSAL_ISSUES_MAX} more`);
  const text = lines.join("; ");
  const shown = text.length > REFUSAL_TEXT_MAX ? `${text.slice(0, REFUSAL_TEXT_MAX)}...` : text;
  return `the input of "${name}" is not valid: ${shown}`;
}
