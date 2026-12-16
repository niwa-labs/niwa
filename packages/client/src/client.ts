/**
 * client.ts — the client side of the niwa wire (see wire.ts for the framing).
 *
 * The call connection carries `emit`, `call`, `trace` and `causes` as request/response pairs
 * keyed by a numeric id; it is reopened on the next call when the host went away. Every
 * subscription has its own socket, where the host streams `{ id, record }`. A subscription
 * keeps the seq of the last record it queued and resubscribes from exactly there after a
 * drop, so the consumer sees no gap and no duplicate.
 */

import type { z } from "zod";

import { expandHome } from "./home.ts";
import { MAX_QUEUED_FRAMES, channelName, frameFor } from "./live.ts";
import { RetryPause } from "./pause.ts";
import { CallError, RecordRefused, RecordQuerySchema, resolveQuery, seq, targetName } from "@niwa-labs/core";
import type {
  ActionTarget,
  CallOptions,
  Action,
  ActionName,
  ClientId,
  DescribeOptions,
  Description,
  EmitOptions,
  EmitBatch,
  LiveFrame,
  PartialDescription,
  RecordReadQuery,
  RecordQuery,
  ResolvedQuery,
  RecordId,
  RecordType,
  RecordTypeName,
  Seq,
  StoredRecord,
  StreamId,
  TracedRecord,
  Token,
} from "@niwa-labs/core";
import type { LiveSubscription, NiwaApi, RecordFeed } from "./client-types.ts";
import {
  clientMessageSchema,
  decodeHostMessage,
  descriptionSchema,
  encode,
  lineDecoder,
  partialDescriptionSchema,
  socketPath,
  storedRecordSchema,
  tracedRecordSchema,
  type DiagnosticHint,
  type HostMessage,
} from "./wire.ts";

/**
 * Records a subscription holds for a consumer that reads slowly. Past this the socket is
 * dropped; the cursor stays at the last queued record, so nothing is lost, and the
 * subscription reconnects once the consumer has drained the queue to half of it.
 */
const MAX_QUEUED_RECORDS = 1024;

/** An error reported by the host: `code` is the host's error code or class name (`box-refused`, `UnknownType`, …). */
export class HostError extends Error {
  readonly code: string | undefined;
  /** Set when a grant refused the call: whose grant, and the rule it lacks. */
  readonly denied: { readonly grant: string; readonly missing: string; readonly record?: string } | undefined;
  /** Structured diagnostic hints attached to the failure, when available. */
  readonly hints: readonly DiagnosticHint[] | undefined;

  constructor(message: string, code?: string, denied?: HostError["denied"], hints?: HostError["hints"]) {
    super(message);
    this.name = "HostError";
    this.code = code;
    this.denied = denied;
    this.hints = hints;
  }
}

const CLOSED_MESSAGE = "the connection to the niwa host is closed";

function asError(error: unknown): Error {
  return error instanceof Error ? error : new HostError(String(error));
}

/** The error a cancelled call rejects with: the signal's own reason when it has one. */
function cancelledOf(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("the call was cancelled");
  error.name = "AbortError";
  return error;
}

type ClientMessageInput = z.input<typeof clientMessageSchema>;

/** Read what the host returned with a schema, or refuse it. */
function parseReturned<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HostError(`the host did not return ${what}`);
  return parsed.data;
}

function parseList<S extends z.ZodType>(schema: S, value: unknown, what: string): Array<z.output<S>> {
  if (!Array.isArray(value)) throw new HostError(`the host did not return ${what}`);
  return value.map((entry) => parseReturned(schema, entry, what));
}

/** A query as the wire carries it: plain lists. */
function onWire(query: ResolvedQuery): { types?: string[]; filter?: Record<string, never>; stream?: string; from?: number } {
  return {
    ...(query.types === undefined ? {} : { types: [...query.types] }),
    ...(query.filter === undefined ? {} : { filter: query.filter as Record<string, never> }),
    ...(query.stream === undefined ? {} : { stream: query.stream }),
    ...(query.from === undefined ? {} : { from: query.from }),
  };
}

