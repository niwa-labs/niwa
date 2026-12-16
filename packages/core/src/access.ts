/**
 * Access: who a principal is, and the records of grants.
 *
 * A token is a short random string a client shows in `hello`. The host keeps `HMAC(host.key,
 * token)` in the journal, never the token, and the table folds from those records, so a restart
 * knows every token it made. What a connection is called does not matter: only the token says
 * who it is. The grants, the profiles and the switch are records too; the table is what they say.
 */

import { z } from "zod";

import { actionName } from "./action.ts";
import { Address } from "./address.ts";
import { RuleSpecSchema, grantId } from "./grant.ts";
import type { RuleSpec } from "./grant.ts";
import { record } from "./record.ts";
import { CORE } from "./types.ts";
import type {
  ActionName,
  ActionTarget,
  Caller,
  ClientId,
  Effect,
  Grant,
  GrantId,
  JsonSchema,
  PluginName,
  Principal,
  PrincipalId,
  PrincipalKind,
  Recovery,
} from "./types.ts";

/** The file of the host's key, in the home. */
export const HOST_KEY_FILE = "host.key";
/** The file of the owner's token, in the home: the owner's own tools read it by themselves. */
export const OWNER_TOKEN_FILE = "owner.token";

/** The journal's database, in the home: SQLite keeps its log and its shared memory beside it. */
export const JOURNAL_FILE = "journal.db";

/**
 * The places of a home a process in a box never reaches unless it is asked for by name: the host's
 * key, the owner's token and the journal. The secret store is the host's to add, wherever it is.
 */
export function closedPlacesOf(home: string): string[] {
  return [HOST_KEY_FILE, OWNER_TOKEN_FILE, JOURNAL_FILE, `${JOURNAL_FILE}-wal`, `${JOURNAL_FILE}-shm`].map((file) => `${home}/${file}`);
}

/** The environment variable that carries a session's token into the process it started. */
export const TOKEN_ENV = "NIWA_ID";

/** Marks the dedicated stdio server of an opted-in managed session. */
export const MCP_TURN_FENCE_ENV = "NIWA_MCP_TURN_FENCE";

/** The id of a principal: not empty, no whitespace. */
export function principalId(text: string): PrincipalId {
  if (typeof text !== "string" || text.length === 0 || /\s/.test(text)) {
    throw new TypeError(`a principal id must be a non-empty string without whitespace: ${JSON.stringify(text)}`);
  }
  return text as PrincipalId;
}

/** The owner: one per host. */
export const OWNER: Principal = { kind: "owner", id: principalId("owner") };

/** The run named by a run principal, including a later execution of that run. */
export function runIdOfPrincipal(id: string): string {
  return id.split("/", 1)[0]!;
}

/** A principal of a kind, called by an id. */
export function principalOf(kind: PrincipalKind, id: string): Principal {
  return { kind, id: principalId(id) };
}

/** The caller a principal is when a plugin acts for it: the grant of the principal decides what it may do. */
export function callerOf(principal: Principal): Caller {
  return { kind: "client", id: `${principal.kind}:${principal.id}` as ClientId, principal };
}

/** The schema of a principal as it is stored and travels. */
export const principalSchema = z.strictObject({
  kind: z.enum(["owner", "session", "run", "plugin", "client"]),
  id: z.string().min(1).transform((id) => principalId(id)),
});

export const grantIdSchema = z.string().min(1).transform((id) => grantId(id));

/** Whose grant a grant came from, for attribution and for the cascade. */
export const ParentSchema = z.strictObject({ principal: principalSchema, grant: grantIdSchema });

/** The data of a `niwa.access.granted` record: the record's own id is the grant's id. */
export const GrantedData = z.strictObject({
  principal: principalSchema,
  rules: z.array(RuleSpecSchema),
  parent: ParentSchema.optional(),
});

/** A grant was issued, or a principal was given another one: what a plugin that derived rights from it reacts to. */
export const AccessGranted = record(CORE.accessGranted, GrantedData);

/** The data of a `niwa.access.closed` record. */
export const ClosedData = z.strictObject({
  grant: grantIdSchema,
  principal: principalSchema,
  reason: z.string().min(1),
});

/** A grant was closed: what a plugin that started the subject reacts to by stopping it. */
export const AccessClosed = record(CORE.accessClosed, ClosedData);

/** A grant that was issued to a principal, and where it stands. */
export interface GrantEntry {
  readonly id: GrantId;
  readonly principal: Principal;
  readonly grant: Grant;
  readonly parent?: { readonly principal: Principal; readonly grant: GrantId };
  /** Why it was closed; undefined while it lives. */
  readonly closed?: string;
}

/** What a caller stands on when a call is decided. */
export type Standing =
  /** Nothing limits it: the host, a handler, a plugin, a principal the host made a token for and gave no grant. */
  | { readonly kind: "unlimited" }
  /** Its grant decides. */
  | { readonly kind: "limited"; readonly id: GrantId; readonly grant: Grant }
  /** Its grant was closed. */
  | { readonly kind: "closed"; readonly id: GrantId; readonly reason: string }
  /** The emergency switch is off and it is not the owner. */
  | { readonly kind: "off" };

