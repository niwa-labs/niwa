/**
 * app-broker.ts — trusted server-side Niwa App Broker, policy enforcer,
 * viewing-session lifecycle manager, MessagePort handshake validator, and crash-loop guard.
 *
 * Security invariants (Astra §2.7 + Owner Override #1):
 * - Every viewing session is bound server-side to `(appId, digest, generation, readOnly, viewer, policy)`.
 * - Any `appId`, `version`, or foreign `kv` namespace supplied in sandboxed arguments is rejected/ignored.
 * - `fullAccessPlugins` (Owner Override #1) grants automatic full access to selected plugins without
 *   per-release approval, while unlisted plugins remain closed unless explicitly approved.
 * - Hard-blocked security boundaries (`access.*`, `plugin.*`, `niwa.host.*`, owner decision actions,
 *   foreign KV, app lifecycle escalation, generic dispatchers) are ALWAYS denied.
 * - Enforces payload size, sliding-window rate, and max in-flight concurrency limits.
 * - `MessagePort` handshake validates EXACT `event.source === contentWindow` + one-time `nonce` + one-time bind.
 */

import { randomBytes } from "node:crypto";

import { actionName, CallError } from "@niwa-labs/core";
import type { NiwaApi } from "@niwa-labs/client";
import {
  formatTarget,
  safeParseTarget,
  SURFACE_READ_ACTION,
  type ClientErrorCode,
  type JsonObject,
  type StateEntry,
  type ThemeInfo,
  type ViewerSummary,
} from "@niwa-labs/surface/contract";

import {
  APP_PORT_PROTOCOL_VERSION,
  MAX_REPORT_MESSAGE_CHARS,
  MAX_REPORT_STACK_CHARS,
  REPORT_DEDUP_WINDOW_MS,
  REPORT_MAX_PER_WINDOW,
  REPORT_RATE_WINDOW_MS,
  sanitizeReportText,
  type MessagePortLike,
  type ParentToSandboxFrame,
  type SandboxToParentFrame,
} from "./app-bootstrap.ts";
import { isDenied } from "./denial.ts";

/** Default limits enforced on every sandboxed viewing session. */
export const DEFAULT_MAX_RPC_PAYLOAD_BYTES = 1024 * 1024; // 1 MiB JSON RPC
export const DEFAULT_RATE_LIMIT_MAX = 120;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 1_000;
export const DEFAULT_MAX_IN_FLIGHT = 16;
export const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1_000; // 12 hours

export interface AppWorkflowBinding {
  readonly workflowId: string;
  readonly workflowVersion?: string;
}

export interface AppEffectivePolicy {
  readonly fullAccessPlugins: readonly string[];
  readonly approvedActions: readonly string[];
  readonly capabilities: {
    readonly state: true;
    readonly files: boolean;
    readonly workflows: boolean;
    readonly sessions: boolean;
    readonly requests: boolean;
  };
  readonly workflowBindings: Readonly<Record<string, AppWorkflowBinding>>;
  readonly approvalStatus: "approved" | "pendingApproval" | "rejected";
  readonly external: readonly string[];
}

export interface AppBrokerLimits {
  readonly maxPayloadBytes?: number;
  readonly rateLimitMax?: number;
  readonly rateLimitWindowMs?: number;
  readonly maxInFlight?: number;
  readonly sessionTtlMs?: number;
  readonly now?: () => number;
}

export interface AppViewSessionInput {
  readonly appId: string;
  readonly digest: string;
  readonly generation: number;
  readonly readOnly: boolean;
  readonly viewer: { readonly id: string; readonly kind: string; readonly owner: boolean };
  readonly accessVersion?: string;
  readonly policy: AppEffectivePolicy;
}

export interface AppViewSession {
  readonly id: string;
  readonly appId: string;
  readonly digest: string;
  readonly generation: number;
  readonly readOnly: boolean;
  readonly viewer: { readonly id: string; readonly kind: string; readonly owner: boolean };
  readonly accessVersion?: string;
  readonly policy: AppEffectivePolicy;
  readonly createdAt: number;
  readonly expiresAt: number;
  destroyed: boolean;
  writeRevoked: boolean;
  inFlight: number;
  readonly rateWindow: number[];
  readonly recentReports: Map<string, number>;
  readonly reportWindow: number[];
  readonly onRevoke: Set<(reason: string) => void>;
}

export type BrokerRpcResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: { readonly code: ClientErrorCode; readonly message: string; readonly details?: JsonObject } };

const HARD_BLOCKED_PREFIXES = ["access.", "plugin.", "niwa.host.", "kv."] as const;
const HARD_BLOCKED_EXACT = new Set([
  "app.publish",
  "app.activate",
  "app.remove",
  "app.approve",
  "app.workflow.start",
  "app.workflow.provenance",
  "initiative.generate",
  "initiative.approve",
  "initiative.review",
  "initiative.restore",
  "request.answer",
  "initiative.check",
  "initiative.decide",
  "initiative.submit",
  "initiative.delegate",
  "initiative.refresh",
  "delegate.decide",
  "delegate.revoke",
  "rin.proposal.approve",
  "rin.proposal.reject",
  "rin.edit.apply",
  "tool_call",
  "tool_search",
]);

/** Canonical mapping from plural/canonical plugin names to action prefixes. */
const PLUGIN_ACTION_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  commitments: ["commitment.", "commitments."],
  sessions: ["session.", "sessions."],
  requests: ["request.", "requests."],
  tasks: ["task.", "tasks."],
  messages: ["message.", "messages."],
  timer: ["timer.", "timers."],
  timers: ["timer.", "timers."],
  agent: ["agent.", "agents."],
  agents: ["agent.", "agents."],
  workflow: ["workflow.", "workflows."],
  workflows: ["workflow.", "workflows."],
  apps: ["app.", "apps."],
};