/** Refuse a query the wire does not accept, with the reason. */
function checkQuery(query: ResolvedQuery): void {
  const parsed = RecordQuerySchema.safeParse(onWire(query));
  if (parsed.success) return;
  const why = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
  throw new HostError(`the query is not one the wire accepts: ${why}`);
}

interface PendingCall {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** A static token or a provider called fresh each time a socket opens (for owner-token reload on reconnect). */
export type TokenSource = Token | (() => Token | undefined);

function resolveToken(source: TokenSource | undefined): Token | undefined {
  if (typeof source !== "function") return source;
  try {
    return source();
  } catch {
    return undefined;
  }
}

interface ConnectionOptions {
  readonly home: string;
  readonly client: ClientId;
  /** The token the connection shows in `hello`; without one it is a plain client. */
  readonly token: TokenSource | undefined;
  /** Called for every record of a subscription opened on this connection. */
  readonly onRecord?: (record: StoredRecord) => void;
  /** Called for every live frame of a live subscription opened on this connection. */
  readonly onFrame?: (frame: LiveFrame) => void;
  /**
   * Called when the connection dies for good: the host refused it, or sent something this
   * client cannot read. A plain drop is not fatal — a subscription reconnects from it.
   */
  readonly onFatal?: (error: Error) => void;
}

/** One socket to the host: it owns the request ids, the pending replies and the decoder. */
class WireConnection {
  private readonly options: ConnectionOptions;
  private readonly decoder: (chunk: Uint8Array | string) => void;
  private readonly pending = new Map<number, PendingCall>();
  /** Ids of subscriptions: a refusal of one of these is fatal, not a failed call. */
  private readonly subscriptionIds = new Set<number>();
  private readonly encoder = new TextEncoder();
  private readonly helloId = 1;
  private readonly donePromise: Promise<void>;
  private resolveDone: () => void = () => undefined;
  private socket: Bun.Socket | null = null;
  /** Bytes the full socket did not take yet; counted in bytes, never cut inside a character. */
  private outgoing: Uint8Array = new Uint8Array(0);
  private nextId = this.helloId + 1;
  private isClosed = false;
  /** Why the connection is not usable, when the host named a reason. */
  private lastError: Error | null = null;

  constructor(options: ConnectionOptions) {
    this.options = options;
    this.decoder = lineDecoder((message) => this.handleMessage(message), {
      // A line this client cannot frame or parse is half-understood: end the connection.
      onError: (error) => this.die(error, true),
    });
    this.donePromise = new Promise<void>((resolve) => {
      this.resolveDone = resolve;
    });
  }

  /** Resolves when the connection is gone (closed by us or by the host). */
  get done(): Promise<void> {
    return this.donePromise;
  }

  get isOpen(): boolean {
    return !this.isClosed;
  }

  /** Open the socket and say hello. Rejects when the host is not reachable. */
  async open(): Promise<void> {
    const socket = await Bun.connect({
      unix: socketPath(expandHome(this.options.home)),
      socket: {
        data: (_socket, chunk) => {
          this.decoder(chunk);
        },
        close: () => {
          this.die();
        },
        error: (_socket, error) => {
          this.die(error);
        },
        end: () => {
          this.die();
        },
        drain: () => {
          if (!this.flush()) this.die();
        },
      },
    });
    if (this.isClosed) {
      socket.end();
      return;
    }
    this.socket = socket;
    try {
      const token = resolveToken(this.options.token);
      this.send({
        id: this.helloId,
        op: "hello",
        client: this.options.client,
        ...(token === undefined ? {} : { token }),
      });
    } catch (error) {
      // A hello that cannot be built or written leaves a connection nobody holds: close it.
      this.die();
      throw error;
    }
  }

