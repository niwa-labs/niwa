// The host: the one process that owns the journal and runs the plugins.
//
// The rules this file keeps:
// - one writer: the journal is opened once, and only here;
// - append first, publish after: nobody sees a record before it is committed;
// - delivery is at-least-once: the identity of an invocation is deterministic, so admitting it
//   twice is harmless;
// - an invocation is pinned to the version of the plugin it was admitted on: work in
//   flight finishes on its own code;
// - a client is named by the host from the connection, never by what it sends.

import { dirname } from "node:path";
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Database } from "bun:sqlite";
import { homedir } from "node:os";

import { z } from "zod";

import {
  effectOfCall,
  RecordRefused,
  action,
  actionName,
  realClock,
  IntegrityError,
  PluginInstallFailed,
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
  WAIT_ACTION,
  offeredChoices,
  OWNER,
  OWNER_TOKEN_FILE,
  principalOf,
  CANCEL_INVOCATION_ACTION,
  CANCEL_STEPS_ACTION,
  MOVE_ACTION,
  RESOLVE_ACTION,
  attemptRecordId,
  attemptsOf,
  cancelOf,
  resolveId,
  shortInvocation,
  CORE_TYPES,
  newId,
  newRecordId,
  recordId,
  recordTypeName,
  seq,
  streamId,
  timestamp,
  readFiltered,
  targetName,
  matchesQuery,
  stableJson,
  overlaps,
  resolveQuery,
  selectsType,
} from "@niwa-labs/core";
import type {
  ArtifactStore,
  SecretStore,
  Clock,
  DeniedDetails,
  Found,
  ActionRef,
  ActionTarget,
  Action,
  ActionName,
  ActionStep,
  Ask,
  AskOutcome,
  AuthorizeHow,
  Asker,
  CallOptions,
  CheckResult,
  Grant,
  AnyWaited,
  AppendEntry,
  Caller,
  Effect,
  ClientId,
  Description,
  EmitOptions,
  EmitBatch,
  Handler,
  HandlerId,
  InvocationId,
  Journal,
  LiveFrame,
  NewRecord,
  OperationId,
  Outcome,
  PluginName,
  PluginVersion,
  Principal,
  RecordId,
  RecordType,
  RecordTypeName,
  Recovery,
  RuleSpec,
  Seq,
  StreamId,
  Timestamp,
  StepKey,
  StoredRecord,
  Token,
  TracedRecord,
  Verb,
  RecordReadQuery,
  RecordQuery,
  ResolvedQuery,
  WaitEntry,
  WaitQuery,
  Waited,
} from "@niwa-labs/core";
import { describe as buildDescription } from "./describe.ts";
import {
  decide,
  permit,
  settleAsk,
  admits,
  findWaited,
  invocationId,
  abortSteps,
  runInvocation,
  recheckCompletes,
  stepKey,
  openJournal,
} from "@niwa-labs/core/journal";
import type { ActionEmitSync, Permit, Placement, RunnerDeps, SqliteJournalHandle } from "@niwa-labs/core/journal";
import { Doors, loadHostKey } from "./doors.ts";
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
  DESCRIBE_ACTION,
  RECORDS_READ_ACTION,
  CATALOG_ACTION,
  CatalogOutput,
  RECORDS_SEARCH_ACTION,
  STATUS_ACTION,
  STOP_ACTION,
  StatusOutput,
  TRACE_ACTION,
  DescriptionOutput,
  RecordWalkInput,
  RecordList,
  RecordsOutput,
  RecordsReadInput,
  RecordsSearchInput,
  TracedRecordsOutput,
} from "@niwa-labs/client";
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
import { COCKPIT_MODULE, handlerSource, pluginVersion, pluginName, sealVersion } from "@niwa-labs/plugin";
import { catalogOf } from "./cockpit-catalog.ts";
import { artifactStore, secretStore } from "./stores.ts";
import { AdmittedData, InvocationIndex, MovedData, RunQueue, StateData } from "./invocation-index.ts";
import type { RunSpec } from "./invocation-index.ts";
import type { HostMessage, LiveSubscription, RecordFeed } from "@niwa-labs/client";
import { isTrigger } from "@niwa-labs/plugin";
import type { Trigger } from "@niwa-labs/plugin";
import type { ActionDb, ActionDbTransaction, AppliedMigration, DrizzleDb, OfferKey, Offered, HandlerOptions, Plugin, PluginDb, PluginDbTransaction, PluginMigration, PluginNeeds, Service, ServiceContext, ServiceStop, Subscribable, Subscriber, SubscriptionConcurrency, SubscriptionKey, SubscriptionStart, SyncResult } from "@niwa-labs/plugin";
import type { Host, HostDb, HostDbTransaction, HostOptions } from "./host-types.ts";

/** The reader of an offer point that the host itself reads. */
const HOST_READER = "host";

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

/** The pseudo-key of a pause that is not about a step. */
const NO_STEP = "" as StepKey;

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

/** The types the core writes itself: nothing outside writes them. */
const CORE_TYPE_NAMES = new Set<string>(Object.values(CORE_TYPES));

const AdmittedWithPosition = AdmittedData.extend({ recordSeq: z.number(), recordType: z.string() });
const PositionData = z.object({ subscription: z.string(), seq: z.number().int().nonnegative(), reason: z.string() });

/** Why a subscription's position moved past records without admitting them again. */
type PassReason = "installed" | "filtered" | "schema" | "self" | "reentry" | "already-admitted";

/** What a handler says about the records it subscribes to, checked when it is registered. */
interface Subscribing {
  /** Equality on paths of the data: records that do not hold it advance the position and wake nothing. */
  readonly filter: Readonly<Record<string, unknown>> | undefined;
  /** Where a new subscription starts: now, the start, or the position a subscriber from the journal gives. */
  readonly from: SubscriptionStart | Seq;
  /** A limit on unfinished invocations, or one per selected key. */
  readonly concurrency: SubscriptionConcurrency<any>;
  /** How many of its own invocations may stand on the chain of a record that wakes it; 0 when none may. */
  readonly depth: number;
}

/** The subscribing of a handler that says nothing: from now, one at a time, never its own records. */
const SUBSCRIBING: Subscribing = { filter: undefined, from: "now", concurrency: 1, depth: 0 };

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

/** One handler a plugin declared. */
interface HandlerEntry {
  readonly name: string;
  readonly type: AnyType;
  readonly handler: Handler<any>;
  /** The record types another plugin has to declare for this handler to work. */
  readonly requires: readonly AnyType[];
  readonly subscribing: Subscribing;
  /** Set when the handler subscribes to a trigger: the plugin named as the one that writes its records. */
  readonly trigger?: { readonly provider: string | undefined };
}

/** A subscription the host serves: a handler a plugin registered, or a subscriber it reads from the journal. */
interface Served {
  /** The record types it reads, as names or families: every type of its selectors. */
  readonly types: readonly RecordTypeName[];
  /** What wakes it: a record of one selector's types whose data holds that selector's filter. */
  readonly selectors: readonly Selector[];
  /** The version of the schema a record must have to be read through the handler's type; any when absent. */
  readonly schema: number | undefined;
  readonly version: PluginVersion;
  readonly handler: Handler<any>;
  readonly subscribing: Subscribing;
  /** The position after which it admits nothing: the end of a subscriber that ended. */
  readonly until?: Seq;
}

/**
 * One part of what wakes a subscription: a query of the core without a position. The types are
 * absent when the query names none, as they are in the core: every type.
 */
type Selector = Omit<ResolvedQuery, "from">;

/** The type a subscriber's handler reads its records through: any data, as it was written. */
const ANY_DATA = z.unknown();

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

/** A handler of one version of one plugin, kept so work in flight can finish on it. */
interface Pinned {
  readonly handler: Handler<any>;
  readonly type: AnyType;
}

function pinKey(handler: HandlerId, version: PluginVersion): string {
  return `${handler}@${version}`;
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

/** One connection of a client. Its caller is named by the host: the label is only for people. */
class Connection {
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
    for (const feed of this.feeds) feed.close();
    for (const feed of this.liveFeeds) feed.close();
  }

  /** The host gives the connection up. */
  end(): void {
    this.drop();
    this.socket.end();
  }
}