/** Actions that are NEVER callable from an untrusted sandboxed app, regardless of config. */
export function isHardBlockedAppAction(action: string): boolean {
  if (HARD_BLOCKED_EXACT.has(action)) return true;
  return HARD_BLOCKED_PREFIXES.some((prefix) => action.startsWith(prefix));
}

/** Check whether an action name belongs to a plugin name (handling singular/plural prefixes). */
export function pluginMatchesAction(pluginName: string, action: string): boolean {
  const cleanPlugin = pluginName.trim().toLowerCase();
  if (cleanPlugin === "" || cleanPlugin === "*" || cleanPlugin === "access" || cleanPlugin === "plugin" || cleanPlugin === "host") {
    return false;
  }
  if (action.startsWith(`${cleanPlugin}.`)) return true;
  const aliases = PLUGIN_ACTION_PREFIXES[cleanPlugin];
  if (aliases !== undefined && aliases.some((prefix) => action.startsWith(prefix))) return true;
  // Handle simple trailing 's' singularization (e.g. "commitments" -> "commitment.").
  if (cleanPlugin.endsWith("s") && cleanPlugin.length > 2) {
    const singular = cleanPlugin.slice(0, -1);
    if (action.startsWith(`${singular}.`)) return true;
  }
  return false;
}

/** Check whether a permission pattern (plugin name, `prefix.*`, or exact action) allows `action`. */
export function permissionMatchesAction(pattern: string, action: string): boolean {
  const clean = pattern.trim();
  if (clean === "" || clean === "*") return false;
  if (clean === action) return true;
  if (clean.endsWith(".*")) {
    const prefix = clean.slice(0, -1);
    return action.startsWith(prefix);
  }
  if (!clean.includes(".")) {
    return pluginMatchesAction(clean, action);
  }
  return false;
}

/** Evaluate whether `action` is permitted by an app release's effective policy (Owner Override #1). */
export function isActionAllowedByPolicy(action: string, policy: AppEffectivePolicy): boolean {
  if (isHardBlockedAppAction(action)) return false;
  if (policy.approvalStatus === "rejected") return false;
  if (policy.fullAccessPlugins.some((plug) => pluginMatchesAction(plug, action))) return true;
  if (policy.approvalStatus === "approved" && policy.approvedActions.some((pat) => permissionMatchesAction(pat, action))) {
    return true;
  }
  return false;
}

/** Default safe policy when an app has no manifest or `app.get` omits explicit policy fields. */
export function defaultAppPolicy(workflows: Readonly<Record<string, string>> = {}): AppEffectivePolicy {
  const workflowBindings: Record<string, AppWorkflowBinding> = {};
  for (const [name, wfId] of Object.entries(workflows)) {
    workflowBindings[name] = { workflowId: wfId };
  }
  return {
    fullAccessPlugins: [],
    approvedActions: [],
    capabilities: {
      state: true,
      files: true,
      workflows: Object.keys(workflowBindings).length > 0,
      sessions: false,
      requests: false,
    },
    workflowBindings,
    approvalStatus: "approved",
    external: [],
  };
}

function brokerErr(code: ClientErrorCode, message: string, details?: JsonObject): BrokerRpcResult {
  return { ok: false, error: { code, message, ...(details === undefined ? {} : { details }) } };
}

function brokerOk(value: unknown): BrokerRpcResult {
  return { ok: true, value };
}

function mapHostError(error: unknown): BrokerRpcResult {
  if (isDenied(error)) {
    return brokerErr("denied", error instanceof Error ? error.message : String(error));
  }
  const msg = error instanceof Error ? error.message : String(error);
  const rawCode =
    error instanceof CallError
      ? error.code
      : error instanceof Error && "code" in error && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : undefined;

  if (rawCode === "KV_CONFLICT" || rawCode === "head-conflict" || /kv conflict|expected version|head conflict/i.test(msg)) {
    return brokerErr("conflict", msg);
  }
  if (rawCode === "NOT_FOUND" || /unknown app|unknown version|not found|unknown action/i.test(msg)) {
    return brokerErr("not_found", msg);
  }
  if (rawCode === "INVALID" || rawCode === "SCOPE") {
    return brokerErr("invalid", msg);
  }
  if (rawCode === "UNAVAILABLE" || rawCode === "LIMIT") {
    return brokerErr("unavailable", msg);
  }
  if (rawCode === "CONFLICT" || rawCode === "REFUSED") {
    return brokerErr("conflict", msg);
  }
  return brokerErr("unavailable", msg);
}

function parseIfVersion(raw: unknown): { readonly ok: true; readonly expectedVersion?: number } | { readonly ok: false; readonly message: string } {
  if (raw === undefined) return { ok: true };
  if (raw === null) return { ok: true, expectedVersion: 0 };
  if (typeof raw === "string") {
    if (!/^[1-9][0-9]*$/.test(raw)) {
      return { ok: false, message: `invalid ifVersion "${raw}": expected positive integer string or null` };
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed)) {
      return { ok: false, message: "ifVersion out of safe integer range" };
    }
    return { ok: true, expectedVersion: parsed };
  }
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
    return { ok: true, expectedVersion: raw };
  }
  return { ok: false, message: "ifVersion must be a version string, null, or omitted" };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasSpoofedAppId(args: Record<string, unknown>, boundAppId: string): boolean {
  if (typeof args.appId === "string" && args.appId !== boundAppId) return true;
  if (typeof args.namespace === "string" && args.namespace !== `app:${boundAppId}`) return true;
  return false;
}

function isReadOnlyActionName(action: string): boolean {
  if (["initiative.generation", "initiative.preview", "initiative.dataset"].includes(action)) return true;
  if (action === "initiative.view" || action === "initiative.inbox" || action === "rin.now") return true;
  return /\.(?:get|list|read|search|inspect|runs|status|open|check|guide|stats|explain|resolve|catalog|summary|overview)$/.test(action);
}

/**
 * Server-side authoritative Niwa App Broker.
 * Holds server-bound viewing sessions and enforces all security, policy, rate, and size checks.
 */
