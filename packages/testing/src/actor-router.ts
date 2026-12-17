/**
 * A router over roles: each role of one test scenario is bound independently to either a code actor
 * function or a live `HarnessBinding`.
 *
 * The router gives every role its own installation id (the role name) and its own binding, so a
 * single host can drive a mixed scenario: one session of a role runs a TypeScript actor on the test
 * clock while another session of another role runs a live harness binding, and each call, reading
 * and transcript stays on its role's side. A live binding under another installation id is adapted:
 * the session ids it names carry the role's id outside and its own id on the inside.
 */

import { harnessId, sessionId } from "@niwa-labs/harness";
import type {
  AskAnswer,
  AskOptions,
  DelegationControl,
  Harness,
  HarnessBinding,
  LifeEvent,
  Locator,
  SessionControl,
  SessionEvent,
  SessionId,
  SessionInfo,
  SessionReading,
  SessionRecord,
  SessionSourceFingerprint,
} from "@niwa-labs/harness";

import { actorHarness } from "./actor-harness.ts";
import type { ActorFunction, ActorHarness, ActorHarnessOptions } from "./actor-harness.ts";
import type { TestClock } from "./index.ts";

/** The options of an actor role: everything an actor harness takes except the id and role, which are the role name. */
export type ActorRoleOptions<State extends object = Record<string, unknown>> = Omit<
  ActorHarnessOptions<State>,
  "id" | "role"
> & {
  readonly id?: string;
  readonly role?: string;
};

/** What one role may be bound to. The roles of one scenario may each carry their own state type. */
export type HybridRole<State extends object = any> =
  | ActorFunction<State>
  | ActorRoleOptions<State>
  | HarnessBinding
  | ActorHarness<State>
  | { readonly binding: HarnessBinding }
  | { readonly live: HarnessBinding };

/** What `hybridHarnessRouter` is given. */
export interface HybridHarnessRouterOptions {
  /** The role name to backend map, in registration order. */
  readonly roles: Readonly<Record<string, HybridRole<any>>>;
  /** The test clock actor roles share unless one names its own. Default: a fresh `testClock()`. */
  readonly clock?: TestClock;
  /** The host home actor roles' `ctx.callTool` clients connect to unless one names its own. */
  readonly home?: string;
}

/** A scenario's roles, each routed to its own binding. */
export interface HybridHarnessRouter {
  /** Every role's binding, by role name (its installation id). */
  readonly roles: Readonly<Record<string, HarnessBinding>>;
  /** Every role's binding, in declaration order, for `sessions({ harnesses })` and `history({ harnesses })`. */
  readonly bindings: readonly HarnessBinding[];
  /** The actor harness behind each code role, by role name. */
  readonly actors: Readonly<Record<string, ActorHarness<any>>>;
  /** Route a role to its binding; refuses an unknown role by name. */
  bindingOf(role: string): HarnessBinding;
  /** Route a role to its installation. */
  instanceOf(role: string): Harness;
  /** Route a role's control calls to its side. */
  controlOf(role: string): SessionControl;
  /** Route a role's reading calls to its side. */
  readingOf(role: string): SessionReading;
  /** Stop every code actor role. Live bindings belong to the test and are left alone. */
  dispose(): Promise<void>;
}

function isHarnessBinding(value: unknown): value is HarnessBinding {
  return (
    typeof value === "object" &&
    value !== null &&
    "instance" in value &&
    typeof (value as { readonly instance?: unknown }).instance === "object" &&
    (value as { readonly instance?: unknown }).instance !== null
  );
}

function isActorHarness(value: unknown): value is ActorHarness {
  return (
    typeof value === "object" &&
    value !== null &&
    "instance" in value &&
    "binding" in value &&
    "control" in value &&
    "reading" in value &&
    "dispose" in value &&
    "clock" in value
  );
}

function isActorRoleOptions(value: unknown): value is ActorRoleOptions {
  return (
    typeof value === "object" &&
    value !== null &&
    "actor" in value &&
    typeof (value as { readonly actor?: unknown }).actor === "function"
  );
}