  /**
   * One request/response exchange: `build` gets a fresh request id; the reply is matched by it.
   *
   * A `signal` cancels the exchange from this side: the host is told to stop the work it can stop,
   * and the answer that may still come back for the id is left unmatched. A request that carries
   * none waits as before.
   */
  request(build: (id: number) => ClientMessageInput, signal?: AbortSignal): Promise<unknown> {
    if (this.isClosed) return Promise.reject(this.closedError());
    if (signal?.aborted) return Promise.reject(cancelledOf(signal));
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const settle = (): void => {
        signal?.removeEventListener("abort", cancel);
      };
      const cancel = (): void => {
        if (!this.pending.delete(id)) return;
        settle();
        // The host is told to stop the work; a connection that is already gone has nothing to cancel.
        try {
          this.send({ id, op: "cancel" });
        } catch {
          // The cancel is only a kindness to the host: the caller has its refusal.
        }
        reject(cancelledOf(signal!));
      };
      this.pending.set(id, {
        resolve: (value) => {
          settle();
          resolve(value);
        },
        reject: (error) => {
          settle();
          reject(error);
        },
      });
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        this.send(build(id));
      } catch (error) {
        this.pending.delete(id);
        settle();
        reject(asError(error));
      }
    });
  }

  /**
   * Subscribe to the records that answer a query: the history after its position, then the live ones. Resolves when the host
   * accepted the subscription, before any record; a refusal ends the connection and rejects.
   */
  subscribe(query: ResolvedQuery): Promise<void> {
    const id = this.nextId++;
    this.subscriptionIds.add(id);
    return new Promise<void>((resolve, reject) => {
      this.pending.set(id, { resolve: () => resolve(), reject });
      try {
        this.send({ id, op: "since", query: onWire(query) });
      } catch (error) {
        this.pending.delete(id);
        reject(asError(error));
      }
    });
  }

  /**
   * Subscribe to the live frames of a channel. Resolves when the host answered: it registered
   * the listener before it did, so a frame sent after this is received. Rejects when the
   * connection ended or the host refused first.
   */
  subscribeLive(channel: string): Promise<void> {
    const id = this.nextId++;
    this.subscriptionIds.add(id);
    return new Promise<void>((resolve, reject) => {
      this.pending.set(id, { resolve: () => resolve(), reject });
      try {
        this.send({ id, op: "live.subscribe", channel });
      } catch (error) {
        this.pending.delete(id);
        reject(asError(error));
      }
    });
  }

  /** Close the connection. Pending calls reject. */
  close(): void {
    this.die();
  }

  /** The wire's own client schema checks every message, so a message built wrong is caught here. */
  private send(input: ClientMessageInput): void {
    if (this.socket === null) throw this.closedError();
    let message: z.output<typeof clientMessageSchema>;
    try {
      message = clientMessageSchema.parse(input);
    } catch (error) {
      throw new HostError(`the client built a message the wire does not accept: ${asError(error).message}`);
    }
    const bytes = this.encoder.encode(encode(message));
    const joined = new Uint8Array(this.outgoing.length + bytes.length);
    joined.set(this.outgoing, 0);
    joined.set(bytes, this.outgoing.length);
    this.outgoing = joined;
    if (!this.flush()) {
      // A write that failed leaves bytes of a request nobody will answer: the connection ends with
      // them, and every request on it fails, so none starts after its caller was told it failed.
      this.die();
      throw this.closedError();
    }
  }

  /** Write as much of the waiting bytes as the socket takes; false when the socket is gone. */
  private flush(): boolean {
    const socket = this.socket;
    if (socket === null) return true;
    try {
      while (this.outgoing.length > 0) {
        const written = socket.write(this.outgoing);
        if (written < 0) return false;
        if (written === 0) return true; // full: the rest waits for the drain
        this.outgoing = this.outgoing.subarray(written);
      }
      return true;
    } catch {
      return false;
    }
  }

  private handleMessage(message: unknown): void {
    if (this.isClosed) return; // the rest of a chunk that was read after the connection ended
    let decoded: HostMessage;
    try {
      decoded = decodeHostMessage(message);
    } catch (error) {
      this.die(asError(error), true);
      return;
    }

    if ("record" in decoded) {
      this.options.onRecord?.(decoded.record);
      return;
    }

    if ("frame" in decoded) {
      this.options.onFrame?.({ channel: decoded.frame.channel, data: decoded.frame.data });
      return;
    }

    const pending = this.pending.get(decoded.id);
    if (decoded.ok) {
      this.pending.delete(decoded.id);
      pending?.resolve(decoded.value);
      return;
    }
    const error = decoded.refusal
      ? new RecordRefused(decoded.refusal.code, decoded.refusal.reason, decoded.refusal.entity, decoded.refusal.recordType, decoded.refusal.audit, false)
      : decoded.details !== undefined
        ? new CallError(decoded.details)
        : new HostError(decoded.error, decoded.code, decoded.denied, decoded.hints);
    if (decoded.id === this.helloId || this.subscriptionIds.has(decoded.id)) {
      // The host will not talk to this client, or refused the subscription: retrying would spin.
      this.die(error, true);
      return;
    }
    this.pending.delete(decoded.id);
    pending?.reject(error);
  }

  /** The connection ends: every pending call is rejected at once, so nobody waits on a corpse. */
  private die(error?: Error, fatal = false): void {
    if (this.isClosed) return;
    this.isClosed = true;
    if (error !== undefined) this.lastError = error;
    const reason = this.closedError();
    for (const pending of this.pending.values()) pending.reject(reason);
    this.pending.clear();
    const socket = this.socket;
    this.socket = null;
    this.outgoing = new Uint8Array(0);
    try {
      socket?.end();
    } catch {
      // The socket is already gone.
    }
    this.resolveDone();
    if (fatal && error !== undefined) this.options.onFatal?.(error);
  }

  private closedError(): Error {
    return this.lastError ?? new HostError(CLOSED_MESSAGE);
  }
}

