/**
 * Ephemeral SignalBus & SignalScope: `observe` (unordered bounded fan-out) and
 * `bail` (priority-ordered sequential short-circuit), with dispatch snapshots,
 * freeze-once payloads, derived untrusted scopes, and leave-vs-settled LIFO teardown.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import {
  SignalError,
  isBailOutcome,
  requireSignalMeta,
} from "./contract.ts";
import type {
  BailOutcome,
  BailSignal,
  EphemeralSignal,
  ObserveSignal,
  SignalErrorPolicy,
  SignalMeta,
  SignalMode,
} from "./contract.ts";
import { DetachedRuns } from "./detached.ts";
import { compileMatcher } from "./matcher.ts";
import type { CompiledMatcher, SignalMatchInput } from "./matcher.ts";
import { BoundedQueue } from "./queue.ts";
import type { QueueOverflowPolicy } from "./queue.ts";

/** Default maximum nesting depth for `bail` dispatches. */
export const DEFAULT_MAX_DEPTH = 32;

/** Default per-listener queue capacity for `observe` handlers. */
export const DEFAULT_QUEUE_CAPACITY = 256;

/** Keys stripped by default when a derived scope sets `stripPrivileged: true`. */
export const DEFAULT_PRIVILEGED_KEYS: readonly string[] = Object.freeze([
  "trusted",
  "privileged",
  "internal",
  "grant",
  "token",
  "secret",
]);

/** Metadata passed to every signal handler alongside the frozen payload. */
export interface SignalDispatchMeta {
  readonly signal: string;
  readonly mode: SignalMode;
  readonly origin?: string;
  readonly depth: number;
}

/** Structured telemetry emitted for contained errors, drops, and invalid results. */
export type SignalTelemetryEvent =
  | {
      readonly kind: "handler-error";
      readonly signal: string;
      readonly mode: SignalMode;
      readonly handlerId?: string;
      readonly owner: string;
      readonly error: unknown;
    }
  | {
      readonly kind: "queue-drop";
      readonly signal: string;
      readonly handlerId?: string;
      readonly owner: string;
      readonly policy: QueueOverflowPolicy;
      readonly totalDropped: number;
      readonly capacity: number;
    }
  | {
      readonly kind: "invalid-result";
      readonly signal: string;
      readonly handlerId?: string;
      readonly owner: string;
      readonly error: unknown;
    };

/** Configuration options for `createSignalBus()`. */
export interface SignalBusOptions {
  /** Maximum `bail` dispatch nesting depth. Default: 32. */
  readonly maxDepth?: number;
  /** Default per-listener queue capacity for `observe` handlers. Default: 256. */
  readonly defaultQueueCapacity?: number;
  /** Default overflow policy for `observe` listener queues. Default: `"drop-oldest"`. */
  readonly defaultQueuePolicy?: QueueOverflowPolicy;
  /** Optional observer for contained handler errors, queue drops, and invalid results. */
  readonly onTelemetry?: (event: SignalTelemetryEvent) => void;
}

/** Lifecycle state of a `SignalScope`. */
export type SignalScopeState = "active" | "leaving" | "disposed";

/** Options for deriving a child scope from an existing `SignalScope`. */
export interface SignalScopeDeriveOptions {
  readonly owner?: string;
  readonly originTag?: string;
  /** Strip privileged top-level keys from payloads dispatched via this scope. Monotonic across descendants. */
  readonly stripPrivileged?: boolean | readonly string[];
  readonly onError?: SignalErrorPolicy;
}

/** Key extractor for string/prefix/regex matchers. */
export type SignalKeyExtractor<P> = string | ((payload: P) => string | readonly string[] | undefined);

/** Registration options for an `observe` handler. */
export interface ObserveHandlerOptions<P> {
  readonly id?: string;
  readonly match?: SignalMatchInput;
  readonly key?: SignalKeyExtractor<P>;
  readonly queueCapacity?: number;
  readonly queuePolicy?: QueueOverflowPolicy;
}