export class AppBroker {
  readonly #sessions = new Map<string, AppViewSession>();
  readonly #maxPayloadBytes: number;
  readonly #rateLimitMax: number;
  readonly #rateLimitWindowMs: number;
  readonly #maxInFlight: number;
  readonly #sessionTtlMs: number;
  readonly #now: () => number;

  constructor(limits: AppBrokerLimits = {}) {
    this.#maxPayloadBytes = limits.maxPayloadBytes ?? DEFAULT_MAX_RPC_PAYLOAD_BYTES;
    this.#rateLimitMax = limits.rateLimitMax ?? DEFAULT_RATE_LIMIT_MAX;
    this.#rateLimitWindowMs = limits.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
    this.#maxInFlight = limits.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
    this.#sessionTtlMs = limits.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.#now = limits.now ?? (() => Date.now());
  }

  /** Mint a new server-bound viewing session for a mounted sandboxed app instance. */
  createSession(input: AppViewSessionInput): AppViewSession {
    const now = this.#now();
    const id = `avs_${randomBytes(18).toString("base64url")}`;
    const session: AppViewSession = {
      id,
      appId: input.appId,
      digest: input.digest,
      generation: input.generation,
      readOnly: input.readOnly,
      viewer: input.viewer,
      accessVersion: input.accessVersion,
      policy: input.policy,
      createdAt: now,
      expiresAt: now + this.#sessionTtlMs,
      destroyed: false,
      writeRevoked: false,
      inFlight: 0,
      rateWindow: [],
      recentReports: new Map(),
      reportWindow: [],
      onRevoke: new Set(),
    };
    this.#sessions.set(id, session);
    return session;
  }