/** The state of one invocation, as the last state record says. */
function latestStates(journal: Journal): Map<string, string> {
  const states = new Map<string, string>();
  for (const row of journal.find({ type: CORE_TYPES.invocationState })) {
    const data = StateData.safeParse(row.data);
    if (data.success) states.set(data.data.invocation, data.data.state);
  }
  return states;
}

const MoveInput = z
  .object({
    invocation: z.string().optional(),
    all: z.boolean().optional(),
  })
  .refine(
    (input) => (input.invocation !== undefined) !== (input.all === true),
    "give either invocation or all: true",
  );

const MoveOutput = z.union([
  z.object({ from: z.string(), to: z.string() }),
  z.object({
    moved: z.array(
      z.object({
        invocation: z.string(),
        from: z.string(),
        to: z.string(),
      }),
    ),
  }),
]);

const CancelInvocationInput = z.object({ invocation: z.string() });

/** What a cancel of steps names: the invocation, the key prefixes it gives up, the ones it spares, and why. */
const CancelStepsInput = z.object({
  invocation: z.string(),
  prefixes: z.array(z.string().min(1)).min(1),
  except: z.array(z.string().min(1)).optional(),
  reason: z.string().min(1),
});

const ResolveInput = z
  .object({
    invocation: z.string().optional(),
    /** Instead of the invocation: the run whose one paused invocation it is. */
    run: z.string().optional(),
    choice: z.enum(["retry", "skip", "cancel", "recheck"]),
    key: z.string().optional(),
  })
  .refine((input) => (input.invocation === undefined) !== (input.run === undefined), "give the invocation (id, or a unique start or end of it), or the run whose paused invocation it is");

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
  private readonly home: string;
  private readonly plugins = new Map<PluginName, Installed>();
  private readonly configured = new Set<PluginName>();
  /** Every version of every handler that was installed: work in flight finishes on its own. */
  private readonly pinned = new Map<string, Pinned>();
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
  private readonly actions = new Map<ActionName, AnyAction>();
  private readonly handlers = new Map<HandlerId, Served>();
  /** Everything that watches the journal: the host's own subscriptions and the clients'. */
  private readonly feeds = new Set<Feed>();
  private readonly connections = new Set<Connection>();
  /** Journal-driven reducer of invocation states, subscription capacity slots, and wait lookup index. */
  private readonly invocations = new InvocationIndex();
  /** In-memory execution queue of currently running invocations. */
  private readonly runQueue = new RunQueue();
  /** How far each subscription has looked: read from the journal on first use. */
  private readonly positions = new Map<HandlerId, Seq>();
  /** How far each subscription's position is kept in the journal: by a position record or an admission. */
  private readonly kept = new Map<HandlerId, Seq>();
  /** The subscribers read from the journal at the last look: they are read again at the next. */
  private readonly dynamic = new Set<HandlerId>();
  /** The functions that stop the running services, by the plugin that declared them. */
  private readonly stoppers = new Map<PluginName, Array<() => void | Promise<void>>>();
  /** What the services are still releasing: the host waits for it before it is gone. */
  private readonly stopping: Array<Promise<void>> = [];
  private readonly resolver = this.resolveAction();
  private readonly mover = this.moveAction();
  private readonly canceller = this.cancelStepsAction();
  private readonly invCanceller = this.cancelInvocationAction();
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
    this.catalogAction(),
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
    readonly addedPinKeys: string[];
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
    readonly addedPinKeys: string[];
  } {
    const sources: string[] = [];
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
        source: Subscribable<any>,
        optsOrHandler: HandlerOptions<any> | Handler<any>,
        maybeHandler?: Handler<any>,
      ) => {
        const type = isTrigger(source) ? source.type : source;
        const [options, handler]: [HandlerOptions<any>, Handler<any> | undefined] =
          typeof optsOrHandler === "function"
            ? [{}, optsOrHandler]
            : [optsOrHandler, maybeHandler];
        if (handler === undefined) throw new TypeError(`a handler of "${type.name}" is missing`);
        // A trigger names its handlers after what it watches, so two triggers of the same type are two
        // different handlers.
        const name = options.id ?? source.name;
        if (name.includes("/")) {
          throw new TypeError(
            `plugin "${plugin.name}" names a handler "${name}": a handler id is the name of the plugin, a "/" and the handler's own name, so the name has none`,
          );
        }
        // The journal holds the handler id, not the function: two with one id could not be told apart.
        if (installed.handlers.some((entry) => entry.name === name)) {
          throw new Error(
            `plugin "${plugin.name}" declares two handlers with the id "${name}": a handler id must name one handler`,
          );
        }
        const filter = isTrigger(source)
          ? combinedFilter(`plugin "${plugin.name}", handler "${name}"`, source, options.filter)
          : options.filter;
        const subscribing = subscribingOf(`plugin "${plugin.name}", handler "${name}"`, { ...options, filter });
        // What a trigger needs offered for its records to be written at all, the subscribing plugin offers.
        if (isTrigger(source) && source.offer !== undefined) offer(source.offer.key, source.offer.value);
        installed.handlers.push({
          name,
          type,
          handler,
          requires: options.requires ?? [],
          subscribing,
          ...(isTrigger(source) ? { trigger: { provider: source.provider } } : {}),
        });
        sources.push(handlerSource(name, handler));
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
      checkAction: async <O = unknown>(name: string, operationId: OperationId, as?: Principal): Promise<CheckResult<O>> => {
        live();
        const found = this.resolveActionByName(name);
        if (found?.check === undefined) return { status: "unknown" };
        const caller = as === undefined ? ({ kind: "host" } as const) : this.callerOfPrincipal(as);
        try {
          return (await found.check(operationId, { operationId, caller })) as CheckResult<O>;
        } catch {
          return { status: "unknown" };
        }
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
    // The version of a plugin without an explicit one covers the handlers it registered, wherever
    // they are defined: the setup has run, so they are known now.
    for (const {name, guard} of installed.types) {
      if (guard) sources.push(JSON.stringify([name, guard.group, ...[guard.key, guard.initial, guard.admit, guard.fold].map(String)]));
    }
    sealVersion(plugin, sources);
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
    // Earlier versions stay pinned: they were pinned when they were installed.
    const addedPinKeys: string[] = [];
    for (const entry of installed.handlers) {
      const key = pinKey(handlerIdOf(`${plugin.name}/${entry.name}`), plugin.version);
      if (!this.pinned.has(key)) addedPinKeys.push(key);
      this.pinned.set(key, {
        handler: entry.handler,
        type: entry.type,
      });
    }
    if (options.restoringVersion !== undefined || options.deferActivation === true) {
      return { installed, replaced, addedPinKeys };
    }
    this.stopServicesOf(plugin.name);
    this.rebuild();
    if (this.journal !== undefined) this.startServicesOf(plugin.name);
    return { installed, replaced, addedPinKeys };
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
        for (const key of staged.addedPinKeys) this.pinned.delete(key);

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
        for (const key of staged.addedPinKeys) this.pinned.delete(key);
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
        "The records of the journal after a position that answer a record query: types as exact names or prefix.* families, equality on paths of the data, a stream. In commit order, up to the ones committed now.",
      input: RecordsReadInput,
      output: RecordsOutput,
      // A read writes nothing: it may be made again.
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: async (input: z.infer<typeof RecordsReadInput>) =>
        this.untilFound(input.waitMs, () => this.readQuery(input)),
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
        "Search the records of the journal after a position: type patterns, an actor, a run, session, request or task, a text in the data, a span of time or of positions.",
      input: RecordsSearchInput,
      output: RecordsOutput,
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: async (input: z.infer<typeof RecordsSearchInput>) =>
        this.untilFound(input.waitMs, () =>
          readFiltered(this.requireJournal(), seq(input.from ?? 0), input.filter ?? {}, {
            ...(input.limit === undefined ? {} : { limit: input.limit }),
            ...(input.tail === undefined ? {} : { tail: input.tail }),
            ...(input.stream === undefined ? {} : { stream: streamId(input.stream) }),
          }),
        ),
    });
  }

  /** Read until something is found or the time is over: a read with nothing waits for a commit and looks again. */
  private async untilFound(waitMs: number | undefined, read: () => Found): Promise<Found> {
    const deadline = Date.now() + (waitMs ?? 0);
    for (;;) {
      const found = read();
      const left = deadline - Date.now();
      if (found.records.length > 0 || left <= 0) return found;
      // The wait is registered in the step that looked, so a record committed in between is not missed.
      await this.untilCommit(left);
    }
  }

  /** What a read asks for, answered: the records that answer its query now, and where the next read goes on. */
  private readQuery(input: z.infer<typeof RecordsReadInput>): Found {
    const journal = this.requireJournal();
    const from = seq(input.from ?? 0);
    const query = resolveQuery({
      from,
      ...(input.types === undefined ? {} : { types: input.types }),
      ...(input.filter === undefined ? {} : { filter: input.filter }),
      ...(input.stream === undefined ? {} : { stream: input.stream }),
    });
    const end = journal.last();
    if (input.tail !== undefined) {
      return { records: journal.tail(query, input.tail), next: seq(Math.max(end, from)) };
    }
    const records = journal.query(query, input.limit);
    const full = input.limit !== undefined && records.length === input.limit;
    return { records, next: full ? seq(records[records.length - 1]?.seq ?? from) : seq(Math.max(end, from)) };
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
   * The walk goes down, through causes and links, depth-first, each record once.
   */
  private traceAction(): AnyAction {
    return action(TRACE_ACTION, {
      description:
        "Everything that grew from a record, depth-first, each record once, with its depth.",
      input: RecordWalkInput,
      output: TracedRecordsOutput,
      // A walk reads the records and writes nothing: it may be made again.
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: async (input: z.infer<typeof RecordWalkInput>) =>
        trace(this.requireJournal(), recordId(input.id)),
    });
  }

  /**
   * The action the host registers for itself: what a record depends on.
   *
   * The walk goes up, through the cause and the links of the record.
   */
  private causesAction(): AnyAction {
    return action(CAUSES_ACTION, {
      description: "What a record depends on: up through its cause and its links.",
      input: RecordWalkInput,
      output: RecordList,
      // A walk reads the records and writes nothing: it may be made again.
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: async (input: z.infer<typeof RecordWalkInput>) =>
        causes(this.requireJournal(), recordId(input.id)),
    });
  }

  /**
   * The action the host registers for itself: say what niwa is.
   *
   * The description is the list of the actions and the record types, with their schemas. It is
   * an action like any other, so a surface that lists what it may do reads it from here.
   */
  private describeAction(): AnyAction {
    return action(DESCRIBE_ACTION, {
      description: "What niwa is: its actions and its record types, with their schemas.",
      input: z.object({}),
      output: DescriptionOutput,
      // A description reads the registrations and writes nothing: it may be made again.
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: async () => this.describe(),
    });
  }

  /** The one paused invocation of a run: the ones whose waking record names the run (a unique start of its id is enough). */
  private pausedOfRun(journal: Journal, run: string, pausedIds: readonly string[]): string {
    const of = pausedIds.filter((id) => {
      const admitted = journal.get(recordId(id));
      const data = admitted === undefined ? undefined : AdmittedData.safeParse(admitted.data);
      const woken = data?.success === true ? journal.get(recordId(data.data.record)) : undefined;
      const named = (woken?.data as { run?: unknown } | undefined)?.run;
      return typeof named === "string" && named.startsWith(run);
    });
    const [only, ...more] = of;
    if (only === undefined) throw new Error(`the run "${run}" has no paused invocation`);
    if (more.length > 0) throw new Error(`the run "${run}" has ${String(of.length)} paused invocations: ${of.join(", ")}: name one`);
    return only;
  }

  /** The action that says whether the host is up and what it holds. */
  private statusAction(): AnyAction {
    return action(STATUS_ACTION, {
      description: "Whether the host is up: its process, its home, the position of its journal, and what each plugin holds (runs by state, open requests, live sessions).",
      input: z.object({}),
      output: StatusOutput,
      // It reads and writes nothing: it may be made again.
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: (_input, ctx) => {
        requireOwner(ctx.caller, "sees the status of the host");
        return {
          pid: process.pid,
          home: this.home,
          seq: this.requireJournal().last(),
          plugins: [...this.plugins].map(([name, installed]) => ({
            name,
            version: installed.version,
            ...(installed.summary === undefined ? {} : { summary: installed.summary() }),
          })),
        };
      },
    });
  }

  /** The action that lists the cockpit modules the plugins offer, with the hash of each one's code. */
  private catalogAction(): AnyAction {
    return action(CATALOG_ACTION, {
      description: "The client modules the installed plugins offer to the cockpit: the id, the plugin and its version, the entry file and the hash of the module's code.",
      input: z.object({}),
      output: CatalogOutput,
      // It reads files and writes nothing: it may be made again.
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: () => catalogOf(this.offersAt(COCKPIT_MODULE, undefined), (plugin) => this.plugins.get(pluginName(plugin))?.version ?? ""),
    });
  }

  /** The action that stops the host: it answers first, and the host closes after. */
  private stopAction(): AnyAction {
    return action(STOP_ACTION, {
      description: "Stop the host gracefully: the work in flight stays in the journal and goes on when the host is served again.",
      input: z.object({}),
      output: z.object({ stopping: z.literal(true) }),
      // A stop that was cut off is not made again: it would stop the host that took its place.
      recovery: "do-not-repeat",
      effect: "write",
      world: "local",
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

  /** Every action: the declared ones, then the ones the catalogs read now that no declared one shadows. */
  private allActions(): AnyAction[] {
    const read = this.catalogued().map((entry) => entry.action).filter((entry) => !this.actions.has(entry.name));
    return [...this.actions.values(), ...read];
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
        this.typesOf.set(declared.name, new Set(installed.types.map((type) => type.name)));
      }
      for (const entry of installed.handlers) {
        this.handlers.set(handlerIdOf(`${name}/${entry.name}`), {
          types: [entry.type.name],
          selectors: [{ types: [entry.type.name], filter: entry.subscribing.filter }],
          schema: entry.type.version,
          version: installed.version,
          handler: entry.handler,
          subscribing: entry.subscribing,
        });
      }
    }
    // The host registers one action for itself: the way an owner answers a paused invocation.
    this.actions.set(this.resolver.name, this.resolver);
    this.actions.set(this.mover.name, this.mover);
    this.actions.set(this.canceller.name, this.canceller);
    this.actions.set(this.invCanceller.name, this.invCanceller);
    // And one more: the way anyone asks what a plugin would do differently over recorded records.
    // And the dynamic plugin lifecycle actions: install, uninstall, rollback, and releases.
    this.actions.set(this.installer.name, this.installer);
    this.actions.set(this.uninstaller.name, this.uninstaller);
    this.actions.set(this.rollbacker.name, this.rollbacker);
    this.actions.set(this.releaseLister.name, this.releaseLister);
    // And the observation ones: reading what happened is an action, so the surfaces generate
    // their tools and their commands from the same list as everything else.
    for (const reader of this.readers) this.actions.set(reader.name, reader);
    // And the ones of access: profiles, a grant changed or closed, the switch, and the explanation.
    for (const entry of this.accessActionList) this.actions.set(entry.name, entry);
    // A subscription installed while the host serves starts where the journal is now, not where
    // it is when the host next looks for work.
    if (this.journal !== undefined) this.placeSubscriptions(this.journal);
    this.requestPump();
  }

  private requireJournal(): SqliteJournalHandle {
    if (this.journal === undefined) throw new Error("the host is not serving");
    return this.journal;
  }

  /** The last state record of an invocation, when it has one. */
  private lastState(
    journal: Journal,
    invocation: InvocationId,
  ): { state: string; key: string | undefined; choices: string[] | undefined } | undefined {
    const rows = journal.find({
      type: CORE_TYPES.invocationState,
      field: "invocation",
      equals: invocation,
    });
    const data = StateData.safeParse(rows.at(-1)?.data);
    return data.success ? { state: data.data.state, key: data.data.key, choices: data.data.choices } : undefined;
  }

  /**
   * The action the host registers for itself: answer a paused invocation.
   *
   * The answer is written as a record first, and then the invocation runs again with it in hand.
   */
  private resolveAction(): AnyAction {
    return action(RESOLVE_ACTION, {
      description: "Answer a paused invocation: retry the step, skip it, cancel the invocation, or recheck how a step that was cut off ended. A recheck is recorded only when the step's actions can now complete it from their evidence; it never calls the step again.",
      input: ResolveInput,
      output: z.object({ resolved: z.boolean() }),
      // The answer is written as a record and the invocation runs again with it: the choice
      // stands whatever happens to the call, so it may be made again.
      recovery: "repeat",
      effect: "record",
      world: "niwa",
      run: async (input: z.infer<typeof ResolveInput>, ctx) => {
        const journal = this.requireJournal();
        // The invocation is named by its id, or by a unique start, end or short form of the id of one that is paused.
        const pausedIds = [...latestStates(journal)].filter(([, state]) => state === "paused").map(([id]) => String(id));
        // What a part of an id or a run would name is every paused invocation of the host: a client that is not the owner gives the whole id.
        if (input.run !== undefined || journal.get(recordId(input.invocation ?? "")) === undefined) requireOwner(ctx.caller, "names an invocation by a part of its id or by its run");
        const named =
          input.run === undefined
            ? (resolveId(input.invocation ?? "", pausedIds, "paused invocation", shortInvocation) ?? input.invocation ?? "")
            : this.pausedOfRun(journal, input.run, pausedIds);
        const admitted = journal.get(recordId(named));
        const spec =
          admitted?.type === CORE_TYPES.invocationAdmitted
            ? this.specOf(journal, admitted)
            : undefined;
        if (spec === undefined) throw new Error(`unknown invocation "${named}"`);
        const paused = this.lastState(journal, spec.invocation);
        if (paused?.state !== "paused") {
          throw new Error(`invocation "${named}" is not paused`);
        }
        // The step the answer is about: the one it names, or the one the invocation paused on.
        const keyName = input.key ?? paused.key;
        const key = keyName === undefined ? NO_STEP : stepKey(keyName);
        // Only what the pause offers (a wait is only cancelled, a pause on no step has no step to skip): the rule the
        // pause was written with, and the one a surface shows.
        const offered = offeredChoices(journal, spec.invocation, { choices: paused.choices, key });
        if (!offered.includes(input.choice)) {
          const intent = journal.get(attemptRecordId(spec.invocation, key, 0, "intent"));
          const waited = (intent?.data as { action?: unknown } | undefined)?.action === WAIT_ACTION;
          throw new Error(
            waited
              ? `step ${key} is a wait: it can only be cancelled, not ${input.choice}`
              : `the pause of invocation "${named}" does not offer ${input.choice}: it offers ${offered.join(", ")}`,
          );
        }
        // A recheck that the evidence would not complete is refused before anything is written: the
        // step stays unknown, and the pause stays as it was.
        if (input.choice === "recheck" && !(await recheckCompletes(this.deps(journal), spec.invocation, key, ctx.caller))) {
          return { resolved: false };
        }
        // The answer carries the attempt it answers, so it applies to that run and not to later ones.
        const attempt = attemptsOf(journal, spec.invocation, key) - 1;
        const records = [
          this.invocationRecord(spec, "res", CORE_TYPES.invocationResolved, {
            invocation: spec.invocation,
            key,
            choice: input.choice,
            attempt,
          }, ctx.caller),
        ];
        if (input.choice === "cancel") {
          records.push(this.stateRecord(spec, "done", "cancelled"));
        }
        this.append(records);
        // Retry calls the step as a new attempt, skip continues without it.
        if (input.choice !== "cancel") this.schedule(spec);
        return { resolved: true };
      },
    });
  }

  /**
   * The action the host registers for itself: cancel the steps of an invocation under some keys.
   *
   * The cancel is written as a record first, so it holds whatever process runs the invocation
   * later. Then the calls it holds that are in flight here are aborted, and an invocation that
   * waits runs again: a wait the cancel holds ends, and the code that made it goes on. The
   * invocation itself may cancel its own steps; any other caller is the owner.
   */
  private cancelStepsAction(): AnyAction {
    return action(CANCEL_STEPS_ACTION, {
      description:
        "Cancel the steps of an invocation under some key prefixes: a step not called yet is not called, a call in flight is aborted, and each ends as cancelled.",
      input: CancelStepsInput,
      output: z.object({ aborted: z.number().int() }),
      // The cancel is written under the id of the operation: a call made again finds it and
      // writes nothing twice.
      recovery: "repeat",
      effect: "record",
      world: "niwa",
      run: async (input: z.infer<typeof CancelStepsInput>, ctx) => {
        const journal = this.requireJournal();
        const admitted = journal.get(recordId(input.invocation));
        const spec =
          admitted?.type === CORE_TYPES.invocationAdmitted ? this.specOf(journal, admitted) : undefined;
        if (spec === undefined) throw new Error(`unknown invocation "${input.invocation}"`);
        const own = ctx.caller.kind === "handler" && ctx.caller.invocation === spec.invocation;
        if (!own) requireOwner(ctx.caller, "cancels the steps of an invocation");
        const cancel = {
          invocation: spec.invocation,
          prefixes: input.prefixes,
          ...(input.except === undefined || input.except.length === 0 ? {} : { except: input.except }),
          reason: input.reason,
        };
        const id = recordId(`sc:${ctx.operationId}`);
        if (journal.get(id) === undefined) {
          this.append([{ ...this.invocationRecord(spec, "sc", CORE_TYPES.stepCancelled, cancel, ctx.caller), id }]);
        }
        const aborted = abortSteps(cancel);
        // A waiting invocation runs again, so the waits the cancel holds end; one that is running now runs
        // again if it ends waiting, since it may wait on a step the cancel holds.
        const entry = this.invocations.get(spec.invocation);
        if (this.runQueue.isRunning(spec.invocation)) this.runQueue.markStepsCancelled(spec.invocation);
        else if (entry?.state === "waiting") this.schedule(entry.spec);
        return { aborted };
      },
    });
  }

  /**
   * The action the host registers for itself: cancel an invocation in waiting, paused, or running
   * state. Authorized for the owner or the plugin that owns the invocation's handler.
   */
  private cancelInvocationAction(): AnyAction {
    return action(CANCEL_INVOCATION_ACTION, {
      description:
        "Cancel an unfinished invocation (waiting, paused, or running). Waiting and paused invocations end as done immediately; running invocations abort in-flight steps and end as done instead of parking or pausing.",
      input: CancelInvocationInput,
      output: z.object({ cancelled: z.boolean() }),
      recovery: "repeat",
      effect: "record",
      world: "niwa",
      run: async (input: z.infer<typeof CancelInvocationInput>, ctx) => {
        const journal = this.requireJournal();
        const admitted = journal.get(recordId(input.invocation));
        const spec =
          admitted?.type === CORE_TYPES.invocationAdmitted ? this.specOf(journal, admitted) : undefined;
        if (spec === undefined) throw new Error(`unknown invocation "${input.invocation}"`);
        const handlerPlugin = String(spec.handlerId).slice(0, String(spec.handlerId).lastIndexOf("/"));
        const isHandlerPlugin =
          (ctx.caller.kind === "client" &&
            ctx.caller.principal?.kind === "plugin" &&
            String(ctx.caller.principal.id) === handlerPlugin) ||
          (ctx.caller.kind === "handler" &&
            String(ctx.caller.handler).slice(0, String(ctx.caller.handler).lastIndexOf("/")) === handlerPlugin);
        if (!isHandlerPlugin) {
          if (ctx.caller.kind === "handler") {
            throw new DeniedError("only the owner or the handler's plugin cancels an invocation");
          }
          requireOwner(ctx.caller, "or the handler's plugin cancels an invocation");
        }
        if (this.invocations.isDone(spec.invocation) || this.lastState(journal, spec.invocation)?.state === "done") {
          return { cancelled: false };
        }
        if (this.runQueue.isRunning(spec.invocation)) {
          this.runQueue.markCancelling(spec.invocation);
          abortSteps({ invocation: spec.invocation, prefixes: [""], reason: "invocation cancelled" });
          return { cancelled: true };
        }
        abortSteps({ invocation: spec.invocation, prefixes: [""], reason: "invocation cancelled" });
        this.append([this.stateRecord(spec, "done", "cancelled")]);
        return { cancelled: true };
      },
    });
  }

  /**
   * The action the host registers for itself: move an unfinished invocation onto the version of
   * its plugin that is installed now.
   *
   * It is the explicit operation: nothing moves work except this call. The move is a record, so
   * a restart keeps it; the invocation then replays its recorded steps on the new code, and a
   * step the new code does not make the same way pauses it as a replay mismatch.
   */
  private moveAction(): AnyAction {
    return action(MOVE_ACTION, {
      description:
        "Move an unfinished invocation (or all invocations paused with plugin version unavailable when all: true) onto the installed version of its plugin. Work is never moved by a restart.",
      input: MoveInput,
      output: MoveOutput,
      // The record of the move is written under the id of the operation: a call made again
      // finds it and moves nothing twice.
      recovery: "repeat",
      effect: "record",
      world: "niwa",
      run: async (input: z.infer<typeof MoveInput>, ctx) => {
        requireOwner(ctx.caller, "moves an invocation onto the installed plugin version");
        const journal = this.requireJournal();
        if (input.all === true) {
          const moved: Array<{ invocation: string; from: string; to: string }> = [];
          for (const entry of [...this.invocations.unfinished()]) {
            if (entry.state !== "paused") continue;
            if (entry.reason === undefined || !entry.reason.includes("plugin version unavailable")) continue;
            if (this.runQueue.isRunning(entry.spec.invocation)) continue;
            const current = this.handlers.get(entry.spec.handlerId);
            if (current === undefined || current.version === entry.spec.version) continue;
            const spec = entry.spec;
            const move = { from: spec.version, to: current.version };
            const id = recordId(`mv:${ctx.operationId}:${spec.invocation}`);
            if (journal.get(id) === undefined) {
              this.append([
                {
                  ...this.invocationRecord(spec, "mv", CORE_TYPES.invocationMoved, { invocation: spec.invocation, ...move }, ctx.caller),
                  id,
                },
              ]);
            }
            this.schedule({ ...spec, version: current.version });
            moved.push({ invocation: spec.invocation, from: move.from, to: move.to });
          }
          return { moved };
        }
        const targetInvocation = input.invocation!;
        const admitted = journal.get(recordId(targetInvocation));
        const spec =
          admitted?.type === CORE_TYPES.invocationAdmitted ? this.specOf(journal, admitted) : undefined;
        if (spec === undefined) throw new Error(`unknown invocation "${targetInvocation}"`);
        const id = recordId(`mv:${ctx.operationId}`);
        const done = journal.get(id);
        if (done !== undefined) {
          const data = z.object({ from: z.string(), to: z.string() }).parse(done.data);
          return { from: data.from, to: data.to };
        }
        if (this.invocations.isDone(spec.invocation) || this.lastState(journal, spec.invocation)?.state === "done") {
          throw new Error(`invocation "${targetInvocation}" is done: there is nothing to move`);
        }
        const current = this.handlers.get(spec.handlerId);
        if (current === undefined) {
          throw new Error(`no installed plugin has the handler "${spec.handlerId}": there is nothing to move onto`);
        }
        if (current.version === spec.version) {
          throw new Error(`invocation "${targetInvocation}" is already on version ${spec.version}`);
        }
        if (this.runQueue.isRunning(spec.invocation)) {
          throw new Error(`invocation "${targetInvocation}" is running: move it when it waits or pauses`);
        }
        const move = { from: spec.version, to: current.version };
        this.append([
          {
            ...this.invocationRecord(spec, "mv", CORE_TYPES.invocationMoved, { invocation: spec.invocation, ...move }, ctx.caller),
            id,
          },
        ]);
        this.schedule({ ...spec, version: current.version });
        return move;
      },
    });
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
      this.positions.clear();
      this.kept.clear();
      this.invocations.clear();
      this.rebuild();
      this.resume(journal);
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
  private issue(principal: Principal, opts: { grant?: Grant; parent?: Caller }): Token {
    const doors = this.requireDoors();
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
      data: { mac: doors.macOf(secret), principal },
      actor: { kind: "host" },
      cause: null,
      root: id,
    };
    const parent = opts.parent === undefined ? undefined : this.access.parentOf(opts.parent);
    const granted = opts.grant === undefined ? [] : [this.access.grantRecord(principal, opts.grant, parent)];
    if (this.append([issued, ...granted]).length === 0) throw new Error("the token was not recorded");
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
    const standing = this.access.standing(caller);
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
  }

  private detailsOf(answer: Extract<Permit, { allowed: false }>, record: RecordId | undefined): DeniedDetails | undefined {
    if (answer.grant === undefined || answer.missing === undefined) return undefined;
    return { grant: answer.grant, missing: answer.missing, ...(record === undefined ? {} : { record }) };
  }

  issueToken(principal: Principal, opts?: { grant?: Grant; parent?: Caller }): Token {
    return this.issue(principal, opts ?? {});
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
      this.installer.name, this.uninstaller.name, this.rollbacker.name, this.releaseLister.name, this.resolver.name, this.mover.name, this.canceller.name, this.invCanceller.name,
      ...this.readers.map((reader) => reader.name), ...this.accessActionList.map((entry) => entry.name),
      ...plugins.flatMap(([, entry]) => entry.actions.map((declared) => declared.name)),
    ]);
    // What a plugin offers is read by another: an offer to a reader that is not installed would be lost.
    for (const [name, entry] of plugins) {
      for (const { key } of entry.offers) {
        // The host reads the points that name it: no plugin has to be installed to read them.
        if (key.reader !== HOST_READER && !names.has(key.reader)) {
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
        if (handler.trigger === undefined || declared.has(handler.type.name) || CORE_TYPE_NAMES.has(handler.type.name)) continue;
        const error = new MissingProvider(name, handler.name, handler.type.name, handler.trigger.provider ?? handler.type.provider);
        if (tolerateConfigured?.(error) === true) continue;
        throw error;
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

  /**
   * Restore unfinished invocations from the journal on startup before services start.
   *
   * Waiting invocations whose plugin version is installed restore their wait slots directly
   * without re-executing or replaying the handler (unless a matching record or step cancel
   * already arrived after the invocation entered waiting). Waiting invocations whose plugin
   * version is missing are scheduled so `execute()` records the "plugin version unavailable" pause.
   */
  private resume(journal: Journal): void {
    const unfinished = this.invocations.rebuild(journal);
    for (const entry of unfinished) {
      const { spec, state, stateSeq } = entry;
      // A paused invocation is unfinished: it holds its place in its subscription until it is decided.
      if (state === "paused") continue;
      if (state === "waiting") {
        const pinned = this.pinned.get(pinKey(spec.handlerId, spec.version));
        if (pinned === undefined) {
          this.schedule(spec);
          continue;
        }
        const slots = this.invocations.openSlotsOf(spec.invocation);
        const keys = this.invocations.openWaitKeysOf(spec.invocation);
        if (slots.length === 0 || keys.some((key) => cancelOf(journal, spec.invocation, key) !== undefined)) {
          this.schedule(spec);
          continue;
        }
        const after = stateSeq ?? seq(0);
        const arrived = slots.some((slot) =>
          journal.find({ type: slot.type, after }).some((row) => admits(slot.key, row.data)),
        );
        if (arrived) {
          this.schedule(spec, true);
          continue;
        }
        this.invocations.park(spec.invocation);
        continue;
      }
      this.schedule(spec);
    }
  }

  /** The spec of an invocation, read from its admitted record. */
  private specOf(
    journal: Journal,
    admitted: StoredRecord,
    known?: StoredRecord,
  ): RunSpec | undefined {
    const data = AdmittedData.safeParse(admitted.data);
    if (!data.success) return undefined;
    const woken = known ?? journal.get(recordId(data.data.record));
    if (woken === undefined) return undefined;
    const handler = handlerIdOf(data.data.handler);
    const invocation = invocationId(handler, woken.id);
    // The version it was admitted on, unless the owner moved it since: the last move wins.
    const moved = MovedData.safeParse(
      journal.find({ type: CORE_TYPES.invocationMoved, field: "invocation", equals: invocation }).at(-1)?.data,
    );
    return {
      invocation,
      handlerId: handler,
      record: woken,
      version: pluginVersion(moved.success ? moved.data.to : data.data.pluginVersion),
      key: data.data.keyed?.key,
    };
  }

  // --- admission -------------------------------------------------------------

  /** Look for new work, once after the current step of the event loop. */
  private requestPump(): void {
    if (this.pumpQueued || this.journal === undefined) return;
    this.pumpQueued = true;
    queueMicrotask(() => {
      this.pumpQueued = false;
      const journal = this.journal;
      if (journal === undefined) return;
      try {
        this.pump(journal);
      } catch (error) {
        this.fail("admission", error);
      }
    });
  }

  /**
   * Admit the records that no subscription has seen yet. Runs to the end without waiting.
   *
   * A subscription reads the records of its type after its position. A record it admits moves the
   * position in the same commit as the admission, which carries it. A record it passes over — the
   * filter does not hold, another version of the schema, a chain its own invocations caused — moves
   * the position too, by one position record for the stretch it passed with the reason of the last
   * one, so a restart does not read them again. A subscription that has as many unfinished
   * invocations as it may have stops before the next record it would admit. A keyed subscription
   * can admit records of other keys beyond a busy key, but keeps its position before the gap.
   * The admissions identify the records already served when it scans that range again.
   */
  private pump(journal: Journal): void {
    this.readSubscribers(journal);
    for (const [id, entry] of this.handlers) {
      const subscribing = entry.subscribing;
      let after = this.positions.get(id) ?? this.loadPosition(journal, id, entry);
      if (entry.until !== undefined && after >= entry.until) continue;
      let passed: { seq: Seq; reason: PassReason } | undefined;
      let gap = false;
      for (const record of journal.query({ types: entry.types, from: after })) {
        if (entry.until !== undefined && record.seq > entry.until) break;
        // The positions of subscriptions are their own bookkeeping: no subscription is woken by one, and
        // passing over one writes nothing, or two subscriptions of the family would answer each other.
        if (record.type === CORE_TYPES.subscriptionPosition) {
          if (!gap) after = record.seq;
          continue;
        }
        const reason = journal.get(recordId(invocationId(id, record.id)))?.type === CORE_TYPES.invocationAdmitted
          ? "already-admitted"
          : this.passOver(journal, id, entry, record);
        if (reason !== undefined) {
          if (!gap) {
            after = record.seq;
            passed = { seq: record.seq, reason };
          }
          continue;
        }
        const active = this.invocations.activeOf(id);
        const concurrency = subscribing.concurrency;
        let key: SubscriptionKey | undefined;
        if (typeof concurrency === "number") {
          if ((active?.size ?? 0) >= concurrency) break;
        } else {
          // When switching from numeric concurrency, let the work with no recorded key finish.
          if (active?.keys.has(undefined)) break;
          try {
            const pinned = this.pinned.get(pinKey(id, entry.version));
            if (pinned === undefined) throw new Error("the subscription has no installed handler");
            const selected: unknown = concurrency.by(pinned.type.schema.parse(record.data));
            if (typeof selected !== "string" && !(typeof selected === "number" && Number.isFinite(selected))) {
              if (selected instanceof Promise) void selected.catch(() => {});
              throw new TypeError("concurrency.by must return a string or a finite number synchronously");
            }
            key = selected;
          } catch (error) {
            this.fail(`selecting the key for ${id} on ${record.id}`, error);
            break;
          }
          if (active?.keys.has(key)) {
            gap = true;
            continue;
          }
        }
        if (!gap) after = record.seq;
        const spec = this.admit(journal, id, entry.version, record, key === undefined ? undefined : { key, cursor: after });
        this.keep(id, after);
        if (spec !== undefined) {
          this.schedule(spec);
        }
      }
      this.positions.set(id, after);
      if (passed !== undefined && passed.seq > (this.kept.get(id) ?? seq(0))) this.writePosition(id, passed.seq, passed.reason);
    }
  }

  /** Why a subscription does not admit a record of its type, or nothing when it admits it. */
  private passOver(
    journal: Journal,
    id: HandlerId,
    entry: Served,
    record: StoredRecord,
  ): PassReason | undefined {
    // A record of another version of the type is not this handler's business: it is passed over and
    // stays readable, because the journal is the history of what happened.
    if (entry.schema !== undefined && record.schema !== entry.schema) return "schema";
    if (!entry.selectors.some((one) => matchesQuery(one, record))) return "filtered";
    const chain = this.ownChain(journal, id, record);
    if (chain.length > entry.subscribing.depth) {
      if (entry.subscribing.depth === 0) return "self";
      console.error(
        `niwa: ${id} is not woken by ${record.id}: its own invocations caused it ${String(chain.length)} times, past its depth ${String(entry.subscribing.depth)} (${chain.join(" <- ")})`,
      );
      return "reentry";
    }
    return undefined;
  }

  /**
   * The records on a record's chain of causes, itself first, that the subscription's own invocations
   * wrote: what it would be woken by again if it were woken by this one. The writer is the actor: an
   * invocation writes as its handler, and so does an action it calls, even as another principal. The
   * cause alone cannot say it: every subscription that admitted a record is woken by the same one.
   */
  private ownChain(journal: Journal, id: HandlerId, record: StoredRecord): RecordId[] {
    const own: RecordId[] = [];
    for (let row: StoredRecord | undefined = record; row !== undefined; row = row.cause === null ? undefined : journal.get(row.cause)) {
      if (row.actor.kind === "handler" && row.actor.handler === id) own.push(row.id);
    }
    return own;
  }

  /** The position a subscription has kept in the journal moved to here. */
  private keep(id: HandlerId, at: Seq): void {
    if (at > (this.kept.get(id) ?? seq(0))) this.kept.set(id, at);
  }

  /** Record that a subscription has looked up to a position, and why it admitted nothing on the way. */
  private writePosition(id: HandlerId, at: Seq, reason: PassReason): void {
    this.append([
      {
        id: newRecordId("pos"),
        stream: streamId(`subscription:${id}`),
        type: CORE_TYPES.subscriptionPosition,
        schema: 1,
        data: { subscription: id, seq: at, reason },
        actor: { kind: "host" },
        cause: null,
        root: recordId(`subscription:${id}`),
      },
    ]);
    this.keep(id, at);
  }

  /** Read the positions of the subscriptions, and place the new ones where they start. */
  private placeSubscriptions(journal: Journal): void {
    this.readSubscribers(journal);
    for (const [id, entry] of this.handlers) {
      if (!this.positions.has(id)) this.loadPosition(journal, id, entry);
    }
  }

  /**
   * The subscriptions the plugins read from the journal, served as handlers are: each under the name
   * of its plugin, pinned on the plugin's version so an invocation it admitted runs after a restart.
   * One that is no longer read admits nothing more; what it admitted finishes.
   */
  private readSubscribers(journal: Journal): void {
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
              // The position of a subscriber is its own (`from`, `until`): a query that carries one says two things.
              if ((query as RecordQuery).from !== undefined) throw new TypeError("a query of a subscriber has no position: the subscriber has its own");
              const { types, filter, stream } = resolveQuery(query);
              return { ...(types === undefined ? {} : { types }), ...(filter === undefined ? {} : { filter }), ...(stream === undefined ? {} : { stream }) };
            });
          } catch (error) {
            this.fail(`reading the subscribers of "${name}"`, new TypeError(`subscriber "${one.id}": ${error instanceof Error ? error.message : String(error)}`));
            continue;
          }
          this.handlers.set(id, {
            // A query that names no type wakes on every type: so does the subscriber.
            types: selectors.some((query) => query.types === undefined || query.types.length === 0) ? [] : [...new Set(selectors.flatMap((query) => query.types ?? []))],
            selectors,
            schema: undefined,
            version: installed.version,
            handler: one.handler,
            subscribing: { ...subscribing, from: seq(one.from) },
            ...(one.until === undefined ? {} : { until: seq(one.until) }),
          });
          this.dynamic.add(id);
          this.pinned.set(pinKey(id, installed.version), {
            handler: one.handler,
            type: { kind: "record", name: recordTypeName(one.id), version: 1, schema: ANY_DATA },
          });
        }
      }
    }
    void journal;
  }

  /**
   * Commit the admission of one record by one handler. When it was admitted before, on another
   * version, the committed one wins: the invocation runs on the version it was admitted on.
   */
  private admit(
    journal: Journal,
    handler: HandlerId,
    version: PluginVersion,
    record: StoredRecord,
    keyed: { key: SubscriptionKey; cursor: Seq } | undefined,
  ): RunSpec | undefined {
    const invocation = invocationId(handler, record.id);
    const admitted: NewRecord = {
      id: recordId(invocation),
      stream: streamId(`invocation:${invocation}`),
      type: CORE_TYPES.invocationAdmitted,
      schema: 1,
      data: {
        invocation,
        handler,
        record: record.id,
        recordSeq: record.seq,
        recordType: record.type,
        pluginVersion: version,
        ...(keyed === undefined ? {} : { keyed }),
      },
      actor: { kind: "host" },
      cause: record.id,
      root: record.root,
    };
    let committed: StoredRecord | undefined;
    try {
      committed = this.append([admitted])[0];
    } catch (error) {
      if (!(error instanceof IntegrityError)) throw error;
      committed = journal.get(admitted.id);
    }
    return committed === undefined ? undefined : this.specOf(journal, committed, record);
  }

  /**
   * The position of a subscription, from the journal: the farthest position it committed, through
   * a position record or an admission. A subscription with neither starts at the beginning,
   * or where the journal is now, written down once so a restart does not move it.
   */
  private loadPosition(journal: Journal, id: HandlerId, entry: Served): Seq {
    const { types, subscribing: { from, concurrency } } = entry;
    let position = seq(0);
    let known = false;
    const last = PositionData.safeParse(
      journal.find({ type: CORE_TYPES.subscriptionPosition, field: "subscription", equals: id }).at(-1)?.data,
    );
    if (last.success) {
      position = seq(last.data.seq);
      known = true;
    }
    const rows = journal.find({ type: CORE_TYPES.invocationAdmitted, field: "handler", equals: id });
    for (const row of rows) {
      const data = AdmittedWithPosition.safeParse(row.data);
      if (!data.success) continue;
      if (!selectsType({ types }, data.data.recordType)) continue;
      known = true;
      const cursor = data.data.keyed?.cursor ?? data.data.recordSeq;
      if (cursor > position) position = seq(cursor);
    }
    if (!known && typeof from === "number") position = from;
    this.positions.set(id, position);
    this.keep(id, position);
    // A keyed subscription can encounter a gap before its first admission (a selector can fail).
    // Keep its starting position even then, so `now` does not skip that gap on restart.
    if (!known && (typeof concurrency !== "number" || (from === "now" && journal.query({ types }, 1).length > 0))) {
      if (from === "now") position = journal.last();
      this.positions.set(id, position);
      this.writePosition(id, position, "installed");
    }
    return position;
  }

  // --- running ---------------------------------------------------------------

  /** Run an invocation, or run it once more after the current run when it is running. */
  private schedule(spec: RunSpec, woken = false): void {
    this.runQueue.schedule(spec, woken, {
      isDone: (id) => this.invocations.isDone(id),
      isOpen: () => this.journal !== undefined,
      run: (nextSpec, nextWoken) => this.execute(nextSpec, nextWoken),
    });
  }

  /** One run of an invocation. Never throws: what goes wrong is written down or reported. */
  private async execute(spec: RunSpec, woken: boolean): Promise<void> {
    const journal = this.journal;
    if (journal === undefined) return;
    if (this.invocations.isDone(spec.invocation)) return;
    if (this.runQueue.isCancelling(spec.invocation)) {
      this.append([this.stateRecord(spec, "done", "cancelled")]);
      return;
    }
    this.invocations.unparkById(spec.invocation);
    try {
      const pinned = this.pinned.get(pinKey(spec.handlerId, spec.version));
      if (pinned === undefined) {
        if (this.runQueue.isCancelling(spec.invocation)) {
          this.append([this.stateRecord(spec, "done", "cancelled")]);
          return;
        }
        this.append([
          this.stateRecord(
            spec,
            "paused",
            `plugin version unavailable: version ${spec.version} of ${spec.handlerId} is not kept; move it onto the installed version with ${MOVE_ACTION}, or cancel it`,
            ["cancel"],
          ),
        ]);
        return;
      }
      const before = journal.last();
      const result = await runInvocation(this.deps(journal), {
        id: spec.invocation,
        handlerId: spec.handlerId,
        record: spec.record,
        handler: pinned.handler,
        parse: (data: unknown) => pinned.type.schema.parse(data),
        woken,
      });
      if (this.runQueue.isCancelling(spec.invocation)) {
        if (result !== "done" && !this.invocations.isDone(spec.invocation)) {
          this.append([this.stateRecord(spec, "done", "cancelled")]);
        }
        return;
      }
      if (result === "waiting") {
        if (this.runQueue.consumeStepsCancelled(spec.invocation)) {
          this.invocations.unparkById(spec.invocation);
          this.schedule(spec);
        } else if (!this.runQueue.willRunAgain(spec.invocation)) {
          this.parkAfterRun(journal, spec, before);
        }
      } else {
        this.runQueue.consumeStepsCancelled(spec.invocation);
      }
    } catch (error) {
      if (this.journal === undefined) return; // the host is closed: nothing to say it to
      if (error instanceof LostOwnership) {
        this.fail(`running ${spec.invocation}`, error);
        return;
      }
      if (this.runQueue.isCancelling(spec.invocation)) {
        try {
          if (!this.invocations.isDone(spec.invocation)) {
            this.append([this.stateRecord(spec, "done", "cancelled")]);
          }
        } catch (writeError) {
          this.fail(`cancelling ${spec.invocation}`, writeError);
        }
        return;
      }
      // Any other failure of the host is recorded as a pause, so an owner sees it.
      const reason = `host error: ${error instanceof Error ? error.message : String(error)}`;
      try {
        this.append([this.stateRecord(spec, "paused", reason)]);
      } catch (writeError) {
        this.fail(`recording the failure of ${spec.invocation}`, writeError);
      }
    }
  }

  /**
   * Ensure a waiting invocation is parked after `runInvocation` returns `"waiting"`.
   *
   * On a quiet wake no `niwa.invocation.state` record is written, so `publish()` did not re-index
   * its wait slots; parking here restores them. If a matching record arrived while the invocation
   * ran, wake it immediately instead of parking.
   */
  private parkAfterRun(journal: Journal, spec: RunSpec, before: Seq): void {
    const slots = this.invocations.openSlotsOf(spec.invocation);
    if (slots.length === 0) return;
    const arrived = slots.some((slot) =>
      journal.find({ type: slot.type, after: before }).some((row) => admits(slot.key, row.data)),
    );
    if (arrived) {
      this.invocations.unparkById(spec.invocation);
      this.schedule(spec, true);
      return;
    }
    this.invocations.park(spec.invocation);
  }

  private invocationRecord(
    spec: RunSpec,
    prefix: string,
    type: RecordTypeName,
    data: object,
    actor: Caller = { kind: "host" },
  ): NewRecord {
    return {
      id: newRecordId(prefix),
      stream: streamId(`invocation:${spec.invocation}`),
      type,
      schema: 1,
      data,
      actor,
      cause: spec.record.id,
      root: spec.record.root,
    };
  }

  private stateRecord(spec: RunSpec, state: string, reason: string, choices?: string[]): NewRecord {
    return this.invocationRecord(spec, "st", CORE_TYPES.invocationState, {
      invocation: spec.invocation,
      state,
      reason,
      ...(choices === undefined ? {} : { choices }),
    });
  }

  private deps(journal: Journal): RunnerDeps {
    return {
      journal,
      artifacts: this.artifacts,
      now: () => this.clock.now(),
      append: (records) => this.append(records),
      appendAll: (entries, batch) => this.appendAll(entries, batch),
      resolveAction: (name) => this.resolveActionByName(name),
      standingOf: (caller) => this.access.standing(caller),
      emit: async (action, caller, entries, batch, claim) => this.emitAs(action, caller, entries, batch, claim),
      emitSync: (action, caller, entries, batch, claim) => this.emitAs(action, caller, entries, batch, claim),
      actionDb: (emit) => this.makeActionDb(emit),
      admitEmit: (caller, name, data) => {
        const declared = this.declaredType(name);
        if (declared === undefined) throw new UnknownType(name);
        this.permitEmit(caller, name);
        const parsed = declared.schema.safeParse(data);
        if (!parsed.success) throw new ValidationError(`the data of "${name}" is not valid`, parsed.error.issues);
        return { data: parsed.data, version: declared.version };
      },
    };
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
   * Every record reaches the feeds before anything reacts: a reaction writes records of its own,
   * and those must not overtake the rest of this commit.
   */
  private publish(records: StoredRecord[]): void {
    for (const wake of [...this.commitWaiters]) wake();
    for (const feed of this.feeds) {
      for (const record of records) feed.push(record);
    }
    let needPump = false;
    for (const record of records) {
      const { releasedSlot } = this.invocations.fold(record, (id) => this.journal?.get(id));
      if (releasedSlot) needPump = true;
    }
    for (const listener of this.commitListenersSnapshot()) {
      try {
        listener(records);
      } catch (error) {
        this.fail("commit listener", error);
      }
    }
    for (const record of records) {
      if (CORE_TYPE_NAMES.has(record.type)) {
        // A closed grant is the one core record that plugins react to: they stop what it covered.
        if (record.type === CORE_TYPES.accessClosed) needPump = true;
        continue;
      }
      for (const spec of this.invocations.waitersOf(record)) {
        this.invocations.unparkById(spec.invocation);
        this.schedule(spec, true);
      }
      needPump = true;
    }
    if (needPump) this.requestPump();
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

  /** What niwa is: the actions and record types the loaded plugins declared. */
  async describe(): Promise<Description> {
    return buildDescription({ actions: this.allActions(), types: this.types.values() });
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
  ): Promise<O> {
    const result = await this.outsideCall<I, O, In>(caller, target, input, atDoor, reason, made, signal);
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
  ): Promise<OutsideCall<O>> {
    const name = targetName(target);
    const found = this.actionOf(name);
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
    const standing = atDoor ? this.access.standing(caller) : undefined;
    const decision = await decide({
      action: found,
      input,
      caller,
      ...(standing === undefined ? {} : { standing, ask: this.askOwner() }),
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
          cause: tail?.id ?? null,
          root: tail?.root ?? id,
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
      // A call the caller can cancel is aborted with it, as a step's call is with the step.
      ...(signal === undefined ? {} : { signal }),
      ...(decision.access?.allowed === true && decision.access.answered !== undefined ? { answered: decision.access.answered } : {}),
      // A call outside an invocation starts a chain of its own: the first record has no cause
      // and is its own root, and the later ones of the same call belong to it. Every record
      // after the first hangs on the one before it, so the trace down from the root reaches
      // all of them.
      emit: async (type, data) => outsideEmitSync.emit(type, data),
      emitAll: async (entries) => outsideEmitSync.emitAll(entries),
      // A call outside an invocation has no invocation to suspend, so it cannot wait. The
      // answer is looked for and its absence is reported: the caller asked for something that
      // is not there, and that is said rather than waited for.
      wait: async <T>(type: RecordType<T>, query?: WaitQuery<T>): Promise<Waited<T>> => {
        const entry = { type, ...(query?.filter === undefined ? {} : { filter: query.filter }) };
        const found = findWaited(this.requireJournal(), [entry], query?.from ?? seq(0));
        if (found === undefined) throw new Error(`no record of "${type.name}" has arrived`);
        return { data: found.data as T, at: found.at };
      },
      // A call outside an invocation cannot wait either: the answer is looked for and its
      // absence is reported. The oldest record of the types that matches is the answer.
      waitAnyOf: async <Entries extends readonly WaitEntry<any>[]>(
        entries: Entries,
        opts?: { readonly from?: Seq },
      ): Promise<AnyWaited<Entries[number]["type"]>> => {
        const found = findWaited(this.requireJournal(), entries, opts?.from ?? seq(0));
        if (found !== undefined) return found as AnyWaited<Entries[number]["type"]>;
        throw new Error(`no record of ${entries.map((entry) => `"${entry.type.name}"`).join(" or ")} has arrived`);
      },
      // A call made inside a call outside an invocation is a call outside an invocation too:
      // there is no invocation to record it in, so it goes through the same point as any other
      // call, with the same caller — and it stops with the caller's cancellation, as the call
      // it was made by does.
      step: this.outsideStep(
        caller,
        signal,
        made === undefined ? undefined : { operation, ...(made.actor === undefined ? {} : { actor: made.actor }) },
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

  /**
   * The step an action is given outside an invocation.
   *
   * There is no invocation to record the call in, so it is a direct call: it goes through the
   * same point as any other call, with the same caller, and it is not durable — as direct calls
   * are today. The records it writes hang on the record before it, as the records of any other
   * call outside an invocation do.
   */
  private outsideStep(caller: Caller, signal?: AbortSignal, parent?: { operation: OperationId; actor?: Caller }): ActionStep {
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
    ): Promise<O> => {
      const result = await this.outsideCall<I, O, In>(caller, target, input, false, undefined, childMade(), signal);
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
      ): Promise<Outcome<O>> => {
        let result: Awaited<ReturnType<typeof this.outsideCall<I, O, In>>>;
        try {
          result = await this.outsideCall<I, O, In>(caller, target, input, false, undefined, childMade(), signal);
        } catch (error) {
          // An error the caller catches belongs to the code that called the action, here as in an
          // invocation.
          if (error instanceof CatchableError) throw error;
          // An action that throws is a failed outcome, as it is for a step inside an invocation:
          // the code asked for the outcome, not for an exception. It may have done something unless it
          // says it sent nothing.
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
          // The body never started: nothing can have happened.
          case "invalid-input":
            return { status: "failed", error: result.message, effectPossible: false };
          // The body ran and its answer was refused: what it did may have happened.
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
    for (const feed of this.feeds) feed.close();
    this.feeds.clear();
    this.liveBus.close();
    this.invocations.clearWaits();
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
    switch (message.op) {
      case "hello":
        if (connection.greet(message.client, this.doors?.holderOf(message.token))) {
          connection.send({ id: message.id, ok: true, value: { client: connection.caller } });
        } else {
          refuse(connection, message.id, new Error("this connection said hello already"));
        }
        return;
      case "call": {
        const { action: target, input, operation } = message;
        return reply(connection, message.id, async () => {
          // The right to cancel this call is held from the moment the work starts, so a cancel that
          // follows the call onto the wire finds it; it is given up when the call ends, whatever it ended with.
          const cancelled = new AbortController();
          connection.cancellable.set(message.id, cancelled);
          try {
            // The work is awaited, not handed back: the finally below runs when the work ends, not
            // when it starts, so a cancel that comes while it runs still finds its controller.
            if (operation === undefined) {
              return await this.runAction(caller, target, input, true, message.reason, undefined, cancelled.signal);
            }
            this.operations.requireNamed(connection.isNamed, operation);
            const recovery = this.actionOf(target)?.recovery;
            return await this.operations.once(caller, operation, target, input, recovery, (id, began, actor) =>
              this.runAction(caller, target, input, true, message.reason, { operation: id, began, actor }, cancelled.signal),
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
      case "describe":
        return reply(connection, message.id, () => this.describe());
      case "live.send": {
        const { channel, data } = message;
        return reply(connection, message.id, async () => {
          this.liveBus.send(channel, { channel, data });
          return null;
        });
      }
      case "live.subscribe": {
        const { id, channel } = message;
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
  connection.send({
    id,
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    code: error instanceof NotSent ? error.code : error instanceof Error ? error.name : undefined,
    ...(error instanceof RecordRefused ? {refusal: {
      code: error.code, reason: error.reason, entity: error.entity, recordType: error.recordType, audit: error.audit,
    }} : {}),
    ...(error instanceof DeniedError && error.denied !== undefined ? { denied: error.denied } : {}),
    ...(hints === undefined ? {} : { hints }),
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