/** Registration options for a `bail` handler. */
export interface BailHandlerOptions<P> {
  readonly id?: string;
  readonly match?: SignalMatchInput;
  readonly key?: SignalKeyExtractor<P>;
  /** Higher priority runs first; ties break by registration order. Default: `0`. */
  readonly priority?: number;
}

/** Handler function for an `observe` signal. Return values are ignored. */
export type ObserveHandler<P> = (payload: P, meta: SignalDispatchMeta) => void | Promise<void>;

/** Handler function for a `bail` signal. */
export type BailHandler<P, R> = (
  payload: P,
  meta: SignalDispatchMeta,
) => void | BailOutcome<R> | Promise<void | BailOutcome<R>>;

/** Summary returned synchronously by `observe()`. */
export interface ObserveResult {
  /** Number of matched listeners that accepted the dispatch into their queue. */
  readonly delivered: number;
  /** Number of matched listeners that dropped this incoming item (`drop-newest`). */
  readonly dropped: number;
}

/** Result returned by `bail()`. */
export type BailResult<R> =
  | { readonly bailed: true; readonly value: R; readonly handlerId?: string; readonly owner: string }
  | { readonly bailed: false };

/** Async teardown function returned by `bindSignalOffers()`. */
export type SignalDispose = () => Promise<void>;

/** Structural offer shape compatible with `SIGNAL_HANDLER` from `@niwa-labs/plugin`. */
export interface SignalHandlerOfferLike<P = any, R = any> {
  readonly signal: {
    readonly kind: "signal";
    readonly durability: "ephemeral";
    readonly name: string;
    readonly mode: SignalMode;
    readonly onError: SignalErrorPolicy;
  };
  readonly id?: string;
  readonly match?: SignalMatchInput;
  readonly key?: SignalKeyExtractor<P>;
  readonly priority?: number;
  readonly queueCapacity?: number;
  readonly queuePolicy?: QueueOverflowPolicy;
  readonly run: (
    payload: P,
    meta: SignalDispatchMeta,
  ) => void | BailOutcome<R> | Promise<void | BailOutcome<R>>;
}

/** Structural offered entry shape compatible with `Offered<SignalHandlerOffer>` from `@niwa-labs/plugin`. */
export interface OfferedSignalHandlerLike {
  readonly plugin: string;
  readonly value: SignalHandlerOfferLike;
}

/** Scoped handle to register, dispatch, derive, and gracefully tear down signals. */
export interface SignalScope {
  readonly owner: string;
  readonly state: SignalScopeState;
  readonly originTag?: string;

  on<P>(signal: ObserveSignal<P>, handler: ObserveHandler<P>, options?: ObserveHandlerOptions<P>): () => void;
  on<P, R>(signal: BailSignal<P, R>, handler: BailHandler<P, R>, options?: BailHandlerOptions<P>): () => void;

  once<P>(signal: ObserveSignal<P>, handler: ObserveHandler<P>, options?: ObserveHandlerOptions<P>): () => void;
  once<P, R>(signal: BailSignal<P, R>, handler: BailHandler<P, R>, options?: BailHandlerOptions<P>): () => void;

  observe<P>(signal: ObserveSignal<P>, payload: P): ObserveResult;
  bail<P, R>(signal: BailSignal<P, R>, payload: P): Promise<BailResult<R>>;

  derive(options?: SignalScopeDeriveOptions): SignalScope;
  onDispose(fn: () => void | Promise<void>): void;

  /** Stop new admissions immediately while allowing in-flight work to drain. */
  leave(): void;
  /** Wait until all in-flight detached runs in this scope and its descendants settle. */
  drain(): Promise<void>;
  /** Leave -> drain -> unwind handlers, child scopes, and disposers in LIFO order. */
  dispose(): Promise<void>;
}