interface SubscriptionOptions {
  readonly home: string;
  readonly client: ClientId;
  readonly token: TokenSource | undefined;
  /** The records the consumer asked for; the cursor starts at the query's position. */
  readonly query: ResolvedQuery;
  /** Called once when the subscription is over (closed or failed). */
  readonly onDone: () => void;
}

/**
 * A live view of the journal. It owns the cursor — the last seq that was queued — and on a
 * drop reconnects and resubscribes from it, which makes the stream gapless and duplicate-free.
 */
class RecordSubscription {
  private readonly options: SubscriptionOptions;
  private readonly queue: StoredRecord[] = [];
  private readonly waiters: Array<() => void> = [];
  private cursor: Seq;
  private connection: WireConnection | null = null;
  private runner: Promise<void> | null = null;
  private failure: Error | null = null;
  private isClosed = false;
  private finished = false;
  /** Set while the connection is held off because the queue is full. */
  private resume: (() => void) | null = null;
  /** The wait before the next attempt; a close ends it at once. */
  private readonly pause = new RetryPause();
  private readonly accepted: Promise<void>;
  private markReady: () => void = () => undefined;
  private refuseReady: (error: Error) => void = () => undefined;

  constructor(options: SubscriptionOptions) {
    this.options = options;
    this.cursor = options.query.from ?? seq(0);
    this.accepted = new Promise<void>((resolve, reject) => {
      this.markReady = resolve;
      this.refuseReady = reject;
    });
    // A subscription nobody waits on for readiness must not report its refusal as unhandled.
    this.accepted.catch(() => undefined);
  }

  /** Return closes the socket even if a next call is waiting for a commit. */
  iterate(): RecordFeed & AsyncIterableIterator<StoredRecord> {
    const records = this.readRecords();
    const subscription = this;
    return {
      [Symbol.asyncIterator]() { return this; },
      next: () => records.next(),
      return: () => {
        this.close();
        return records.return();
      },
      get ready() {
        subscription.start();
        return subscription.accepted;
      },
    };
  }

  /** Open the subscription if it is not open: reading a record or asking whether it is ready does. */
  private start(): void {
    if (!this.isClosed) this.runner ??= this.run();
  }