/** A role-bound view of a live binding under another installation id. */
function adaptBinding(role: string, source: HarnessBinding): HarnessBinding {
  const roleId = harnessId(role);
  if (source.instance.id === roleId) return source;
  const sourceId = source.instance.id;

  const toSource = (id: SessionId): SessionId =>
    id.harness === roleId ? sessionId(sourceId, id.native) : id;
  const toRole = (id: SessionId): SessionId =>
    id.harness === sourceId ? sessionId(roleId, id.native) : id;
  const refToRole = (ref: string): string =>
    ref.startsWith(`${sourceId} `) ? `${roleId} ${ref.slice(sourceId.length + 1)}` : ref;

  const mapRecord = (record: SessionRecord): SessionRecord => {
    if (record.kind !== "nested") return record;
    const child = toRole(record.child);
    return child === record.child ? record : { ...record, child };
  };
  const mapInfo = (info: SessionInfo): SessionInfo => {
    const parent = (info as { readonly parent?: unknown }).parent;
    return {
      ...info,
      id: toRole(info.id),
      ...(typeof parent === "string" ? { parent: refToRole(parent) } : {}),
    } as SessionInfo;
  };
  const mapFingerprint = (entry: SessionSourceFingerprint): SessionSourceFingerprint =>
    entry.info === undefined ? entry : { ...entry, info: mapInfo(entry.info) };
  const mapRecords = (records: AsyncIterable<SessionRecord>): AsyncIterable<SessionRecord> => ({
    async *[Symbol.asyncIterator](): AsyncGenerator<SessionRecord> {
      for await (const record of records) yield mapRecord(record);
    },
  });
  const mapLife = (events: AsyncIterable<LifeEvent>): AsyncIterable<LifeEvent> => ({
    async *[Symbol.asyncIterator](): AsyncGenerator<LifeEvent> {
      for await (const event of events) {
        if (event.kind !== "nested") {
          yield event;
          continue;
        }
        const child = toRole(event.child);
        yield child === event.child ? event : { ...event, child };
      }
    },
  });

  let control: SessionControl | undefined;
  if (source.control !== undefined) {
    const inner = source.control;
    const delegation: DelegationControl | undefined =
      inner.delegation === undefined
        ? undefined
        : {
            get: (id) => inner.delegation!.get(toSource(id)),
            stop: (id, options) => inner.delegation!.stop(toSource(id), options),
            message: (id, options) => inner.delegation!.message(toSource(id), options),
            transcript: (id, options) => inner.delegation!.transcript(toSource(id), options),
          };
    control = {
      ...(inner.contextChannels === undefined ? {} : { contextChannels: inner.contextChannels }),
      async start(options) {
        const started = await inner.start(options);
        return { ...started, session: toRole(started.session) };
      },
      async resume(id, options) {
        await inner.resume(toSource(id), options);
      },
      ...(inner.attachIdle === undefined
        ? {}
        : {
            async attachIdle(id: SessionId, options: Omit<Parameters<NonNullable<SessionControl["attachIdle"]>>[1], "prompt">) {
              await inner.attachIdle!(toSource(id), options);
            },
          }),
      async send(id, message, options) {
        return await inner.send(toSource(id), message, options);
      },
      async interrupt(id) {
        await inner.interrupt(toSource(id));
      },
      ...(inner.compact === undefined
        ? {}
        : {
            async compact(id: SessionId, options?: Parameters<NonNullable<SessionControl["compact"]>>[1]) {
              return await inner.compact!(toSource(id), options);
            },
          }),
      async ask<T>(id: SessionId, options: AskOptions<T>): Promise<AskAnswer<T>> {
        const answer = await inner.ask(toSource(id), options);
        return { ...answer, session: toRole(answer.session) };
      },
      life(id) {
        return mapLife(inner.life(toSource(id)));
      },
      async state(id) {
        return await inner.state(toSource(id));
      },
      ...(delegation === undefined ? {} : { delegation }),
      ...(inner.listModels === undefined ? {} : { listModels: () => inner.listModels!() }),
      ...(inner.close === undefined
        ? {}
        : {
            async close(id: SessionId) {
              await inner.close!(toSource(id));
            },
          }),
      ...(inner.dispose === undefined
        ? {}
        : {
            async dispose() {
              await inner.dispose!();
            },
          }),
    };
  }

  let reading: SessionReading | undefined;
  if (source.reading !== undefined) {
    const inner = source.reading;
    reading = {
      async *list(filter) {
        for await (const info of inner.list(filter)) yield mapInfo(info);
      },
      ...(inner.probe === undefined
        ? {}
        : {
            probe: () => {
              const probed = inner.probe!();
              if (probed instanceof Promise) return probed.then((entries) => entries.map(mapFingerprint));
              return (async function* (): AsyncGenerator<SessionSourceFingerprint> {
                for await (const entry of probed) yield mapFingerprint(entry);
              })();
            },
          }),
      async *read(id, from) {
        for await (const record of inner.read(toSource(id), from)) yield mapRecord(record);
      },
      ...(inner.watch === undefined ? {} : { watch: (id: SessionId) => mapRecords(inner.watch!(toSource(id))) }),
      async raw(id, locator) {
        return await inner.raw(toSource(id), locator);
      },
      rawSchema: inner.rawSchema,
      async coverage(id, from) {
        return await inner.coverage(toSource(id), from);
      },
      ...(inner.samePosition === undefined
        ? {}
        : { samePosition: (a: Locator, b: Locator) => inner.samePosition!(a, b) }),
      ...(inner.storageGroup === undefined ? {} : { storageGroup: () => inner.storageGroup!() }),
    };
  }

  return {
    instance: { ...source.instance, id: roleId },
    ...(control === undefined ? {} : { control }),
    ...(reading === undefined ? {} : { reading }),
    ...(source.insert === undefined ? {} : { insert: source.insert }),
    ...(source.quotaPool === undefined ? {} : { quotaPool: source.quotaPool }),
    ...(source.options === undefined ? {} : { options: source.options }),
    ...(source.profile === undefined ? {} : { profile: source.profile }),
    ...(source.confinement === undefined ? {} : { confinement: source.confinement }),
  };
}