/** Root ephemeral signal bus. */
export interface SignalBus extends SignalScope {
  /** Create a named child scope attached to the bus root. */
  scope(owner: string, options?: Omit<SignalScopeDeriveOptions, "owner">): SignalScope;
}

interface QueuedObserveDelivery {
  readonly payload: unknown;
  readonly meta: SignalDispatchMeta;
}

interface RegisteredHandler {
  readonly signalToken: object;
  readonly signalName: string;
  readonly mode: SignalMode;
  readonly owner: string;
  readonly scope: ScopeImpl;
  readonly id?: string;
  readonly matcher: CompiledMatcher;
  readonly key?: SignalKeyExtractor<any>;
  readonly priority: number;
  readonly order: number;
  readonly once: boolean;
  readonly run: (payload: unknown, meta: SignalDispatchMeta) => unknown;
  readonly queue?: BoundedQueue<QueuedObserveDelivery>;
  unregister?: () => void;
  pumping: boolean;
  active: boolean;
}

interface DispatchFrame {
  readonly token: object;
  readonly name: string;
}

const DISPATCH_STACK = new AsyncLocalStorage<readonly DispatchFrame[]>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Deep-clone plain objects/arrays and freeze the clone once per dispatch. */
function freezeSnapshot<T>(value: T): T {
  const cloned = clonePlain(value, new Map<object, unknown>());
  deepFreeze(cloned, new WeakSet<object>());
  return cloned as T;
}

function clonePlain(value: unknown, seen: Map<object, unknown>): unknown {
  if (value === null || typeof value !== "object") return value;
  const existing = seen.get(value);
  if (existing !== undefined) return existing;
  if (Array.isArray(value)) {
    const out: unknown[] = new Array<unknown>(value.length);
    seen.set(value, out);
    for (let i = 0; i < value.length; i += 1) {
      out[i] = clonePlain(value[i], seen);
    }
    return out;
  }
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = Object.create(Object.getPrototypeOf(value) as object | null) as Record<string, unknown>;
  seen.set(value, out);
  for (const key of Object.keys(value)) {
    out[key] = clonePlain(value[key], seen);
  }
  return out;
}

function deepFreeze(value: unknown, seen: WeakSet<object>): void {
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
    Object.freeze(value);
    return;
  }
  if (!isPlainObject(value)) return;
  for (const key of Object.keys(value)) {
    deepFreeze(value[key], seen);
  }
  Object.freeze(value);
}

function resolvePrivilegedKeys(
  parent: ReadonlySet<string> | undefined,
  child: boolean | readonly string[] | undefined,
): ReadonlySet<string> | undefined {
  const next = new Set<string>(parent ?? []);
  if (child === true) {
    for (const key of DEFAULT_PRIVILEGED_KEYS) next.add(key);
  } else if (Array.isArray(child)) {
    for (const key of child) next.add(key);
  }
  return next.size === 0 ? undefined : next;
}

function stripKeys(payload: unknown, keys: ReadonlySet<string> | undefined): unknown {
  if (keys === undefined || !isPlainObject(payload)) return payload;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (!keys.has(k)) out[k] = v;
  }
  return out;
}

function readPathValue(payload: unknown, path: string): unknown {
  if (!isPlainObject(payload)) return undefined;
  if (path in payload) return payload[path];
  let current: unknown = payload;
  for (const segment of path.split(".")) {
    if (!isPlainObject(current)) return undefined;
    current = current[segment];
  }
  return current;
}

function extractKeys(
  payload: unknown,
  extractor: SignalKeyExtractor<any> | undefined,
  onError: (error: unknown) => void,
): string | readonly string[] | undefined {
  if (extractor === undefined) {
    return typeof payload === "string" ? payload : undefined;
  }
  if (typeof extractor === "string") {
    const found = readPathValue(payload, extractor);
    if (typeof found === "string") return found;
    if (Array.isArray(found) && found.every((item): item is string => typeof item === "string")) {
      return found;
    }
    return undefined;
  }
  try {
    return extractor(payload);
  } catch (error) {
    onError(error);
    return undefined;
  }
}