  /** The records, in order, until the subscription closes. */
  private async *readRecords(): AsyncGenerator<StoredRecord, void, undefined> {
    if (this.isClosed) return;
    this.start();
    try {
      for (;;) {
        const record = this.queue.shift();
        if (record !== undefined) {
          if (this.queue.length < MAX_QUEUED_RECORDS / 2) this.release();
          yield record;
          continue;
        }
        if (this.failure !== null) throw this.failure;
        if (this.isClosed) return;
        await new Promise<void>((resolve) => this.waiters.push(resolve));
      }
    } finally {
      this.close();
    }
  }

  /** Stop the subscription: the iterator ends and the socket is closed. */
  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.closeConnection();
    this.pause.cancel();
    this.refuseReady(this.failure ?? new HostError(CLOSED_MESSAGE));
    this.release();
    this.wake();
    this.finish();
  }

  private async run(): Promise<void> {
    try {
      await this.loop();
    } catch (error) {
      this.fail(asError(error));
    }
  }

  /** Keep one connection alive: every drop leads to a fresh one, resubscribed from the cursor. */
  private async loop(): Promise<void> {
    while (!this.isClosed) {
      const connection = await this.open();
      if (this.isClosed) {
        connection?.close();
        return;
      }
      if (connection !== null) {
        this.connection = connection;
        try {
          // A reconnect asks for the same query from where the stream got to: no gap, no duplicate.
          await connection.subscribe({ ...this.options.query, from: this.cursor });
          this.markReady();
          await connection.done;
        } catch {
          // The write failed: the socket is gone; the next round reconnects.
        }
        this.closeConnection();
        if (this.queue.length >= MAX_QUEUED_RECORDS && !(await this.waitForRoom())) return;
      }
      if (!(await this.waitBeforeRetry())) return;
    }
  }

  /** Open a subscription socket; null when the host is not reachable. */
  private async open(): Promise<WireConnection | null> {
    const connection = new WireConnection({
      home: this.options.home,
      client: this.options.client,
      token: this.options.token,
      onRecord: (record) => {
        this.onRecord(record);
      },
      onFatal: (error) => {
        this.fail(error);
      },
    });
    try {
      await connection.open();
      return connection;
    } catch {
      return null;
    }
  }

  /** Wait before the next attempt; false when the subscription was closed. */
  private async waitBeforeRetry(): Promise<boolean> {
    if (this.isClosed) return false;
    await this.pause.wait();
    return !this.isClosed;
  }

  /** Wait until the consumer has drained the queue; false when the subscription was closed. */
  private async waitForRoom(): Promise<boolean> {
    if (this.isClosed) return false;
    await new Promise<void>((resolve) => {
      this.resume = resolve;
    });
    return !this.isClosed;
  }

  private release(): void {
    const resume = this.resume;
    this.resume = null;
    resume?.();
  }

  private onRecord(record: StoredRecord): void {
    if (this.isClosed) return;
    // The cursor only moves forward: a record at or below it was delivered already — the
    // host resumes after the cursor, so a boundary record can arrive twice.
    if (record.seq <= this.cursor) return;
    if (this.queue.length >= MAX_QUEUED_RECORDS) {
      // The consumer is too slow. The record is not queued and the cursor does not move, so
      // the resubscribe after the drain starts exactly here.
      this.closeConnection();
      return;
    }
    this.cursor = record.seq;
    this.queue.push(record);
    this.wake();
  }

  private fail(error: Error): void {
    if (this.failure !== null) return;
    this.failure = error;
    this.close();
  }

  /** Tell the owner once that this subscription is over, so it is not kept in its set. */
  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.options.onDone();
  }

  private closeConnection(): void {
    const connection = this.connection;
    this.connection = null;
    connection?.close();
  }

  private wake(): void {
    for (const resolve of this.waiters.splice(0)) resolve();
  }
}

interface ChannelSubscriptionOptions {
  readonly home: string;
  readonly client: ClientId;
  readonly token: TokenSource | undefined;
  readonly channel: string;
  /** Called once when the subscription is over (closed or failed). */
  readonly onDone: () => void;
}