/**
 * Bind every role of a scenario to either a code actor function or a live harness binding.
 *
 * ```ts
 * const router = hybridHarnessRouter({
 *   clock,
 *   home: home.path,
 *   roles: { worker: workerActor, reviewer: liveFakeHarness.binding },
 * });
 * baseStack({ harnesses: router.bindings });
 * ```
 *
 * Each role's installation id is its role name, so a host starts a session for a role with
 * `session.start({ harness: "worker" })`. A live binding registered under another id is adapted to
 * the role id; its session ids, nested records and listings follow.
 */
export function hybridHarnessRouter(options: HybridHarnessRouterOptions): HybridHarnessRouter {
  const entries = Object.entries(options.roles);
  if (entries.length === 0) throw new TypeError("hybridHarnessRouter needs at least one role");
  const roles: Record<string, HarnessBinding> = {};
  const bindings: HarnessBinding[] = [];
  const actors: Record<string, ActorHarness<any>> = {};
  const sharedClock = options.clock;
  const sharedHome = options.home;

  for (const [role, source] of entries) {
    if (role.trim() === "") throw new TypeError("a hybrid role name must not be empty");
    harnessId(role);
    if (Object.hasOwn(roles, role)) throw new Error(`the hybrid role "${role}" is bound twice`);

    let binding: HarnessBinding;
    if (typeof source === "function") {
      const actor = actorHarness({
        id: role,
        role,
        actor: source,
        ...(sharedClock === undefined ? {} : { clock: sharedClock }),
        ...(sharedHome === undefined ? {} : { home: sharedHome }),
      });
      actors[role] = actor;
      binding = actor.binding;
    } else if (isActorRoleOptions(source)) {
      const { id: _id, role: ownRole, clock: ownClock, home: ownHome, ...rest } = source;
      const actor = actorHarness({
        ...rest,
        id: role,
        role: ownRole ?? role,
        ...((ownClock ?? sharedClock) === undefined ? {} : { clock: ownClock ?? sharedClock }),
        ...((ownHome ?? sharedHome) === undefined ? {} : { home: ownHome ?? sharedHome }),
      });
      actors[role] = actor;
      binding = actor.binding;
    } else if (isActorHarness(source)) {
      actors[role] = source;
      binding = adaptBinding(role, source.binding);
    } else if (typeof source === "object" && source !== null && "live" in source) {
      const live = (source as { readonly live: HarnessBinding }).live;
      if (!isHarnessBinding(live)) throw new TypeError(`the hybrid role "${role}" names a live binding that is not one`);
      binding = adaptBinding(role, live);
    } else if (typeof source === "object" && source !== null && "binding" in source) {
      const live = (source as { readonly binding: HarnessBinding }).binding;
      if (!isHarnessBinding(live)) throw new TypeError(`the hybrid role "${role}" names a binding that is not one`);
      binding = adaptBinding(role, live);
    } else if (isHarnessBinding(source)) {
      binding = adaptBinding(role, source);
    } else {
      throw new TypeError(
        `the hybrid role "${role}" is neither an actor function, actor options nor a live HarnessBinding`,
      );
    }
    roles[role] = binding;
    bindings.push(binding);
  }

  const bindingOf = (role: string): HarnessBinding => {
    if (!Object.hasOwn(roles, role)) {
      throw new Error(`unknown hybrid role "${role}" (roles: ${Object.keys(roles).join(", ")})`);
    }
    return roles[role]!;
  };

  return {
    roles: Object.freeze({ ...roles }),
    bindings: Object.freeze([...bindings]),
    actors: Object.freeze({ ...actors }),
    bindingOf,
    instanceOf: (role: string): Harness => bindingOf(role).instance,
    controlOf: (role: string): SessionControl => {
      const binding = bindingOf(role);
      if (binding.control === undefined) throw new Error(`the hybrid role "${role}" has no control side`);
      return binding.control;
    },
    readingOf: (role: string): SessionReading => {
      const binding = bindingOf(role);
      if (binding.reading === undefined) throw new Error(`the hybrid role "${role}" has no reading side`);
      return binding.reading;
    },
    dispose: async (): Promise<void> => {
      for (const actor of Object.values(actors)) await actor.dispose();
    },
  };
}