class BusRuntime {
  readonly maxDepth: number;
  readonly defaultQueueCapacity: number;
  readonly defaultQueuePolicy: QueueOverflowPolicy;
  readonly onTelemetry?: (event: SignalTelemetryEvent) => void;
  readonly handlersBySignal = new Map<object, Set<RegisteredHandler>>();
  readonly detached = new DetachedRuns();
  private nextOrder = 0;

  constructor(options: SignalBusOptions) {
    this.maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
    if (!Number.isInteger(this.maxDepth) || this.maxDepth < 1) {
      throw new RangeError(`SignalBus maxDepth must be a positive integer, got ${String(this.maxDepth)}`);
    }
    this.defaultQueueCapacity = options.defaultQueueCapacity ?? DEFAULT_QUEUE_CAPACITY;
    this.defaultQueuePolicy = options.defaultQueuePolicy ?? "drop-oldest";
    this.onTelemetry = options.onTelemetry;
  }

  emitTelemetry(event: SignalTelemetryEvent): void {
    if (this.onTelemetry === undefined) return;
    try {
      this.onTelemetry(event);
    } catch {
      // Telemetry observers must never break signal delivery.
    }
  }

  addHandler(handler: Omit<RegisteredHandler, "order">): RegisteredHandler {
    const entry: RegisteredHandler = { ...handler, order: ++this.nextOrder };
    let bucket = this.handlersBySignal.get(entry.signalToken);
    if (bucket === undefined) {
      bucket = new Set<RegisteredHandler>();
      this.handlersBySignal.set(entry.signalToken, bucket);
    }
    bucket.add(entry);
    return entry;
  }

  removeHandler(entry: RegisteredHandler): void {
    entry.active = false;
    const bucket = this.handlersBySignal.get(entry.signalToken);
    if (bucket === undefined) return;
    bucket.delete(entry);
    if (bucket.size === 0) this.handlersBySignal.delete(entry.signalToken);
  }

  /** Snapshot currently active handlers for `signalToken` whose owning scopes are active. */
  snapshot(signalToken: object, mode: SignalMode): RegisteredHandler[] {
    const bucket = this.handlersBySignal.get(signalToken);
    if (bucket === undefined) return [];
    const list: RegisteredHandler[] = [];
    for (const entry of bucket) {
      if (entry.active && entry.mode === mode && entry.scope.state === "active") {
        list.push(entry);
      }
    }
    return list;
  }

  pumpObserve(entry: RegisteredHandler): void {
    if (entry.pumping || entry.queue === undefined) return;
    entry.pumping = true;
    const run = Promise.resolve().then(async () => {
      try {
        while (entry.queue !== undefined && entry.queue.size > 0) {
          const next = entry.queue.shift();
          if (next === undefined) break;
          try {
            await entry.run(next.payload, next.meta);
          } catch (error) {
            this.emitTelemetry({
              kind: "handler-error",
              signal: entry.signalName,
              mode: "observe",
              ...(entry.id === undefined ? {} : { handlerId: entry.id }),
              owner: entry.owner,
              error,
            });
          }
        }
      } finally {
        entry.pumping = false;
        if (entry.queue !== undefined && entry.queue.size > 0) {
          this.pumpObserve(entry);
        }
      }
    });
    entry.scope.detached.track(run);
    this.detached.track(run);
  }
}

class ScopeImpl implements SignalScope {
  readonly owner: string;
  readonly originTag?: string;
  readonly detached = new DetachedRuns();

  private readonly runtime: BusRuntime;
  private readonly parent?: ScopeImpl;
  private readonly privilegedKeys?: ReadonlySet<string>;
  private readonly onErrorOverride?: SignalErrorPolicy;
  private readonly children = new Set<ScopeImpl>();
  private readonly cleanupStack = new Set<() => void | Promise<void>>();
  private parentCleanup?: () => void | Promise<void>;
  private _state: SignalScopeState = "active";
  private disposing?: Promise<void>;