/**
 * A view of one channel over one socket. A live frame is not a record: there is no cursor and
 * no history, and the frames sent while the socket was down are missed. A drop is not fatal; the
 * subscription reconnects and listens again.
 *
 * The socket opens when the subscription is made, not when it is first read, and `ready` says when
 * the host has registered the listener.
 */
class ChannelSubscription {
  private readonly options: ChannelSubscriptionOptions;
  private readonly queue: LiveFrame[] = [];
  private readonly waiters: Array<() => void> = [];
  private connection: WireConnection | null = null;
  private failure: Error | null = null;
  private isClosed = false;
  private finished = false;
  private readonly pause = new RetryPause();
  readonly ready: Promise<void>;
  private markReady: () => void = () => undefined;
  private refuseReady: (error: Error) => void = () => undefined;

  constructor(options: ChannelSubscriptionOptions) {
    this.options = options;
    this.ready = new Promise<void>((resolve, reject) => {
      this.markReady = resolve;
      this.refuseReady = reject;
    });
    // A subscription nobody waits on for readiness must not report its refusal as unhandled.
    this.ready.catch(() => undefined);
  }

  /** Open the socket and keep it open until the subscription is closed. */
  start(): void {
    void this.run();
  }

  /** Return closes the socket even if a next call is waiting on a quiet channel. */
  iterate(): LiveSubscription {
    const frames = this.readFrames();
    return {
      [Symbol.asyncIterator]() { return this; },
      next: () => frames.next(),
      return: () => {
        this.close();
        return frames.return();
      },
      ready: this.ready,
    };
  }

  /** The frames, in order, until the subscription closes. */
  private async *readFrames(): AsyncGenerator<LiveFrame, void, undefined> {
    try {
      for (;;) {
        const frame = this.queue.shift();
        if (frame !== undefined) {
          yield frame;
          continue;
        }
        if (this.failure !== null) throw this.failure;
        if (this.isClosed) return;
        await new Promise<void>((resolve) => this.waiters.push(resolve));
      }
    } finally {
      this.close();
    }
  }

  /** Stop the subscription: the iterator ends and the socket is closed. */
  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.closeConnection();
    this.pause.cancel();
    this.refuseReady(this.failure ?? new HostError(CLOSED_MESSAGE));
    this.wake();
    this.finish();
  }

  private async run(): Promise<void> {
    try {
      await this.loop();
    } catch (error) {
      this.fail(asError(error));
    }
  }

  /** Keep one connection alive: every drop leads to a fresh one. */
  private async loop(): Promise<void> {
    while (!this.isClosed) {
      const connection = await this.open();
      if (this.isClosed) {
        connection?.close();
        return;
      }
      if (connection !== null) {
        this.connection = connection;
        try {
          await connection.subscribeLive(this.options.channel);
          this.markReady();
          await connection.done;
        } catch {
          // The write failed or the connection ended before the host answered: the next round reconnects.
        }
        this.closeConnection();
      }
      if (!(await this.waitBeforeRetry())) return;
    }
  }

  /** Open a socket; null when the host is not reachable. */
  private async open(): Promise<WireConnection | null> {
    const connection = new WireConnection({
      home: this.options.home,
      client: this.options.client,
      token: this.options.token,
      onFrame: (frame) => {
        this.onFrame(frame);
      },
      onFatal: (error) => {
        this.fail(error);
      },
    });
    try {
      await connection.open();
      return connection;
    } catch {
      return null;
    }
  }

  /** Wait before the next attempt; false when the subscription was closed. */
  private async waitBeforeRetry(): Promise<boolean> {
    if (this.isClosed) return false;
    await this.pause.wait();
    return !this.isClosed;
  }

  private onFrame(frame: LiveFrame): void {
    if (this.isClosed) return;
    if (this.queue.length >= MAX_QUEUED_FRAMES) this.queue.shift(); // a slow reader loses the oldest frames
    this.queue.push(frame);
    this.wake();
  }

  private fail(error: Error): void {
    if (this.failure !== null) return;
    this.failure = error;
    this.close();
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.options.onDone();
  }

  private closeConnection(): void {
    const connection = this.connection;
    this.connection = null;
    connection?.close();
  }

  private wake(): void {
    for (const resolve of this.waiters.splice(0)) resolve();
  }
}