/** The brand a value gets only from an entry boundary: it has no value, so nothing outside can write it. */
declare const VERIFIED: unique symbol;

/** A principal an entry boundary (a transport, a token check) established: a `Principal` nobody forged by a cast. */
export type VerifiedPrincipal = Principal & { readonly [VERIFIED]: "principal" };

/** The address of a channel (a session, a client, an agent) an entry boundary established. */
export type VerifiedChannel = Address & { readonly [VERIFIED]: "channel" };

/** What the boundaries made, and for which kind of value. A cast cannot add to it. */
const MINTED = new WeakMap<object, { readonly boundary: string; readonly as: "principal" | "channel" }>();

/**
 * An entry boundary: the place where who is calling, and over what channel, is established by a
 * check (a token shown in `hello`, a signed webhook) and not by a payload.
 *
 * Its constructors are the only way to a `VerifiedPrincipal` or a `VerifiedChannel`: the value is
 * frozen and registered by the boundary that made it, so `isVerifiedPrincipal` tells a made one from
 * one that was cast, and `boundaryOf` says which boundary vouched for it.
 */
export interface EntryBoundary {
  readonly name: string;
  /** A principal this boundary has verified. */
  principal(kind: PrincipalKind, id: string): VerifiedPrincipal;
  /** A channel this boundary has verified: a valid address, refused otherwise. */
  channel(address: unknown): VerifiedChannel;
}

/** The boundary of a name. Make one where the check is made, and nowhere else. */
export function entryBoundary(name: string): EntryBoundary {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new TypeError("an entry boundary needs a name");
  }
  return Object.freeze({
    name,
    principal(kind: PrincipalKind, id: string): VerifiedPrincipal {
      const made = Object.freeze({ kind: principalSchema.shape.kind.parse(kind), id: principalId(id) });
      MINTED.set(made, { boundary: name, as: "principal" });
      return made as VerifiedPrincipal;
    },
    channel(address: unknown): VerifiedChannel {
      const made = Object.freeze({ ...Address.parse(address) });
      MINTED.set(made, { boundary: name, as: "channel" });
      return made as VerifiedChannel;
    },
  });
}

/** Did a boundary make this principal, as opposed to a value cast to the type? */
export function isVerifiedPrincipal(value: unknown): value is VerifiedPrincipal {
  return typeof value === "object" && value !== null && MINTED.get(value)?.as === "principal";
}

/** Did a boundary make this channel? */
export function isVerifiedChannel(value: unknown): value is VerifiedChannel {
  return typeof value === "object" && value !== null && MINTED.get(value)?.as === "channel";
}

/** The name of the boundary that vouched for a verified principal or channel. */
export function boundaryOf(value: VerifiedPrincipal | VerifiedChannel): string {
  const minted = MINTED.get(value);
  if (minted === undefined) throw new TypeError("not made by an entry boundary");
  return minted.boundary;
}

/**
 * What a live scope computes for one request: a grant, or the rules of one as they are written.
 * Whatever it says is held together with the standing grant of the principal, never instead of it.
 */
export type ScopePolicy = Grant | readonly RuleSpec[];

/** Live restrictions of a scope. The host supplies the trusted caller for requests. An owner may
 * query a policy without a request. A policy that throws denies the request. */
export type ScopePolicyFn = (caller?: Caller) => ScopePolicy | Promise<ScopePolicy>;

/** The public face of an action as a scope offers it: a tool of the catalog the scope may call. */
export interface ScopedTool {
  readonly name: ActionName;
  /** The name of the tool on a surface that cannot hold dots (`notes_read`). */
  readonly tool: string;
  readonly description: string;
  readonly effect: Effect;
  readonly recovery: Recovery;
  readonly plugin?: PluginName;
  readonly input: JsonSchema;
}

/** How a call through a scope is made. */
export interface ScopeCallOptions {
  /** Why the call is made: shown in the question when a rule asks. */
  readonly reason?: string;
  /** Stop the call when it aborts. */
  readonly signal?: AbortSignal;
}

/**
 * A principal held to its standing grant and to a live policy at once.
 *
 * Both must permit a call: a deny of either is a deny, `@target` and `ask` of either are kept, and
 * the policy is read again after an `ask` is answered. The standing grant is never changed by it.
 */
export interface AccessScope {
  readonly principal: Principal;
  /** Call an action as the principal, through the standing grant and the live policy. */
  call<I, O, In = I>(target: ActionTarget<I, O, In>, input: NoInfer<In>, opts?: ScopeCallOptions): Promise<O>;
  /** The `call` rules both permit, with `@target` and `ask` preserved: what `session.start({ visible: { actions } })` takes. */
  visible(): Promise<RuleSpec[]>;
  /** The actions of the catalog the scope may call on at least one target: the tools its surface lists. */
  tools(): Promise<ScopedTool[]>;
}

/** `access.mine`: what a subject may do; the sessions module grants it to every session it starts. */
export const accessMine = actionName("access.mine");