  constructor(
    runtime: BusRuntime,
    owner: string,
    opts?: {
      readonly parent?: ScopeImpl;
      readonly originTag?: string;
      readonly privilegedKeys?: ReadonlySet<string>;
      readonly onErrorOverride?: SignalErrorPolicy;
    },
  ) {
    this.runtime = runtime;
    this.owner = owner;
    this.parent = opts?.parent;
    this.originTag = opts?.originTag;
    this.privilegedKeys = opts?.privilegedKeys;
    this.onErrorOverride = opts?.onErrorOverride;
  }

  get state(): SignalScopeState {
    return this._state;
  }

  private assertActive(action: string): void {
    if (this._state !== "active") {
      throw new SignalError("scope-closed", `cannot ${action}: scope ${JSON.stringify(this.owner)} is ${this._state}`);
    }
  }

  private register(
    signal: EphemeralSignal<any, any>,
    handler: (payload: any, meta: SignalDispatchMeta) => unknown,
    options: (ObserveHandlerOptions<any> & BailHandlerOptions<any>) | undefined,
    once: boolean,
  ): () => void {
    this.assertActive("register signal handler");
    const meta = requireSignalMeta(signal);
    const matcher = compileMatcher(options?.match);
    const queue =
      meta.mode === "observe"
        ? new BoundedQueue<QueuedObserveDelivery>({
            capacity: options?.queueCapacity ?? this.runtime.defaultQueueCapacity,
            policy: options?.queuePolicy ?? this.runtime.defaultQueuePolicy,
            onDrop: (drop) => {
              this.runtime.emitTelemetry({
                kind: "queue-drop",
                signal: meta.name,
                ...(options?.id === undefined ? {} : { handlerId: options.id }),
                owner: this.owner,
                policy: drop.policy,
                totalDropped: drop.totalDropped,
                capacity: drop.capacity,
              });
            },
          })
        : undefined;

    const entry = this.runtime.addHandler({
      signalToken: signal,
      signalName: meta.name,
      mode: meta.mode,
      owner: this.owner,
      scope: this,
      ...(options?.id === undefined ? {} : { id: options.id }),
      matcher,
      ...(options?.key === undefined ? {} : { key: options.key }),
      priority: options?.priority ?? 0,
      once,
      run: handler,
      ...(queue === undefined ? {} : { queue }),
      pumping: false,
      active: true,
    });

    const unregister = (): void => {
      this.cleanupStack.delete(unregister);
      this.runtime.removeHandler(entry);
    };
    entry.unregister = unregister;
    this.cleanupStack.add(unregister);
    return unregister;
  }

  on<P>(signal: ObserveSignal<P>, handler: ObserveHandler<P>, options?: ObserveHandlerOptions<P>): () => void;
  on<P, R>(signal: BailSignal<P, R>, handler: BailHandler<P, R>, options?: BailHandlerOptions<P>): () => void;
  on(
    signal: EphemeralSignal<any, any>,
    handler: (payload: any, meta: SignalDispatchMeta) => unknown,
    options?: ObserveHandlerOptions<any> & BailHandlerOptions<any>,
  ): () => void {
    return this.register(signal, handler, options, false);
  }

  once<P>(signal: ObserveSignal<P>, handler: ObserveHandler<P>, options?: ObserveHandlerOptions<P>): () => void;
  once<P, R>(signal: BailSignal<P, R>, handler: BailHandler<P, R>, options?: BailHandlerOptions<P>): () => void;
  once(
    signal: EphemeralSignal<any, any>,
    handler: (payload: any, meta: SignalDispatchMeta) => unknown,
    options?: ObserveHandlerOptions<any> & BailHandlerOptions<any>,
  ): () => void {
    return this.register(signal, handler, options, true);
  }