class Client implements NiwaApi {
  readonly records: NiwaApi["records"];

  readonly live: {
    send(channel: string, frame: LiveFrame): Promise<void>;
    subscribe(channel: string): LiveSubscription;
  };

  private readonly home: string;
  private readonly client: ClientId;
  private readonly token: TokenSource | undefined;
  private link: Promise<WireConnection>;
  private readonly subscriptions = new Set<RecordSubscription>();
  private readonly liveSubscriptions = new Set<ChannelSubscription>();
  private isClosed = false;

  constructor(home: string, client: ClientId, token: TokenSource | undefined, connection: WireConnection) {
    this.home = home;
    this.client = client;
    this.token = token;
    this.link = Promise.resolve(connection);
    this.records = {
      since: (query?: RecordQuery<any>): RecordFeed => {
        if (this.isClosed) throw new HostError(CLOSED_MESSAGE);
        // A query the wire refuses is the caller's mistake: it is told now, not retried as a dropped socket.
        const resolved = resolveQuery(query);
        checkQuery(resolved);
        const subscription = new RecordSubscription({
          home: this.home,
          client: this.client,
          token: this.token,
          query: resolved,
          onDone: () => {
            this.subscriptions.delete(subscription);
          },
        });
        this.subscriptions.add(subscription);
        return subscription.iterate();
      },
      read: async (query?: RecordReadQuery<any>): Promise<StoredRecord[]> => {
        const resolved = resolveQuery(query);
        const value = await this.request((id) => ({
          id,
          op: "read",
          query: onWire(resolved),
          ...(query?.limit === undefined ? {} : { limit: query.limit }),
        }));
        return parseList(storedRecordSchema, value, "the records it was asked for");
      },
    };
    this.live = {
      send: async (channel: string, frame: LiveFrame): Promise<void> => {
        const name = channelName(channel);
        const data = frameFor(name, frame).data;
        await this.request((id) => ({ id, op: "live.send", channel: name, data }));
      },
      subscribe: (channel: string): LiveSubscription => {
        if (this.isClosed) throw new HostError(CLOSED_MESSAGE);
        const name = channelName(channel);
        const subscription = new ChannelSubscription({
          home: this.home,
          client: this.client,
          token: this.token,
          channel: name,
          onDone: () => {
            this.liveSubscriptions.delete(subscription);
          },
        });
        this.liveSubscriptions.add(subscription);
        subscription.start();
        return subscription.iterate();
      },
    };
  }

  /**
   * Write an external input: it starts its own chain in the host's journal. With an explicit
   * id the write is idempotent: the same content returns the committed record, different
   * content is an integrity error.
   */
  async emit<T>(type: RecordType<T>, data: T, opts?: EmitOptions): Promise<StoredRecord> {
    const value = await this.request((id) => ({
      id,
      op: "emit",
      type: type.name,
      data,
      ...(opts?.id === undefined ? {} : { record: opts.id }),
      ...(opts?.links === undefined ? {} : { links: opts.links }),
    }));
    return parseReturned(storedRecordSchema, value, "the record it wrote");
  }

  async emitAll<const T extends readonly RecordType<any>[]>(entries: EmitBatch<T, EmitOptions>): Promise<StoredRecord[]> {
    const value = await this.request(id => ({
      id, op: "emitAll",
      entries: entries.map(({type, data, opts}) => ({type: type.name, data, record: opts?.id, links: opts?.links})),
    }));
    return parseList(storedRecordSchema, value, "the records it wrote");
  }