  /** Retrieve an active (non-destroyed, non-expired) viewing session, or undefined. */
  getSession(sessionId: string): AppViewSession | undefined {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) return undefined;
    if (session.destroyed || this.#now() >= session.expiresAt) {
      this.destroySession(sessionId, "viewing session expired");
      return undefined;
    }
    return session;
  }

  /** Destroy one viewing session immediately and notify listeners. */
  destroySession(sessionId: string, reason = "viewing session closed"): boolean {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) return false;
    this.#sessions.delete(sessionId);
    if (!session.destroyed) {
      session.destroyed = true;
      session.writeRevoked = true;
      for (const listener of [...session.onRevoke]) {
        try {
          listener(reason);
        } catch {
          // Ignore listener cleanup failures.
        }
      }
      session.onRevoke.clear();
    }
    return true;
  }

  /**
   * Revoke writes on mutable viewing sessions for `appId` whose digest/generation no longer matches head.
   * Ensures an old document holding an unsaved draft can NEVER write on behalf of a new version!
   */
  revokeStaleWritesForApp(appId: string, activeDigest: string, activeGeneration?: number): number {
    let count = 0;
    for (const session of this.#sessions.values()) {
      if (session.appId !== appId || session.readOnly) continue;
      if (session.digest !== activeDigest || (activeGeneration !== undefined && session.generation !== activeGeneration)) {
        session.writeRevoked = true;
        count += 1;
      }
    }
    return count;
  }

  /** Destroy all active viewing sessions (e.g. on grant revocation or web server shutdown). */
  destroyAll(reason = "web server closed"): void {
    for (const id of [...this.#sessions.keys()]) {
      this.destroySession(id, reason);
    }
  }

  /** Check payload size, rate limit, and concurrency before executing an RPC on a viewing session. */
  async handleRpc(
    api: NiwaApi,
    sessionId: string,
    op: string,
    args: unknown,
    rawPayloadBytes?: number,
  ): Promise<BrokerRpcResult> {
    const session = this.getSession(sessionId);
    if (session === undefined) {
      return brokerErr("denied", "viewing session is expired, closed, or revoked");
    }

    const payloadBytes = rawPayloadBytes ?? Buffer.byteLength(JSON.stringify(args ?? null), "utf8");
    if (payloadBytes > this.#maxPayloadBytes) {
      return brokerErr("invalid", `RPC payload exceeds ${String(this.#maxPayloadBytes)} byte limit`);
    }

    const now = this.#now();
    while (session.rateWindow.length > 0 && now - session.rateWindow[0]! >= this.#rateLimitWindowMs) {
      session.rateWindow.shift();
    }
    if (session.rateWindow.length >= this.#rateLimitMax) {
      return brokerErr("unavailable", "app rate limit exceeded");
    }
    if (session.inFlight >= this.#maxInFlight) {
      return brokerErr("unavailable", "too many concurrent in-flight app requests");
    }

    session.rateWindow.push(now);
    session.inFlight += 1;
    try {
      return await this.#dispatch(api, session, op, args);
    } finally {
      session.inFlight = Math.max(0, session.inFlight - 1);
    }
  }

  async #dispatch(api: NiwaApi, session: AppViewSession, op: string, rawArgs: unknown): Promise<BrokerRpcResult> {
    const args = isObjectRecord(rawArgs) ? rawArgs : {};
    const boundNamespace = `app:${session.appId}`;
    const writesBlocked = session.readOnly || session.writeRevoked;

    if (hasSpoofedAppId(args, session.appId)) {
      return brokerErr("denied", "cross-app or foreign namespace access is forbidden");
    }

    switch (op) {
      case "viewer": {
        const capabilities: string[] = ["state", "report", "ui"];
        if (session.policy.capabilities.files) capabilities.push("files");
        if (session.policy.capabilities.workflows) capabilities.push("workflows");
        if (session.policy.capabilities.sessions || session.policy.fullAccessPlugins.includes("sessions")) {
          capabilities.push("sessions");
        }
        if (session.policy.capabilities.requests || session.policy.fullAccessPlugins.includes("requests")) {
          capabilities.push("requests");
        }
        const summary: ViewerSummary = {
          principal: { kind: session.viewer.kind, id: session.viewer.id },
          audience: session.viewer.owner ? "owner" : "delegate",
          isOwner: session.viewer.owner,
          capabilities,
          allowedActions: [...session.policy.fullAccessPlugins.map((p) => `${p}.*`), ...session.policy.approvedActions],
          app: {
            id: session.appId,
            digest: session.digest,
            generation: session.generation,
            readOnly: writesBlocked,
          },
        };
        return brokerOk(summary);
      }

      case "state.get": {
        const key = typeof args.key === "string" && args.key.length > 0 ? args.key : undefined;
        if (key === undefined) return brokerErr("invalid", "state.get requires a non-empty key");
        try {
          const res = (await api.call(actionName("kv.get"), {
            namespace: boundNamespace,
            key,
            detail: "full",
          })) as { entry?: { value?: unknown; version: number; updatedAt?: number } | null };
          if (res.entry === null || res.entry === undefined) return brokerOk(null);
          const entry: StateEntry = {
            key,
            value: res.entry.value,
            version: String(res.entry.version),
            ...(res.entry.updatedAt === undefined ? {} : { updatedAt: res.entry.updatedAt }),
          };
          return brokerOk(entry);
        } catch (error) {
          return mapHostError(error);
        }
      }

      case "state.set": {
        if (writesBlocked) {
          return brokerErr(
            session.readOnly ? "denied" : "conflict",
            session.readOnly ? "pinned digest view is read-only" : "stale app version cannot write",
          );
        }
        const key = typeof args.key === "string" && args.key.length > 0 ? args.key : undefined;
        if (key === undefined) return brokerErr("invalid", "state.set requires a non-empty key");
        if (!("value" in args) || args.value === undefined) {
          return brokerErr("invalid", "state.set requires a JSON-serializable value");
        }
        const ver = parseIfVersion(args.ifVersion);
        if (!ver.ok) return brokerErr("invalid", ver.message);
        try {
          const res = (await api.call(actionName("kv.set"), {
            namespace: boundNamespace,
            key,
            value: args.value,
            ...(ver.expectedVersion === undefined ? {} : { expectedVersion: ver.expectedVersion }),
          })) as { key?: string; version: number };
          return brokerOk({ key: res.key ?? key, version: String(res.version) });
        } catch (error) {
          return mapHostError(error);
        }
      }

      case "state.delete": {
        if (writesBlocked) {
          return brokerErr(
            session.readOnly ? "denied" : "conflict",
            session.readOnly ? "pinned digest view is read-only" : "stale app version cannot write",
          );
        }
        const key = typeof args.key === "string" && args.key.length > 0 ? args.key : undefined;
        if (key === undefined) return brokerErr("invalid", "state.delete requires a non-empty key");
        const ver = parseIfVersion(args.ifVersion);
        if (!ver.ok) return brokerErr("invalid", ver.message);
        if (ver.expectedVersion === 0) return brokerErr("conflict", "cannot delete key with ifVersion: null");
        try {
          const res = (await api.call(actionName("kv.delete"), {
            namespace: boundNamespace,
            key,
            ...(ver.expectedVersion === undefined ? {} : { expectedVersion: ver.expectedVersion }),
          })) as { deleted: boolean };
          return brokerOk({ deleted: Boolean(res.deleted) });
        } catch (error) {
          return mapHostError(error);
        }
      }

      case "state.list": {
        const prefix = typeof args.prefix === "string" ? args.prefix : undefined;
        const opts = isObjectRecord(args.options) ? args.options : {};
        const limit = typeof opts.limit === "number" && Number.isInteger(opts.limit) && opts.limit > 0 ? Math.min(opts.limit, 1000) : 100;
        const cursor = typeof opts.cursor === "string" && opts.cursor.length > 0 ? opts.cursor : undefined;
        try {
          const res = (await api.call(actionName("kv.list"), {
            namespace: boundNamespace,
            ...(prefix === undefined ? {} : { prefix }),
            includeValues: true,
            limit,
            ...(cursor === undefined ? {} : { cursor }),
          })) as {
            entries?: Array<{ key: string; value?: unknown; version: number; updatedAt?: number }>;
            total?: number;
            nextCursor?: string;
            hasMore?: boolean;
          };
          const items: StateEntry[] = (res.entries ?? []).map((entry) => ({
            key: entry.key,
            value: entry.value,
            version: String(entry.version),
            ...(entry.updatedAt === undefined ? {} : { updatedAt: entry.updatedAt }),
          }));
          return brokerOk({
            items,
            ...(res.nextCursor === undefined ? {} : { nextCursor: res.nextCursor }),
            ...(res.hasMore === true ? { hasMore: true } : {}),
            ...(typeof res.total === "number" ? { total: res.total } : {}),
          });
        } catch (error) {
          return mapHostError(error);
        }
      }

      case "workflows.start": {
        if (writesBlocked) {
          return brokerErr("denied", session.readOnly ? "pinned digest view is read-only" : "stale app version cannot start workflows");
        }
        const localName = typeof args.name === "string" && args.name.trim().length > 0 ? args.name.trim() : undefined;
        if (localName === undefined) return brokerErr("invalid", "workflows.start requires a local workflow name");
        const bindings = session.policy.workflowBindings;
        const binding = Object.hasOwn(bindings, localName) ? bindings[localName] : undefined;
        if (binding === undefined) {
          return brokerErr("not_found", `app "${session.appId}" has no workflow named "${localName}" in this release`);
        }
        if (session.policy.approvalStatus !== "approved" || !binding.workflowVersion ||
            !Number.isSafeInteger(session.generation) || session.generation <= 0) {
          return brokerErr("denied", "workflow requires an approved, versioned app release");
        }
        if (Object.keys(args).some(key => key !== "name" && key !== "input")) {
          return brokerErr("denied", "only a local workflow name and its input may be supplied");
        }
        if (
          !session.policy.capabilities.workflows &&
          !isActionAllowedByPolicy("workflow.start", session.policy)
        ) {
          return brokerErr("denied", "app does not have permission to start workflows");
        }
        try {
          const started = (await api.call(actionName("app.workflow.start"), {
            id: session.appId,
            workflow: localName,
            expectedHead: session.digest,
            expectedGeneration: session.generation,
            expectedWorkflowId: binding.workflowId,
            expectedWorkflowVersion: binding.workflowVersion,
            ...(args.input === undefined ? {} : { args: args.input }),
          })) as { run: string };
          return brokerOk({ runId: started.run });
        } catch (error) {
          return mapHostError(error);
        }
      }

      case "workflows.inspect": {
        const runId = typeof args.runId === "string" && args.runId.length > 0 ? args.runId : undefined;
        if (runId === undefined) return brokerErr("invalid", "workflows.inspect requires runId");
        if (
          !session.policy.capabilities.workflows &&
          !isActionAllowedByPolicy("workflow.inspect", session.policy)
        ) {
          return brokerErr("denied", "app does not have permission to inspect workflows");
        }
        try {
          if (Object.keys(session.policy.workflowBindings).length || !isActionAllowedByPolicy("workflow.inspect", session.policy)) {
            const proof = await api.call(actionName("app.workflow.provenance"), { runs: [runId] });
            const launch = isObjectRecord(proof) && Array.isArray(proof.entries) && proof.entries.length === 1
              ? proof.entries[0] : undefined;
            const binding = isObjectRecord(launch) && typeof launch.workflow === "string" &&
              Object.hasOwn(session.policy.workflowBindings, launch.workflow)
              ? session.policy.workflowBindings[launch.workflow] : undefined;
            if (!binding || !binding.workflowVersion || launch.run !== runId || launch.appId !== session.appId ||
                launch.generation !== session.generation || launch.digest !== session.digest ||
                launch.workflowId !== binding.workflowId || launch.workflowVersion !== binding.workflowVersion) {
              return brokerErr("denied", "run does not belong to this app");
            }
          }
          const info = await api.call(actionName("workflow.inspect"), { run: runId, appId: session.appId });
          return brokerOk(info);
        } catch (error) {
          return mapHostError(error);
        }
      }

      case "sessions.start": {
        if (writesBlocked) return brokerErr("denied", "cannot start sessions in read-only or stale app view");
        if (!session.policy.capabilities.sessions && !isActionAllowedByPolicy("session.start", session.policy)) {
          return brokerErr("denied", "app does not have permission to start sessions");
        }
        const input = isObjectRecord(args.input) ? args.input : {};
        try {
          const started = (await api.call(actionName("session.start"), input)) as { session?: string; id?: string };
          return brokerOk({ sessionId: started.session ?? started.id ?? "" });
        } catch (error) {
          return mapHostError(error);
        }
      }

      case "sessions.send": {
        if (writesBlocked) return brokerErr("denied", "cannot send session messages in read-only or stale app view");
        if (!session.policy.capabilities.sessions && !isActionAllowedByPolicy("session.send", session.policy)) {
          return brokerErr("denied", "app does not have permission to message sessions");
        }
        const sessionIdArg = typeof args.sessionId === "string" && args.sessionId.length > 0 ? args.sessionId : undefined;
        const message = typeof args.message === "string" && args.message.length > 0 ? args.message : undefined;
        if (sessionIdArg === undefined || message === undefined) {
          return brokerErr("invalid", "sessions.send requires sessionId and message");
        }
        const opts = isObjectRecord(args.opts) ? args.opts : {};
        try {
          const sent = await api.call(actionName("session.send"), { ...opts, session: sessionIdArg, message });
          return brokerOk(sent);
        } catch (error) {
          return mapHostError(error);
        }
      }

      case "sessions.read": {
        if (!session.policy.capabilities.sessions && !isActionAllowedByPolicy("session.read", session.policy)) {
          return brokerErr("denied", "app does not have permission to read sessions");
        }
        const sessionIdArg = typeof args.sessionId === "string" && args.sessionId.length > 0 ? args.sessionId : undefined;
        if (sessionIdArg === undefined) return brokerErr("invalid", "sessions.read requires sessionId");
        const range = isObjectRecord(args.range) ? args.range : {};
        try {
          const read = (await api.call(actionName("session.read"), { ...range, session: sessionIdArg })) as Record<string, unknown>;
          const items = Array.isArray(read.items)
            ? read.items
            : Array.isArray(read.messages)
              ? read.messages
              : Array.isArray(read.entries)
                ? read.entries
                : [read];
          return brokerOk({
            items,
            ...(typeof read.nextCursor === "string" ? { nextCursor: read.nextCursor } : {}),
            ...(read.hasMore === true ? { hasMore: true } : {}),
            ...(typeof read.total === "number" ? { total: read.total } : {}),
          });
        } catch (error) {
          return mapHostError(error);
        }
      }

      case "requests.open": {
        if (!session.policy.capabilities.requests && !isActionAllowedByPolicy("request.open", session.policy)) {
          return brokerErr("denied", "app does not have permission to list open requests");
        }
        const opts = isObjectRecord(args.options) ? args.options : {};
        try {
          const res = (await api.call(actionName("request.open"), opts)) as { requests?: unknown[]; total?: number; nextCursor?: string; hasMore?: boolean };
          return brokerOk({
            items: Array.isArray(res.requests) ? res.requests : [],
            ...(res.nextCursor === undefined ? {} : { nextCursor: res.nextCursor }),
            ...(res.hasMore === true ? { hasMore: true } : {}),
            ...(typeof res.total === "number" ? { total: res.total } : {}),
          });
        } catch (error) {
          return mapHostError(error);
        }
      }

      case "requests.review": {
        // Owner decisions NEVER execute inside an untrusted app: delegate to trusted parent UI.
        const requestId = typeof args.requestId === "string" && args.requestId.trim().length > 0 ? args.requestId.trim() : undefined;
        if (requestId === undefined || /[/?#\s\\]/.test(requestId)) {
          return brokerErr("invalid", "requests.review requires a valid requestId");
        }
        const canonical = `niwa://entity/request/${encodeURIComponent(requestId)}`;
        const checked = safeParseTarget(canonical);
        if (!checked.ok) return brokerErr("invalid", checked.error);
        return brokerOk({ kind: "review", target: formatTarget(checked.value) });
      }

      case "ui.navigate": {
        const rawTo = args.to;
        if (typeof rawTo === "string") {
          if (rawTo.startsWith("niwa://")) {
            const checked = safeParseTarget(rawTo);
            if (!checked.ok) return brokerErr("invalid", `invalid navigation target: ${checked.error}`);
            return brokerOk({ kind: "navigate", target: formatTarget(checked.value) });
          }
          // Safe app-internal relative path only (`/subpath`).
          if (
            rawTo.startsWith("/") &&
            !rawTo.startsWith("//") &&
            !/[\0\r\n\\]/.test(rawTo) &&
            !rawTo.split(/[?#]/, 1)[0]!.split("/").includes("..")
          ) {
            return brokerOk({ kind: "internalPath", path: rawTo });
          }
          return brokerErr("invalid", "ui.navigate accepts only canonical niwa:// targets or safe relative paths");
        }
        if (isObjectRecord(rawTo)) {
          try {
            const formatted = formatTarget(rawTo as never);
            return brokerOk({ kind: "navigate", target: formatted });
          } catch (error) {
            return brokerErr("invalid", error instanceof Error ? error.message : "invalid target object");
          }
        }
        return brokerErr("invalid", "ui.navigate requires a target");
      }

      case "ui.discuss": {
        const draft = isObjectRecord(args.draft) ? args.draft : undefined;
        if (draft === undefined) return brokerErr("invalid", "ui.discuss requires a draft object");
        return brokerOk({ kind: "discuss", draft });
      }

      case "call": {
        const action = typeof args.action === "string" ? args.action.trim() : "";
        if (action === "") return brokerErr("invalid", "call requires an action name");
        if (isHardBlockedAppAction(action)) {
          return brokerErr("denied", `action "${action}" is forbidden from sandboxed apps`);
        }
        const callInput = isObjectRecord(args.input) ? args.input : {};
        if (["viewerId", "actorPrincipalId", "principalId"].some(key => Object.hasOwn(callInput, key))) {
          return brokerErr("denied", "caller identity is bound by the server");
        }
        if (action === "workflow.start" && (typeof callInput.label === "string" && callInput.label.startsWith("app:"))) {
          return brokerErr("denied", "use workflows.start for app launches");
        }
        const scopedWorkflowRead = ["workflow.inspect", "workflow.wait", "workflow.runs", "workflow.list"].includes(action);
        if (scopedWorkflowRead && hasSpoofedAppId(callInput, session.appId)) {
          return brokerErr("denied", "cannot substitute the app for a workflow read");
        }
        // Enforce strict KV namespace confinement even if `kv` is somehow referenced.
        if (action.startsWith("kv.")) {
          if (typeof callInput.namespace === "string" && callInput.namespace !== boundNamespace) {
            return brokerErr("denied", `cross-namespace KV access to "${callInput.namespace}" is forbidden`);
          }
        }
        if (writesBlocked && !isReadOnlyActionName(action)) {
          return brokerErr("denied", session.readOnly ? "pinned digest view is read-only" : "stale app version cannot execute mutations");
        }
        if (!isActionAllowedByPolicy(action, session.policy)) {
          return brokerErr(
            "denied",
            `action "${action}" is not granted to app "${session.appId}" (not in fullAccessPlugins or approved permissions)`,
          );
        }
        try {
          const validName = actionName(action);
          const result = await api.call(validName, action.startsWith("kv.") ? { ...callInput, namespace: boundNamespace }
            : scopedWorkflowRead ? { ...callInput, appId: session.appId } : callInput);
          return brokerOk(result);
        } catch (error) {
          return mapHostError(error);
        }
      }

      case "read": {
        const key = args.key;
        if (typeof key === "string" && key.startsWith("surface:")) {
          const viewId = key.slice("surface:".length);
          if (!isActionAllowedByPolicy("surface.read", session.policy)) {
            return brokerErr("denied", "app does not have permission to read surface views");
          }
          try {
            const res = await api.call(SURFACE_READ_ACTION, { view: viewId });
            return brokerOk({ items: [res] });
          } catch (error) {
            return mapHostError(error);
          }
        }
        return brokerErr("unsupported", `unsupported read key "${String(key)}"`);
      }

      case "report": {
        const code = sanitizeReportText(typeof args.code === "string" ? args.code : "error", 64) || "error";
        const message = sanitizeReportText(typeof args.message === "string" ? args.message : "", MAX_REPORT_MESSAGE_CHARS);
        if (message === "") return brokerErr("invalid", "report requires a non-empty message");
        const stack = typeof args.stack === "string" ? sanitizeReportText(args.stack, MAX_REPORT_STACK_CHARS) : undefined;
        const source = typeof args.source === "string" ? sanitizeReportText(args.source, 256) : undefined;
        const line = typeof args.line === "number" && Number.isInteger(args.line) && args.line >= 0 ? args.line : undefined;
        const col = typeof args.column === "number" && Number.isInteger(args.column) && args.column >= 0 ? args.column : undefined;

        const now = this.#now();
        const dedupKey = `${code}:${message}`;
        const last = session.recentReports.get(dedupKey);
        if (last !== undefined && now - last < REPORT_DEDUP_WINDOW_MS) {
          return brokerOk({ deduplicated: true });
        }
        while (session.reportWindow.length > 0 && now - session.reportWindow[0]! >= REPORT_RATE_WINDOW_MS) {
          session.reportWindow.shift();
        }
        if (session.reportWindow.length >= REPORT_MAX_PER_WINDOW) {
          return brokerOk({ rateLimited: true });
        }
        session.recentReports.set(dedupKey, now);
        session.reportWindow.push(now);

        const kind = code === "unhandledrejection" ? "unhandledrejection" : code === "error" ? "error" : "custom";
        try {
          // ALWAYS bind report to server-tracked appId & digest (never trust client-supplied id/version!).
          await api.call(actionName("app.report"), {
            id: session.appId,
            version: session.digest,
            kind,
            code,
            message,
            ...(stack === undefined ? {} : { stack }),
            ...(source === undefined ? {} : { source }),
            ...(line === undefined ? {} : { line }),
            ...(col === undefined ? {} : { col }),
          });
          return brokerOk({ recorded: true });
        } catch (error) {
          return mapHostError(error);
        }
      }

      case "_checkHead": {
        try {
          const info = (await api.call(actionName("app.get"), { id: session.appId })) as {
            version?: string;
            head?: string;
            generation?: number;
          };
          const activeDigest = info.version ?? info.head;
          const activeGen = typeof info.generation === "number" ? info.generation : undefined;
          const stale =
            activeDigest !== undefined &&
            (activeDigest !== session.digest || (activeGen !== undefined && activeGen !== session.generation));
          if (stale && !session.readOnly) {
            session.writeRevoked = true;
          }
          return brokerOk({ digest: activeDigest, generation: activeGen, stale });
        } catch (error) {
          return mapHostError(error);
        }
      }

      default:
        return brokerErr("unsupported", `unknown app broker operation "${op}"`);
    }
  }
}

// -----------------------------------------------------------------------------
// Parent-side MessagePort handshake controller & CrashLoopGuard (unit-testable!)

export interface ContentWindowLike {
  postMessage(message: unknown, targetOrigin: string, transfer?: unknown[]): void;
}

export interface ParentPortHandshakeOptions {
  readonly expectedWindow: ContentWindowLike;
  readonly expectedNonce: string;
  readonly onRequest: (op: string, args: unknown) => Promise<BrokerRpcResult>;
  readonly onDirty?: (dirty: boolean) => void;
  readonly onBound?: () => void;
  readonly maxPayloadBytes?: number;
  readonly rateLimitMax?: number;
  readonly rateLimitWindowMs?: number;
  readonly maxInFlight?: number;
  readonly now?: () => number;
}

export interface ParentPortChannel {
  /** Feed a `window` `message` event from the parent document into the handshake validator. */
  handleWindowMessage(event: { readonly source: unknown; readonly data: unknown }): boolean;
  /** Push an event frame to an open subscription inside the sandbox. */
  sendEvent(subId: string, event: unknown): void;
  /** Push a theme update to the sandbox. */
  sendTheme(theme: ThemeInfo): void;
  /** Request an optional unsaved draft snapshot before reloading. */
  requestDraftSave(timeoutMs?: number): Promise<string | undefined>;
  /** Destroy the channel, close the port, and reject further handshake attempts. */
  destroy(reason?: string): void;
  readonly bound: boolean;
  readonly destroyed: boolean;
}

/**
 * Pure parent-side `MessagePort` handshake controller enforcing:
 * - EXACT `event.source === expectedWindow` check (never relies on opaque `"null"` origin!).
 * - One-time cryptographic `nonce` match.
 * - One-time instance bind (subsequent handshakes are rejected!).
 * - Payload size, sliding-window rate, and in-flight limits on port RPC messages.
 * - Clean channel teardown on navigation, version change, revocation, or close.
 */
export function createParentPortChannel(options: ParentPortHandshakeOptions): ParentPortChannel {
  const maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_RPC_PAYLOAD_BYTES;
  const rateLimitMax = options.rateLimitMax ?? DEFAULT_RATE_LIMIT_MAX;
  const rateLimitWindowMs = options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
  const maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
  const now = options.now ?? (() => Date.now());

  let port1: MessagePortLike | null = null;
  let bound = false;
  let destroyed = false;
  let inFlight = 0;
  const rateWindow: number[] = [];
  const draftResolvers = new Map<string, (draft: string | undefined) => void>();

  function post(frame: ParentToSandboxFrame): void {
    if (destroyed || port1 === null) return;
    try {
      port1.postMessage(frame);
    } catch {
      destroy("port send failed");
    }
  }

  function estimateBytes(args: unknown): number {
    if (args === undefined) return 0;
    if (isObjectRecord(args) && args.bytes instanceof Uint8Array) {
      // Allow binary file uploads up to 25 MiB (enforced separately by file handler).
      return 128;
    }
    try {
      return Buffer.byteLength(JSON.stringify(args), "utf8");
    } catch {
      return maxPayloadBytes + 1;
    }
  }

  function attachPort(p1: MessagePortLike): void {
    port1 = p1;
    p1.onmessage = (event: { readonly data: unknown }) => {
      if (destroyed) return;
      const msg = event.data as SandboxToParentFrame | null;
      if (msg === null || typeof msg !== "object" || msg.v !== APP_PORT_PROTOCOL_VERSION) return;

      if (msg.kind === "dirty") {
        options.onDirty?.(Boolean(msg.dirty));
        return;
      }
      if (msg.kind === "save-draft-reply") {
        const resolve = draftResolvers.get(msg.id);
        if (resolve !== undefined) {
          draftResolvers.delete(msg.id);
          resolve(typeof msg.draft === "string" ? msg.draft : undefined);
        }
        return;
      }
      if (msg.kind !== "req" || typeof msg.id !== "string" || typeof msg.op !== "string") return;

      const bytes = estimateBytes(msg.args);
      if (bytes > maxPayloadBytes) {
        post({
          v: APP_PORT_PROTOCOL_VERSION,
          kind: "res",
          id: msg.id,
          ok: false,
          error: { code: "invalid", message: `payload exceeds ${String(maxPayloadBytes)} bytes` },
        });
        return;
      }

      const ts = now();
      while (rateWindow.length > 0 && ts - rateWindow[0]! >= rateLimitWindowMs) {
        rateWindow.shift();
      }
      if (rateWindow.length >= rateLimitMax) {
        post({
          v: APP_PORT_PROTOCOL_VERSION,
          kind: "res",
          id: msg.id,
          ok: false,
          error: { code: "unavailable", message: "rate limit exceeded" },
        });
        return;
      }
      if (inFlight >= maxInFlight) {
        post({
          v: APP_PORT_PROTOCOL_VERSION,
          kind: "res",
          id: msg.id,
          ok: false,
          error: { code: "unavailable", message: "too many concurrent requests" },
        });
        return;
      }

      rateWindow.push(ts);
      inFlight += 1;
      void options
        .onRequest(msg.op, msg.args)
        .then(
          (result) => {
            if (destroyed) return;
            if (result.ok) {
              post({ v: APP_PORT_PROTOCOL_VERSION, kind: "res", id: msg.id, ok: true, value: result.value });
            } else {
              post({ v: APP_PORT_PROTOCOL_VERSION, kind: "res", id: msg.id, ok: false, error: result.error });
            }
          },
          (error: unknown) => {
            if (destroyed) return;
            post({
              v: APP_PORT_PROTOCOL_VERSION,
              kind: "res",
              id: msg.id,
              ok: false,
              error: { code: "unavailable", message: error instanceof Error ? error.message : String(error) },
            });
          },
        )
        .finally(() => {
          inFlight = Math.max(0, inFlight - 1);
        });
    };
    p1.start?.();
  }

  function handleWindowMessage(event: { readonly source: unknown; readonly data: unknown }): boolean {
    if (destroyed || bound) return false;
    // CRITICAL: Validate exact contentWindow reference — opaque "null" origin never authenticates sender!
    if (event.source !== options.expectedWindow) return false;
    const data = event.data as { type?: unknown; v?: unknown; nonce?: unknown } | null;
    if (
      data === null ||
      typeof data !== "object" ||
      data.type !== "niwa:app-init" ||
      data.v !== APP_PORT_PROTOCOL_VERSION ||
      typeof data.nonce !== "string" ||
      data.nonce !== options.expectedNonce
    ) {
      return false;
    }

    bound = true;
    const channel = new MessageChannel();
    attachPort(channel.port1 as unknown as MessagePortLike);
    options.expectedWindow.postMessage(
      { type: "niwa:port", v: APP_PORT_PROTOCOL_VERSION, nonce: options.expectedNonce },
      "*",
      [channel.port2],
    );
    options.onBound?.();
    return true;
  }

  function destroy(reason = "channel destroyed"): void {
    if (destroyed) return;
    destroyed = true;
    for (const resolve of draftResolvers.values()) resolve(undefined);
    draftResolvers.clear();
    if (port1 !== null) {
      try {
        port1.postMessage({ v: APP_PORT_PROTOCOL_VERSION, kind: "revoked", reason } satisfies ParentToSandboxFrame);
      } catch {
        // Ignore send errors during teardown.
      }
      try {
        port1.onmessage = null;
        port1.close();
      } catch {
        // Ignore close errors.
      }
      port1 = null;
    }
  }

  return {
    handleWindowMessage,
    sendEvent(subId: string, event: unknown): void {
      post({ v: APP_PORT_PROTOCOL_VERSION, kind: "event", subId, event });
    },
    sendTheme(theme: ThemeInfo): void {
      post({ v: APP_PORT_PROTOCOL_VERSION, kind: "theme", theme });
    },
    requestDraftSave(timeoutMs = 1_500): Promise<string | undefined> {
      if (destroyed || port1 === null) return Promise.resolve(undefined);
      const id = `draft_${randomBytes(6).toString("hex")}`;
      return new Promise<string | undefined>((resolve) => {
        const timer = setTimeout(() => {
          draftResolvers.delete(id);
          resolve(undefined);
        }, timeoutMs);
        draftResolvers.set(id, (draft) => {
          clearTimeout(timer);
          resolve(draft);
        });
        post({ v: APP_PORT_PROTOCOL_VERSION, kind: "save-draft", id });
      });
    },
    destroy,
    get bound(): boolean {
      return bound;
    },
    get destroyed(): boolean {
      return destroyed;
    },
  };
}

/**
 * Crash-loop detector (Astra §2.7 item 6): stops auto-reload after repeated rapid startup crashes
 * and exposes a safe rollback prompt to the last healthy digest.
 */
export interface CrashLoopOptions {
  readonly maxCrashes?: number;
  readonly windowMs?: number;
  readonly startupThresholdMs?: number;
  readonly now?: () => number;
}

export class CrashLoopGuard {
  readonly #maxCrashes: number;
  readonly #windowMs: number;
  readonly #startupThresholdMs: number;
  readonly #now: () => number;
  #mountedAt: number;
  #crashes: number[] = [];
  #tripped = false;

  constructor(options: CrashLoopOptions = {}) {
    this.#maxCrashes = options.maxCrashes ?? 3;
    this.#windowMs = options.windowMs ?? 30_000;
    this.#startupThresholdMs = options.startupThresholdMs ?? 5_000;
    this.#now = options.now ?? (() => Date.now());
    this.#mountedAt = this.#now();
  }

  markMounted(): void {
    this.#mountedAt = this.#now();
  }

  /** Record a runtime/load failure; returns `true` when the crash-loop circuit breaker trips. */
  recordFailure(isStartup?: boolean): boolean {
    const ts = this.#now();
    const withinStartup = isStartup ?? ts - this.#mountedAt <= this.#startupThresholdMs;
    if (!withinStartup) return this.#tripped;
    this.#crashes = this.#crashes.filter((at) => ts - at <= this.#windowMs);
    this.#crashes.push(ts);
    if (this.#crashes.length >= this.#maxCrashes) {
      this.#tripped = true;
    }
    return this.#tripped;
  }

  reset(): void {
    this.#crashes = [];
    this.#tripped = false;
    this.#mountedAt = this.#now();
  }

  get tripped(): boolean {
    return this.#tripped;
  }

  get crashCount(): number {
    return this.#crashes.length;
  }
}