  observe<P>(signal: ObserveSignal<P>, payload: P): ObserveResult {
    this.assertActive("dispatch observe signal");
    const meta = requireSignalMeta(signal);
    if (meta.mode !== "observe") {
      throw new SignalError("invalid-mode", `signal ${JSON.stringify(meta.name)} has mode "${meta.mode}", expected "observe"`);
    }
    const validated = this.preparePayload(meta, payload);
    const frozen = freezeSnapshot(validated);
    const stack = DISPATCH_STACK.getStore() ?? [];
    const dispatchMeta: SignalDispatchMeta = Object.freeze({
      signal: meta.name,
      mode: "observe",
      ...(this.originTag === undefined ? {} : { origin: this.originTag }),
      depth: stack.length,
    });

    const snapshot = this.runtime.snapshot(signal, "observe");
    let delivered = 0;
    let dropped = 0;

    for (const entry of snapshot) {
      if (!entry.active) continue;
      const keys = extractKeys(frozen, entry.key, (error) => {
        this.runtime.emitTelemetry({
          kind: "handler-error",
          signal: meta.name,
          mode: "observe",
          ...(entry.id === undefined ? {} : { handlerId: entry.id }),
          owner: entry.owner,
          error,
        });
      });
      if (!entry.matcher.matches(frozen, keys)) continue;
      if (entry.once) entry.unregister?.();
      const accepted = entry.queue!.push({ payload: frozen, meta: dispatchMeta });
      if (accepted) {
        delivered += 1;
        this.runtime.pumpObserve(entry);
      } else {
        dropped += 1;
      }
    }

    return { delivered, dropped };
  }