  /**
   * Call an action by typed reference, by value or by name, outside any invocation: only its name is sent.
   *
   * The input is what the action's schema accepts, not what it produces: a branded or transformed
   * field is sent as it is written down, and the host's schema does the rest.
   *
   * An `operation` id names the call for a retry after a lost connection. The host knows the caller
   * again only by its token, so a client without one is refused an operation id before the action runs.
   */
  async call<I, O, In = I>(action: ActionTarget<I, O, In>, input: NoInfer<In>, opts?: CallOptions): Promise<O> {
    const name = targetName(action);
    const reason = opts?.reason;
    const operation = opts?.operation;
    return (await this.request((id) => ({
      id,
      op: "call",
      action: name,
      input,
      ...(reason === undefined ? {} : { reason }),
      ...(operation === undefined ? {} : { operation }),
      ...(opts?.mcpTurnLease === undefined ? {} : { mcpTurnLease: opts.mcpTurnLease }),
    }), opts?.signal)) as O;
  }

  async prepareMcpTurn(signal?: AbortSignal): Promise<string> {
    const lease = await this.request((id) => ({ id, op: "mcp.turn-lease" }), signal);
    if (typeof lease !== "string") throw new HostError("Invalid MCP turn lease from the host");
    return lease;
  }

  /** What niwa is: its actions and its record types, with optional targeted filters. */
  async describe(): Promise<Description>;
  async describe(opts: DescribeOptions & { readonly parts?: undefined }): Promise<Description>;
  async describe(opts?: DescribeOptions): Promise<PartialDescription>;
  async describe(opts?: DescribeOptions): Promise<Description | PartialDescription> {
    const value = await this.request((id) => ({
      id,
      op: "describe",
      ...(opts?.action === undefined ? {} : { action: opts.action }),
      ...(opts?.plugin === undefined ? {} : { plugin: opts.plugin }),
      ...(opts?.parts === undefined ? {} : { parts: [...opts.parts] }),
    }));
    if (opts?.parts === undefined) {
      return parseReturned(descriptionSchema, value, "the description");
    }
    return parseReturned(partialDescriptionSchema, value, "the description");
  }

  /** Everything that grew from a record: down through causes and links. */
  async trace(record: RecordId): Promise<TracedRecord[]> {
    const value = await this.request((id) => ({ id, op: "trace", record }));
    return parseList(tracedRecordSchema, value, "the trace it was asked for");
  }

  /** What a record depends on: up through its cause and its links. */
  async causes(record: RecordId): Promise<StoredRecord[]> {
    const value = await this.request((id) => ({ id, op: "causes", record }));
    return parseList(storedRecordSchema, value, "the records it was asked for");
  }

  /** Close every connection. Pending calls reject; subscriptions end. */
  async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    for (const subscription of [...this.subscriptions]) subscription.close();
    for (const subscription of [...this.liveSubscriptions]) subscription.close();
    (await this.link.catch(() => undefined))?.close();
  }

  private async request(build: (id: number) => ClientMessageInput, signal?: AbortSignal): Promise<unknown> {
    return (await this.connection()).request(build, signal);
  }

  /** The call connection; a host that went away and came back gets a fresh one on the next call. */
  private async connection(): Promise<WireConnection> {
    if (this.isClosed) throw new HostError(CLOSED_MESSAGE);
    const known = this.link;
    const current = await known.catch(() => undefined);
    if (current?.isOpen) return current;
    if (this.link === known) this.link = openConnection(this.home, this.client, this.token);
    const fresh = await this.link;
    if (this.isClosed) {
      fresh.close();
      throw new HostError(CLOSED_MESSAGE);
    }
    return fresh;
  }
}

async function openConnection(home: string, client: ClientId, token: TokenSource | undefined): Promise<WireConnection> {
  const connection = new WireConnection({ home, client, token });
  await connection.open();
  return connection;
}

/**
 * Connect to a niwa host. The host must be running and listening on the socket of that
 * home; the returned promise rejects when it is not reachable.
 *
 * Who the connection is comes from `token` alone: `id` is only
 * a name for people. Without a token, or with one the host does not know, it is a plain client.
 */
export async function connect(opts: { home: string; id?: string; token?: TokenSource }): Promise<NiwaApi> {
  const client = (opts.id ?? `client-${crypto.randomUUID()}`) as ClientId;
  return new Client(opts.home, client, opts.token, await openConnection(opts.home, client, opts.token));
}