  async bail<P, R>(signal: BailSignal<P, R>, payload: P): Promise<BailResult<R>> {
    this.assertActive("dispatch bail signal");
    const meta = requireSignalMeta(signal);
    if (meta.mode !== "bail") {
      throw new SignalError("invalid-mode", `signal ${JSON.stringify(meta.name)} has mode "${meta.mode}", expected "bail"`);
    }
    const stack = DISPATCH_STACK.getStore() ?? [];
    if (stack.some((frame) => frame.token === signal)) {
      const chain = [...stack.map((frame) => frame.name), meta.name].join(" -> ");
      throw new SignalError("signal-cycle", `bail signal cycle detected: ${chain}`);
    }
    if (stack.length >= this.runtime.maxDepth) {
      throw new SignalError("signal-depth", `bail signal depth ${stack.length} exceeded limit ${this.runtime.maxDepth}`);
    }

    const validated = this.preparePayload(meta, payload);
    const frozen = freezeSnapshot(validated);
    const dispatchMeta: SignalDispatchMeta = Object.freeze({
      signal: meta.name,
      mode: "bail",
      ...(this.originTag === undefined ? {} : { origin: this.originTag }),
      depth: stack.length + 1,
    });

    const effectiveOnError: SignalErrorPolicy = this.onErrorOverride ?? meta.onError;
    const snapshot = this.runtime
      .snapshot(signal, "bail")
      .sort((a, b) => b.priority - a.priority || a.order - b.order);

    return DISPATCH_STACK.run([...stack, { token: signal, name: meta.name }], async () => {
      for (const entry of snapshot) {
        if (!entry.active || entry.scope.state !== "active") continue;
        let keyError: unknown;
        let hadKeyError = false;
        const keys = extractKeys(frozen, entry.key, (error) => {
          hadKeyError = true;
          keyError = error;
        });
        if (hadKeyError) {
          this.runtime.emitTelemetry({
            kind: "handler-error",
            signal: meta.name,
            mode: "bail",
            ...(entry.id === undefined ? {} : { handlerId: entry.id }),
            owner: entry.owner,
            error: keyError,
          });
          if (effectiveOnError === "fail-closed") {
            throw new SignalError("handler-failed", `bail key extractor failed for ${JSON.stringify(meta.name)}`, { cause: keyError });
          }
          continue;
        }
        if (!entry.matcher.matches(frozen, keys)) continue;
        if (entry.once) entry.unregister?.();

        let raw: unknown;
        try {
          const pending = Promise.resolve().then(() => entry.run(frozen, dispatchMeta));
          entry.scope.detached.track(pending);
          this.runtime.detached.track(pending);
          raw = await pending;
        } catch (error) {
          this.runtime.emitTelemetry({
            kind: "handler-error",
            signal: meta.name,
            mode: "bail",
            ...(entry.id === undefined ? {} : { handlerId: entry.id }),
            owner: entry.owner,
            error,
          });
          if (error instanceof SignalError && (error.code === "signal-cycle" || error.code === "signal-depth")) {
            throw error;
          }
          if (effectiveOnError === "fail-closed") {
            throw error instanceof SignalError
              ? error
              : new SignalError("handler-failed", `bail handler failed for ${JSON.stringify(meta.name)}`, { cause: error });
          }
          continue;
        }

        if (raw === undefined) continue;
        if (!isBailOutcome(raw)) {
          const outcomeError = new SignalError(
            "invalid-outcome",
            `bail handler for ${JSON.stringify(meta.name)} must return bail(value), continueSignal(), or undefined`,
          );
          this.runtime.emitTelemetry({
            kind: "invalid-result",
            signal: meta.name,
            ...(entry.id === undefined ? {} : { handlerId: entry.id }),
            owner: entry.owner,
            error: outcomeError,
          });
          if (effectiveOnError === "fail-closed") throw outcomeError;
          continue;
        }
        if (raw.kind === "continue") continue;

        const parsed = meta.result!.safeParse(raw.value);
        if (!parsed.success) {
          const resultError = new SignalError(
            "invalid-result",
            `bail result for ${JSON.stringify(meta.name)} failed schema validation`,
            { cause: parsed.error },
          );
          this.runtime.emitTelemetry({
            kind: "invalid-result",
            signal: meta.name,
            ...(entry.id === undefined ? {} : { handlerId: entry.id }),
            owner: entry.owner,
            error: resultError,
          });
          if (effectiveOnError === "fail-closed") throw resultError;
          continue;
        }
        return {
          bailed: true,
          value: parsed.data as R,
          ...(entry.id === undefined ? {} : { handlerId: entry.id }),
          owner: entry.owner,
        };
      }
      return { bailed: false };
    });
  }

  private preparePayload(meta: SignalMeta, payload: unknown): unknown {
    const candidate = stripKeys(payload, this.privilegedKeys);
    const parsed = meta.payload.safeParse(candidate);
    if (!parsed.success) {
      throw new SignalError(
        "invalid-payload",
        `payload for signal ${JSON.stringify(meta.name)} failed schema validation`,
        { cause: parsed.error },
      );
    }
    return parsed.data;
  }

  derive(options: SignalScopeDeriveOptions = {}): SignalScope {
    this.assertActive("derive child scope");
    const childOwner = options.owner ?? `${this.owner}:derived`;
    const childOrigin = options.originTag ?? this.originTag;
    const childPrivileged = resolvePrivilegedKeys(this.privilegedKeys, options.stripPrivileged);
    const childOnError = options.onError ?? this.onErrorOverride;
    const child = new ScopeImpl(this.runtime, childOwner, {
      parent: this,
      ...(childOrigin === undefined ? {} : { originTag: childOrigin }),
      ...(childPrivileged === undefined ? {} : { privilegedKeys: childPrivileged }),
      ...(childOnError === undefined ? {} : { onErrorOverride: childOnError }),
    });
    this.children.add(child);
    const disposeChild = () => child.dispose();
    child.parentCleanup = disposeChild;
    this.cleanupStack.add(disposeChild);
    return child;
  }

  onDispose(fn: () => void | Promise<void>): void {
    this.assertActive("register disposer");
    this.cleanupStack.add(fn);
  }

  leave(): void {
    if (this._state !== "active") return;
    this._state = "leaving";
    for (const child of this.children) {
      child.leave();
    }
  }

  async drain(): Promise<void> {
    for (const child of [...this.children]) {
      await child.drain();
    }
    await this.detached.drain();
  }

  async dispose(): Promise<void> {
    if (this._state === "disposed") return;
    if (this.disposing !== undefined) return this.disposing;
    this.disposing = (async () => {
      this.leave();
      await this.drain();
      const steps = [...this.cleanupStack].reverse();
      this.cleanupStack.clear();
      for (const step of steps) {
        try {
          await step();
        } catch (error) {
          this.runtime.emitTelemetry({
            kind: "handler-error",
            signal: "scope.dispose",
            mode: "observe",
            owner: this.owner,
            error,
          });
        }
      }
      this.children.clear();
      this._state = "disposed";
      if (this.parent !== undefined) {
        this.parent.children.delete(this);
        if (this.parentCleanup !== undefined) {
          this.parent.cleanupStack.delete(this.parentCleanup);
          this.parentCleanup = undefined;
        }
      }
    })();
    return this.disposing;
  }
}

class BusImpl extends ScopeImpl implements SignalBus {
  constructor(options: SignalBusOptions) {
    super(new BusRuntime(options), "root");
  }

  scope(owner: string, options: Omit<SignalScopeDeriveOptions, "owner"> = {}): SignalScope {
    return this.derive({ ...options, owner });
  }
}

/** Create an isolated, host-independent ephemeral signal bus. */
export function createSignalBus(options: SignalBusOptions = {}): SignalBus {
  return new BusImpl(options);
}

/**
 * Bind offered signal handlers (for example from `api.offers(SIGNAL_HANDLER)`) into a scope.
 *
 * Each distinct offering plugin receives its own derived child scope so telemetry attributes
 * errors and drops to that plugin. Returns an async disposer performing leave -> drain -> LIFO unbind.
 */
export function bindSignalOffers(
  scope: SignalScope,
  offered: readonly OfferedSignalHandlerLike[],
): SignalDispose {
  const container = scope.derive({ owner: `${scope.owner}:offers` });
  const byPlugin = new Map<string, SignalScope>();
  try {
    for (const entry of offered) {
      const offer = entry.value;
      const meta = requireSignalMeta(offer.signal);
      let pluginScope = byPlugin.get(entry.plugin);
      if (pluginScope === undefined) {
        pluginScope = container.derive({ owner: entry.plugin });
        byPlugin.set(entry.plugin, pluginScope);
      }
      if (meta.mode === "observe") {
        pluginScope.on(
          offer.signal as ObserveSignal<unknown>,
          offer.run as ObserveHandler<unknown>,
          {
            ...(offer.id === undefined ? {} : { id: offer.id }),
            ...(offer.match === undefined ? {} : { match: offer.match }),
            ...(offer.key === undefined ? {} : { key: offer.key }),
            ...(offer.queueCapacity === undefined ? {} : { queueCapacity: offer.queueCapacity }),
            ...(offer.queuePolicy === undefined ? {} : { queuePolicy: offer.queuePolicy }),
          },
        );
      } else {
        pluginScope.on(
          offer.signal as BailSignal<unknown, unknown>,
          offer.run as BailHandler<unknown, unknown>,
          {
            ...(offer.id === undefined ? {} : { id: offer.id }),
            ...(offer.match === undefined ? {} : { match: offer.match }),
            ...(offer.key === undefined ? {} : { key: offer.key }),
            ...(offer.priority === undefined ? {} : { priority: offer.priority }),
          },
        );
      }
    }
  } catch (error) {
    void container.dispose();
    throw error;
  }
  return () => container.dispose();
}
