/**
 * Canonical surface contracts: types, Zod validators, `niwa://` target codec,
 * offer keys (`SURFACE_SOURCE`, `GLANCE_SLICE`, `UI_MODULE`), wire action refs,
 * `NiwaClient` unified client contract, and definition helpers.
 *
 * Pure TypeScript + Zod + `@niwa-labs/core` + `@niwa-labs/plugin` (zero React,
 * zero host runtime). Safe for domain plugins, UI libraries, CLI, MCP, TUI, and
 * web shells to import via `@niwa-labs/surface/contract`.
 */

import { z } from "zod";

import {
  actionRef,
  type ActionRef,
  type Caller,
  type Grant,
  type JournalReader,
  type JsonSchema,
  type Principal,
  type StoredRecord,
} from "@niwa-labs/core";
import { offerKey, type OfferKey } from "@niwa-labs/plugin";

import {
  ESTIMATE_SOURCES,
  KIMI_COVERAGE_MODES,
  MAX_PROGRESS_DEPTH,
  MAX_PROGRESS_NODES_MODEL,
  MAX_PROGRESS_NODES_OWNER,
  PROGRESS_NODE_STATES,
  PROGRESS_UNITS,
  boundProgressTree,
  computeForecastPrefill,
  computeKimiCpm,
  medianPositiveInt,
  redactProgressForAudience,
  sanitizeToolLabelForModel,
  type EstimateSource,
  type ForecastPrefill,
  type KimiCpmOptions,
  type KimiCpmResult,
  type KimiSegmentCoverage,
  type KimiSegmentInput,
  type ProgressBottleneck,
  type ProgressNode,
  type ProgressNodeState,
  type ProgressSummary,
  type ProgressUnit,
} from "./kimi-cpm.ts";

export {
  ESTIMATE_SOURCES,
  KIMI_COVERAGE_MODES,
  MAX_PROGRESS_DEPTH,
  MAX_PROGRESS_NODES_MODEL,
  MAX_PROGRESS_NODES_OWNER,
  PROGRESS_NODE_STATES,
  PROGRESS_UNITS,
  boundProgressTree,
  computeForecastPrefill,
  computeKimiCpm,
  medianPositiveInt,
  redactProgressForAudience,
  sanitizeToolLabelForModel,
  type EstimateSource,
  type ForecastPrefill,
  type KimiCpmOptions,
  type KimiCpmResult,
  type KimiSegmentCoverage,
  type KimiSegmentInput,
  type ProgressBottleneck,
  type ProgressNode,
  type ProgressNodeState,
  type ProgressSummary,
  type ProgressUnit,
};

// ---------------------------------------------------------------------------
// Primitive & identifier aliases
// ---------------------------------------------------------------------------

export type SourceId = string;
export type SliceId = string;
export type ViewId = string;
export type ModuleId = string;
export type ScreenId = string;
export type SectionId = string;
export type CommandId = string;
export type EntityKind = string;
export type RepoId = string;
export type AppId = string;
export type RootId = string;
export type SessionId = string;
export type RunId = string;
export type Digest = string;
export type AssetDigest = string;
export type Partition = string;
export type Dispose = () => void;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };

// ---------------------------------------------------------------------------
// Safe validation patterns & limits
// ---------------------------------------------------------------------------

/** Safe identifier for kinds, screens, views, modules, sections, and slices. */
export const SAFE_ID_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;
/** Safe digest pattern for pinned app releases and UI assets. */
export const DIGEST_PATTERN = /^(?:sha256:)?[a-fA-F0-9]{8,128}$/;
/** Maximum byte length of a canonical `niwa://` target URI. */
export const MAX_TARGET_URI_BYTES = 2048;
/** Maximum query parameters allowed on a `niwa://` target URI. */
export const MAX_TARGET_PARAMS = 16;
/** Maximum decoded length of a single URI segment or query value. */
export const MAX_SEGMENT_LENGTH = 256;

/** Disallowed control characters (C0, DEL, C1) and Unicode bidi overrides/isolates. */
// eslint-disable-next-line no-control-regex
const UNSAFE_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
/** Forbidden URI schemes or URL prefixes inside target segments/values. */
const FORBIDDEN_SCHEME_RE = /^(?:javascript|data|vbscript|file|http|https|blob|about):/i;
/** Forbidden secret/credential query parameter names. */
const FORBIDDEN_PARAM_KEY_RE =
  /^(?:token|access_token|auth|authorization|bearer|cookie|secret|password|passwd|apikey|api_key|niwa_token|session_token|jwt)$/i;
/** Forbidden secret-like value patterns. */
const FORBIDDEN_SECRET_VALUE_RE = /^(?:Bearer\s+|Basic\s+|niwa_tok_|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/i;

export class TargetError extends Error {
  readonly code = "INVALID_TARGET" as const;
  constructor(message: string) {
    super(message);
    this.name = "TargetError";
  }
}

// ---------------------------------------------------------------------------
// Refs & Targets (§2.2)
// ---------------------------------------------------------------------------

export const CORE_ENTITY_KINDS = [
  "session",
  "request",
  "run",
  "mission",
  "operation",
] as const;

export type CoreSingleIdKind = (typeof CORE_ENTITY_KINDS)[number];

export type PrRef = { readonly kind: "pr"; readonly repo: RepoId; readonly number: number };
export type AppRef = { readonly kind: "app"; readonly id: AppId; readonly digest?: Digest };
export type CoreSingleIdRef = { readonly kind: CoreSingleIdKind; readonly id: string };

export type CoreRef = CoreSingleIdRef | PrRef | AppRef;

/** Extensible domain entity reference registered with a custom kind. */
export type DomainRef = {
  readonly kind: string;
  readonly id: string;
  readonly parts?: Readonly<Record<string, string | number>>;
};

export type Ref = CoreRef | DomainRef;

export function isPrRef(ref: Ref): ref is PrRef {
  return ref.kind === "pr" && "repo" in ref && "number" in ref;
}

export function isAppRef(ref: Ref): ref is AppRef {
  return ref.kind === "app" && "id" in ref;
}

export type Audience = "owner" | "delegate" | "model" | "publicLine";
export const AUDIENCES: readonly Audience[] = ["owner", "delegate", "model", "publicLine"] as const;

export interface ScopeHint {
  readonly root?: RootId;
  readonly cwd?: string;
  readonly session?: SessionId;
  readonly run?: RunId;
  readonly global?: boolean;
}

export interface ResolvedScope {
  readonly kind: "global" | "project" | "session" | "run" | "empty";
  readonly root?: RootId;
  readonly rootPath?: string;
  readonly rootName?: string;
  readonly branch?: string;
  readonly worktree?: string;
  readonly cwd?: string;
  readonly session?: SessionId;
  readonly run?: RunId;
  /** Safe reason when an explicitly requested scope resolved to empty (never leaks unauthorized names). */
  readonly reason?: string;
}

export type EntityTarget = {
  readonly type: "entity";
  readonly ref: Ref;
  readonly section?: SectionId;
  readonly anchor?: string;
};

export type ScreenTarget = {
  readonly type: "screen";
  readonly id: ScreenId;
  readonly params: JsonObject;
};

export type ViewTarget = {
  readonly type: "view";
  readonly id: ViewId;
  readonly scope?: ScopeHint;
};

export type Target = EntityTarget | ScreenTarget | ViewTarget;

// ---------------------------------------------------------------------------
// Canonical `niwa://` target validation, formatting & parsing (§2.2)
// ---------------------------------------------------------------------------

function assertSafeIdentifier(value: string, label: string): string {
  if (typeof value !== "string" || !SAFE_ID_PATTERN.test(value)) {
    throw new TargetError(`invalid ${label}: ${JSON.stringify(value)}`);
  }
  return value;
}

function assertSafeSegment(value: string, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TargetError(`${label} must be a non-empty string`);
  }
  if (value.length > MAX_SEGMENT_LENGTH) {
    throw new TargetError(`${label} exceeds ${String(MAX_SEGMENT_LENGTH)} chars`);
  }
  if (value === "." || value === "..") {
    throw new TargetError(`${label} must not be a path traversal segment`);
  }
  if (value.includes("\\") || UNSAFE_CHAR_RE.test(value)) {
    throw new TargetError(`${label} contains disallowed control or path characters`);
  }
  if (FORBIDDEN_SCHEME_RE.test(value.trim())) {
    throw new TargetError(`${label} must not contain a URL or script scheme`);
  }
  if (FORBIDDEN_SECRET_VALUE_RE.test(value.trim())) {
    throw new TargetError(`${label} must not contain credentials or tokens`);
  }
  return value;
}

function assertSafeParamKey(key: string): string {
  if (!SAFE_ID_PATTERN.test(key)) {
    throw new TargetError(`invalid query parameter name: ${JSON.stringify(key)}`);
  }
  if (FORBIDDEN_PARAM_KEY_RE.test(key)) {
    throw new TargetError(`disallowed sensitive query parameter: ${JSON.stringify(key)}`);
  }
  return key;
}

function assertSafeParamValue(value: string, key: string): string {
  if (value.length > MAX_SEGMENT_LENGTH) {
    throw new TargetError(`query parameter "${key}" exceeds ${String(MAX_SEGMENT_LENGTH)} chars`);
  }
  if (UNSAFE_CHAR_RE.test(value)) {
    throw new TargetError(`query parameter "${key}" contains disallowed control characters`);
  }
  if (FORBIDDEN_SCHEME_RE.test(value.trim())) {
    throw new TargetError(`query parameter "${key}" must not contain a URL or script scheme`);
  }
  if (FORBIDDEN_SECRET_VALUE_RE.test(value.trim())) {
    throw new TargetError(`query parameter "${key}" must not contain credentials or tokens`);
  }
  return value;
}

function encodeSegment(value: string): string {
  // RFC 3986 unreserved + strict encoding of sub-delims / slashes / reserved chars.
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function decodeSegment(raw: string, label: string): string {
  if (raw.length === 0) {
    throw new TargetError(`empty ${label} segment`);
  }
  if (raw === "." || raw === "..") {
    throw new TargetError(`disallowed traversal segment in ${label}`);
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new TargetError(`malformed percent-encoding in ${label}`);
  }
  return assertSafeSegment(decoded, label);
}

function formatQuery(entries: ReadonlyArray<readonly [string, string]>): string {
  if (entries.length === 0) return "";
  if (entries.length > MAX_TARGET_PARAMS) {
    throw new TargetError(`too many query parameters (max ${String(MAX_TARGET_PARAMS)})`);
  }
  const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `?${sorted.map(([k, v]) => `${encodeSegment(k)}=${encodeSegment(v)}`).join("&")}`;
}

function validateRef(ref: Ref): void {
  assertSafeIdentifier(ref.kind, "entity kind");
  if (ref.kind === "pr") {
    if (!isPrRef(ref)) {
      throw new TargetError("pr ref requires repo and number");
    }
    assertSafeSegment(ref.repo, "pr repo");
    if (!Number.isSafeInteger(ref.number) || ref.number < 1) {
      throw new TargetError(`invalid pr number: ${String(ref.number)}`);
    }
    return;
  }
  if (ref.kind === "app") {
    if (!isAppRef(ref)) {
      throw new TargetError("app ref requires id");
    }
    assertSafeSegment(ref.id, "app id");
    if (ref.digest !== undefined && !DIGEST_PATTERN.test(ref.digest)) {
      throw new TargetError(`invalid app digest: ${JSON.stringify(ref.digest)}`);
    }
    return;
  }
  const singleRef = ref as CoreSingleIdRef | DomainRef;
  assertSafeSegment(singleRef.id, `${ref.kind} id`);
  if ("parts" in singleRef && singleRef.parts !== undefined) {
    for (const [k, v] of Object.entries(singleRef.parts)) {
      assertSafeParamKey(k);
      assertSafeParamValue(String(v), k);
    }
  }
}

/** Serialize a validated Target into its canonical `niwa://...` URI. */
export function formatTarget(t: Target): string {
  let uri: string;
  if (t.type === "entity") {
    validateRef(t.ref);
    const queryEntries: Array<[string, string]> = [];
    if (t.section !== undefined) {
      assertSafeIdentifier(t.section, "section");
      queryEntries.push(["section", t.section]);
    }
    if (isPrRef(t.ref)) {
      uri = `niwa://entity/pr/${encodeSegment(t.ref.repo)}/${String(t.ref.number)}`;
    } else if (isAppRef(t.ref)) {
      uri =
        t.ref.digest !== undefined
          ? `niwa://entity/app/${encodeSegment(t.ref.id)}/${encodeSegment(t.ref.digest)}`
          : `niwa://entity/app/${encodeSegment(t.ref.id)}`;
    } else {
      const singleRef = t.ref as CoreSingleIdRef | DomainRef;
      uri = `niwa://entity/${encodeSegment(singleRef.kind)}/${encodeSegment(singleRef.id)}`;
      if ("parts" in singleRef && singleRef.parts !== undefined) {
        for (const [k, v] of Object.entries(singleRef.parts)) {
          queryEntries.push([`p.${k}`, String(v)]);
        }
      }
    }
    uri += formatQuery(queryEntries);
    if (t.anchor !== undefined) {
      assertSafeSegment(t.anchor, "anchor");
      uri += `#${encodeSegment(t.anchor)}`;
    }
  } else if (t.type === "screen") {
    assertSafeIdentifier(t.id, "screen id");
    const queryEntries: Array<[string, string]> = [];
    for (const [k, v] of Object.entries(t.params ?? {})) {
      assertSafeParamKey(k);
      if (v === undefined) continue;
      if (typeof v === "string") {
        assertSafeParamValue(v, k);
        queryEntries.push([k, v]);
      } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
        queryEntries.push([k, JSON.stringify(v)]);
      } else {
        const serialized = JSON.stringify(v);
        assertSafeParamValue(serialized, k);
        queryEntries.push([k, serialized]);
      }
    }
    uri = `niwa://screen/${encodeSegment(t.id)}${formatQuery(queryEntries)}`;
  } else if (t.type === "view") {
    assertSafeIdentifier(t.id, "view id");
    const queryEntries: Array<[string, string]> = [];
    if (t.scope !== undefined) {
      if (t.scope.root !== undefined) {
        assertSafeParamValue(t.scope.root, "root");
        queryEntries.push(["root", t.scope.root]);
      }
      if (t.scope.session !== undefined) {
        assertSafeParamValue(t.scope.session, "session");
        queryEntries.push(["session", t.scope.session]);
      }
      if (t.scope.run !== undefined) {
        assertSafeParamValue(t.scope.run, "run");
        queryEntries.push(["run", t.scope.run]);
      }
      if (t.scope.cwd !== undefined) {
        assertSafeParamValue(t.scope.cwd, "cwd");
        queryEntries.push(["cwd", t.scope.cwd]);
      }
      if (t.scope.global === true) {
        queryEntries.push(["global", "true"]);
      }
    }
    uri = `niwa://view/${encodeSegment(t.id)}${formatQuery(queryEntries)}`;
  } else {
    throw new TargetError("unknown target type");
  }

  if (new TextEncoder().encode(uri).byteLength > MAX_TARGET_URI_BYTES) {
    throw new TargetError(`target URI exceeds ${String(MAX_TARGET_URI_BYTES)} bytes`);
  }
  return uri;
}

function parseQueryString(rawQuery: string): Map<string, string> {
  const out = new Map<string, string>();
  if (rawQuery.length === 0) return out;
  const pairs = rawQuery.split("&");
  if (pairs.length > MAX_TARGET_PARAMS) {
    throw new TargetError(`too many query parameters (max ${String(MAX_TARGET_PARAMS)})`);
  }
  for (const pair of pairs) {
    if (pair.length === 0) throw new TargetError("empty query parameter");
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new TargetError(`malformed query parameter: ${JSON.stringify(pair)}`);
    const rawKey = pair.slice(0, eq);
    const rawVal = pair.slice(eq + 1);
    let key: string;
    let val: string;
    try {
      key = decodeURIComponent(rawKey);
      val = decodeURIComponent(rawVal);
    } catch {
      throw new TargetError("malformed percent-encoding in query string");
    }
    assertSafeParamKey(key);
    assertSafeParamValue(val, key);
    if (out.has(key)) throw new TargetError(`duplicate query parameter: ${JSON.stringify(key)}`);
    out.set(key, val);
  }
  return out;
}

/** Parse and validate a canonical `niwa://...` target URI. Throws `TargetError` on any violation. */
export function parseTarget(uri: string): Target {
  if (typeof uri !== "string") {
    throw new TargetError("target URI must be a string");
  }
  if (uri !== uri.trim() || uri.length === 0) {
    throw new TargetError("target URI must not be empty or have surrounding whitespace");
  }
  if (new TextEncoder().encode(uri).byteLength > MAX_TARGET_URI_BYTES) {
    throw new TargetError(`target URI exceeds ${String(MAX_TARGET_URI_BYTES)} bytes`);
  }
  if (UNSAFE_CHAR_RE.test(uri) || uri.includes("\\")) {
    throw new TargetError("target URI contains disallowed characters");
  }
  if (!uri.startsWith("niwa://")) {
    throw new TargetError("target URI must use the niwa:// scheme");
  }

  const afterScheme = uri.slice("niwa://".length);
  if (afterScheme.length === 0) {
    throw new TargetError("target URI is missing a route");
  }

  // Extract optional fragment (#anchor)
  let withoutHash = afterScheme;
  let anchor: string | undefined;
  const hashIdx = afterScheme.indexOf("#");
  if (hashIdx !== -1) {
    withoutHash = afterScheme.slice(0, hashIdx);
    const rawAnchor = afterScheme.slice(hashIdx + 1);
    anchor = decodeSegment(rawAnchor, "anchor");
  }

  // Extract optional query string
  let pathPart = withoutHash;
  let rawQuery = "";
  const queryIdx = withoutHash.indexOf("?");
  if (queryIdx !== -1) {
    pathPart = withoutHash.slice(0, queryIdx);
    rawQuery = withoutHash.slice(queryIdx + 1);
  }

  if (pathPart.includes("@")) {
    throw new TargetError("target URI must not contain credentials or userinfo");
  }
  if (pathPart.endsWith("/") || pathPart.includes("//")) {
    throw new TargetError("target URI must not contain empty path segments");
  }

  const segments = pathPart.split("/");
  const rootType = segments[0];

  if (rootType === "entity") {
    if (segments.length < 3) {
      throw new TargetError("entity target requires kind and id segments");
    }
    const kind = assertSafeIdentifier(decodeSegment(segments[1]!, "entity kind"), "entity kind");
    const query = parseQueryString(rawQuery);
    const sectionRaw = query.get("section");
    const section = sectionRaw === undefined ? undefined : assertSafeIdentifier(sectionRaw, "section");
    const queryAnchor = query.get("anchor");
    if (queryAnchor !== undefined) {
      if (anchor !== undefined) throw new TargetError("duplicate anchor in query and fragment");
      anchor = assertSafeSegment(queryAnchor, "anchor");
    }

    let ref: Ref;
    if (kind === "pr") {
      if (segments.length !== 4) {
        throw new TargetError("pr target requires niwa://entity/pr/<repo>/<number>");
      }
      const repo = decodeSegment(segments[2]!, "pr repo");
      const rawNum = decodeSegment(segments[3]!, "pr number");
      if (!/^[1-9][0-9]*$/.test(rawNum)) {
        throw new TargetError(`invalid pr number: ${JSON.stringify(rawNum)}`);
      }
      const num = Number(rawNum);
      if (!Number.isSafeInteger(num)) {
        throw new TargetError(`pr number out of safe integer range: ${rawNum}`);
      }
      ref = { kind: "pr", repo, number: num };
    } else if (kind === "app") {
      if (segments.length !== 3 && segments.length !== 4) {
        throw new TargetError("app target requires niwa://entity/app/<id>[/<digest>]");
      }
      const id = decodeSegment(segments[2]!, "app id");
      const digest = segments.length === 4 ? decodeSegment(segments[3]!, "app digest") : undefined;
      if (digest !== undefined && !DIGEST_PATTERN.test(digest)) {
        throw new TargetError(`invalid app digest: ${JSON.stringify(digest)}`);
      }
      ref = digest === undefined ? { kind: "app", id } : { kind: "app", id, digest };
    } else {
      if (segments.length !== 3) {
        throw new TargetError(`entity target "${kind}" requires exactly one id segment`);
      }
      const id = decodeSegment(segments[2]!, `${kind} id`);
      const parts: Record<string, string> = {};
      let hasParts = false;
      for (const [k, v] of query) {
        if (k === "section" || k === "anchor") continue;
        if (k.startsWith("p.") && k.length > 2) {
          parts[k.slice(2)] = v;
          hasParts = true;
        } else {
          throw new TargetError(`unexpected query parameter on entity target: ${JSON.stringify(k)}`);
        }
      }
      if ((CORE_ENTITY_KINDS as readonly string[]).includes(kind)) {
        if (hasParts) throw new TargetError(`core entity "${kind}" does not accept extra parts`);
        ref = { kind: kind as CoreSingleIdKind, id };
      } else {
        ref = hasParts
          ? { kind: kind as DomainRef["kind"], id, parts }
          : { kind: kind as DomainRef["kind"], id };
      }
    }

    if (kind === "pr" || kind === "app") {
      for (const k of query.keys()) {
        if (k !== "section" && k !== "anchor") {
          throw new TargetError(`unexpected query parameter on ${kind} target: ${JSON.stringify(k)}`);
        }
      }
    }

    return {
      type: "entity",
      ref,
      ...(section === undefined ? {} : { section }),
      ...(anchor === undefined ? {} : { anchor }),
    };
  }

  if (rootType === "screen") {
    if (segments.length !== 2) {
      throw new TargetError("screen target requires niwa://screen/<id>");
    }
    if (anchor !== undefined) {
      throw new TargetError("screen target does not accept a fragment");
    }
    const id = assertSafeIdentifier(decodeSegment(segments[1]!, "screen id"), "screen id");
    const query = parseQueryString(rawQuery);
    const params: Record<string, JsonValue> = {};
    for (const [k, v] of query) {
      params[k] = v;
    }
    return { type: "screen", id, params };
  }

  if (rootType === "view") {
    if (segments.length !== 2) {
      throw new TargetError("view target requires niwa://view/<id>");
    }
    if (anchor !== undefined) {
      throw new TargetError("view target does not accept a fragment");
    }
    const id = assertSafeIdentifier(decodeSegment(segments[1]!, "view id"), "view id");
    const query = parseQueryString(rawQuery);
    const scope: Record<string, unknown> = {};
    let hasScope = false;
    for (const [k, v] of query) {
      if (k === "root" || k === "session" || k === "run" || k === "cwd") {
        scope[k] = v;
        hasScope = true;
      } else if (k === "global") {
        if (v !== "true" && v !== "false") {
          throw new TargetError(`invalid global flag in view scope: ${JSON.stringify(v)}`);
        }
        if (v === "true") {
          scope["global"] = true;
          hasScope = true;
        }
      } else {
        throw new TargetError(`unexpected query parameter on view target: ${JSON.stringify(k)}`);
      }
    }
    return hasScope ? { type: "view", id, scope: scope as ScopeHint } : { type: "view", id };
  }

  throw new TargetError(`unsupported target route: ${JSON.stringify(rootType)}`);
}

/** Non-throwing variant of `parseTarget`. */
export function safeParseTarget(
  uri: string,
): { readonly ok: true; readonly value: Target } | { readonly ok: false; readonly error: string } {
  try {
    return { ok: true, value: parseTarget(uri) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

interface EntityTargetOpts {
  readonly section?: SectionId;
  readonly anchor?: string;
}

interface AppEntityTargetOpts extends EntityTargetOpts {
  readonly digest?: Digest;
}

function buildEntityTarget(ref: Ref, opts?: EntityTargetOpts): EntityTarget;
function buildEntityTarget(kind: "pr", repo: RepoId, number: number, opts?: EntityTargetOpts): EntityTarget;
function buildEntityTarget(kind: "app", id: AppId, opts?: AppEntityTargetOpts): EntityTarget;
function buildEntityTarget(
  kind: Exclude<string, "pr" | "app">,
  id: string,
  opts?: EntityTargetOpts,
): EntityTarget;
function buildEntityTarget(
  kindOrRef: Ref | string,
  idOrRepoOrOpts?: string | EntityTargetOpts,
  numberOrOpts?: number | AppEntityTargetOpts,
  maybeOpts?: EntityTargetOpts,
): EntityTarget {
  let ref: Ref;
  let opts: EntityTargetOpts | undefined;

  if (typeof kindOrRef === "object" && kindOrRef !== null) {
    ref = kindOrRef;
    opts = idOrRepoOrOpts as EntityTargetOpts | undefined;
  } else if (kindOrRef === "pr") {
    ref = { kind: "pr", repo: idOrRepoOrOpts as RepoId, number: numberOrOpts as number };
    opts = maybeOpts;
  } else if (kindOrRef === "app") {
    const appOpts = numberOrOpts as AppEntityTargetOpts | undefined;
    ref =
      appOpts?.digest === undefined
        ? { kind: "app", id: idOrRepoOrOpts as AppId }
        : { kind: "app", id: idOrRepoOrOpts as AppId, digest: appOpts.digest };
    opts = appOpts;
  } else {
    ref = { kind: kindOrRef as DomainRef["kind"], id: idOrRepoOrOpts as string };
    opts = numberOrOpts as EntityTargetOpts | undefined;
  }

  validateRef(ref);
  if (opts?.section !== undefined) assertSafeIdentifier(opts.section, "section");
  if (opts?.anchor !== undefined) assertSafeSegment(opts.anchor, "anchor");
  return {
    type: "entity",
    ref,
    ...(opts?.section === undefined ? {} : { section: opts.section }),
    ...(opts?.anchor === undefined ? {} : { anchor: opts.anchor }),
  };
}

/** Ergonomic builder and codec for canonical `Target` values. */
export const target = {
  entity: buildEntityTarget,
  pr(repo: RepoId, number: number, opts?: EntityTargetOpts): EntityTarget {
    return buildEntityTarget("pr", repo, number, opts);
  },
  app(id: AppId, opts?: AppEntityTargetOpts): EntityTarget {
    return buildEntityTarget("app", id, opts);
  },
  screen(id: ScreenId, params: JsonObject = {}): ScreenTarget {
    assertSafeIdentifier(id, "screen id");
    return { type: "screen", id, params };
  },
  view(id: ViewId, scope?: ScopeHint): ViewTarget {
    assertSafeIdentifier(id, "view id");
    return scope === undefined ? { type: "view", id } : { type: "view", id, scope };
  },
  parse: parseTarget,
  safeParse: safeParseTarget,
  format: formatTarget,
} as const;

// ---------------------------------------------------------------------------
// Zod schemas for Refs, Targets, Scopes, Measures, Items, GlanceDoc, Stamp
// ---------------------------------------------------------------------------

const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);

export const JsonObjectSchema: z.ZodType<JsonObject> = z.record(z.string(), JsonValueSchema);

export const RefSchema: z.ZodType<Ref> = z.union([
  z.object({
    kind: z.enum(CORE_ENTITY_KINDS),
    id: z.string().min(1).max(MAX_SEGMENT_LENGTH),
  }),
  z.object({
    kind: z.literal("pr"),
    repo: z.string().min(1).max(MAX_SEGMENT_LENGTH),
    number: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal("app"),
    id: z.string().min(1).max(MAX_SEGMENT_LENGTH),
    digest: z.string().regex(DIGEST_PATTERN).optional(),
  }),
  z.object({
    kind: z
      .string()
      .regex(SAFE_ID_PATTERN)
      .refine((k) => !(CORE_ENTITY_KINDS as readonly string[]).includes(k) && k !== "pr" && k !== "app"),
    id: z.string().min(1).max(MAX_SEGMENT_LENGTH),
    parts: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  }) as unknown as z.ZodType<DomainRef>,
]);

export const AudienceSchema = z.enum(["owner", "delegate", "model", "publicLine"]);

export const ScopeHintSchema: z.ZodType<ScopeHint> = z.object({
  root: z.string().min(1).max(MAX_SEGMENT_LENGTH).optional(),
  cwd: z.string().min(1).max(1024).optional(),
  session: z.string().min(1).max(MAX_SEGMENT_LENGTH).optional(),
  run: z.string().min(1).max(MAX_SEGMENT_LENGTH).optional(),
  global: z.boolean().optional(),
});

export const ResolvedScopeSchema: z.ZodType<ResolvedScope> = z.object({
  kind: z.enum(["global", "project", "session", "run", "empty"]),
  root: z.string().optional(),
  rootPath: z.string().optional(),
  rootName: z.string().optional(),
  branch: z.string().optional(),
  worktree: z.string().optional(),
  cwd: z.string().optional(),
  session: z.string().optional(),
  run: z.string().optional(),
  reason: z.string().optional(),
});

export const TargetSchema: z.ZodType<Target> = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("entity"),
    ref: RefSchema,
    section: z.string().regex(SAFE_ID_PATTERN).optional(),
    anchor: z.string().min(1).max(MAX_SEGMENT_LENGTH).optional(),
  }),
  z.object({
    type: z.literal("screen"),
    id: z.string().regex(SAFE_ID_PATTERN),
    params: JsonObjectSchema,
  }),
  z.object({
    type: z.literal("view"),
    id: z.string().regex(SAFE_ID_PATTERN),
    scope: ScopeHintSchema.optional(),
  }),
]);

export const TargetUriSchema = z.string().superRefine((val, ctx) => {
  const res = safeParseTarget(val);
  if (!res.ok) {
    ctx.addIssue({ code: "custom", message: res.error });
  }
});

// ---------------------------------------------------------------------------
// UI Module Manifests (§2.2)
// ---------------------------------------------------------------------------

export const SCREEN_LAYOUTS = ["full", "pane", "card"] as const;
export type ScreenLayout = (typeof SCREEN_LAYOUTS)[number];

export interface ScreenSpec {
  readonly id: ScreenId;
  readonly title: string;
  /** Zod schema or JSON Schema describing allowed screen params. */
  readonly params: z.ZodType<Record<string, unknown>> | JsonSchema;
  /** EntityKind owned by this screen as canonical primary screen (unique across plugins). */
  readonly owns?: EntityKind;
  readonly layouts: readonly ScreenLayout[];
  readonly commands: readonly CommandId[];
  readonly description?: string;
}

export interface RelatedSectionSpec {
  readonly kind: EntityKind;
  readonly section: SectionId;
  readonly title?: string;
  readonly screen: ScreenId;
}

export interface RecordRendererSpec {
  readonly recordType: string;
  readonly screen: ScreenId;
}

export interface UiModule {
  readonly id: ModuleId;
  /** Absolute path to the UI module source entry inside the plugin tree, or an AssetDigest. */
  readonly entry: string;
  /** Optional content-addressed digest of prebuilt module assets. */
  readonly digest?: AssetDigest;
  /** Optional stylesheet absolute paths inside the plugin tree. */
  readonly styles?: readonly string[];
  readonly screens: readonly ScreenSpec[];
  readonly related?: readonly RelatedSectionSpec[];
  readonly records?: readonly RecordRendererSpec[];
}

/** Wire-safe serialized screen specification (params normalized to JSON Schema). */
export interface CatalogScreenSpec {
  readonly id: ScreenId;
  readonly title: string;
  readonly params: JsonSchema;
  readonly owns?: EntityKind;
  readonly layouts: readonly ScreenLayout[];
  readonly commands: readonly CommandId[];
  readonly description?: string;
}

/** Wire-safe serialized UI module specification returned by `surface.catalog`. */
export interface CatalogUiModule {
  readonly id: ModuleId;
  readonly plugin: string;
  readonly entry: string;
  readonly digest: AssetDigest;
  readonly styles?: readonly string[];
  readonly screens: readonly CatalogScreenSpec[];
  readonly related?: readonly RelatedSectionSpec[];
  readonly records?: readonly RecordRendererSpec[];
}

// ---------------------------------------------------------------------------
// Domain Sources, Snapshots, Stamps & ReadResults (§2.3)
// ---------------------------------------------------------------------------

export type Change<K = string> =
  | { readonly kind: "keys"; readonly keys: readonly K[] }
  | { readonly kind: "reset"; readonly partition?: Partition };

export interface Commit {
  readonly records: readonly StoredRecord[];
  readonly seq: number;
}

export interface ReadSnapshot {
  /** Monotonic journal seq captured at snapshot boundary. */
  readonly seq: number;
  /** Host clock timestamp at snapshot boundary (epoch ms). */
  readonly at: number;
  /** Optional read-only journal handle for domains that read journal records. */
  readonly journal?: JournalReader;
}

export interface ReadContext {
  readonly caller: Caller;
  readonly principal: Principal;
  readonly grant: Grant | "unlimited";
  /** Monotonic policy generation for this principal/host; changes immediately on grant revocation. */
  readonly policy: string;
  /** Effective audience clamped by server. */
  readonly audience: Audience;
  /** Normalized scope for this read. */
  readonly scope: ResolvedScope;
  /** Whether the caller is the unlimited host owner. */
  readonly isOwner: boolean;
  /** Check whether the caller's grant allows calling `action` (without asking or auditing). */
  canCall(action: string, target?: string): boolean;
  /** Check whether the caller's grant allows emitting `type` (without asking or auditing). */
  canEmit(type: string): boolean;
}

export interface Batch<R> {
  readonly rows: readonly R[];
  readonly rev: string;
  readonly observedAt: number;
}

export interface Source<K = string, Row = unknown, SafeRow = Row> {
  readonly id: SourceId;
  /** Partition selector for a read scope (defaults to `"default"`). */
  partition?(scope: ResolvedScope): Partition;
  /** Optional cheap global partitions warmed on host startup. */
  readonly warmPartitions?: readonly Partition[];
  /** Deterministic key extractor for a row. */
  key(row: Row): K;
  /** Optional canonical stringifier for non-string keys. */
  keyId?(key: K): string;
  /** Map a journal commit batch to dirty keys or partition reset. */
  affected(commit: Commit): readonly Change<K>[];
  /** Read a full partition snapshot at a consistent ReadSnapshot boundary. */
  snapshot(partition: Partition, at: ReadSnapshot): Batch<Row> | Promise<Batch<Row>>;
  /** Lookup specific dirty keys at a consistent ReadSnapshot boundary; absent keys are removed. */
  lookup(keys: readonly K[], at: ReadSnapshot): Batch<Row> | Promise<Batch<Row>>;
  /** Optional listener for in-memory domain changes (e.g. pool cooldowns). Returns Dispose. */
  listen?(emit: (event: Change<K>, generation: number) => void): Dispose;
  /** Optional current in-memory generation paired with `listen`. */
  generation?(): number;
  /**
   * Domain authorization & redaction predicate.
   * Evaluated BEFORE counting, deduplicating, ranking, or limiting.
   * Return null if unauthorized or not provably safe for `auth.audience`.
   */
  visible(auth: ReadContext, row: Row): SafeRow | null;
  /** Optional domain-level scope predicate applied after `visible` and before counting. */
  inScope?(scope: ResolvedScope, row: SafeRow): boolean;
  /** Optional epoch ms when this row semantically changes without a commit (deadline/cooldown). */
  nextChangeAt?(row: SafeRow, now: number): number | undefined;
}

export interface Stamp {
  readonly epoch: string;
  readonly policy: string;
  readonly rev: string;
  readonly validUntil?: number;
}

export const StampSchema: z.ZodType<Stamp> = z.object({
  epoch: z.string().min(1),
  policy: z.string().min(1),
  rev: z.string().min(1),
  validUntil: z.number().int().nonnegative().optional(),
});

export type ReadResult<T> =
  | { readonly state: "ok"; readonly value: T; readonly stamp: Stamp }
  | { readonly state: "unchanged"; readonly stamp: Stamp }
  | { readonly state: "unavailable"; readonly retryAfterMs?: number; readonly reason?: string };

export function ReadResultSchema<T extends z.ZodTypeAny>(valueSchema: T) {
  return z.discriminatedUnion("state", [
    z.object({ state: z.literal("ok"), value: valueSchema, stamp: StampSchema }),
    z.object({ state: z.literal("unchanged"), stamp: StampSchema }),
    z.object({
      state: z.literal("unavailable"),
      retryAfterMs: z.number().int().nonnegative().optional(),
      reason: z.string().optional(),
    }),
  ]);
}

// ---------------------------------------------------------------------------
// Glance Documents, Measures, Severity & Items (§2.4)
// ---------------------------------------------------------------------------

export const SEVERITIES = ["quiet", "info", "notice", "act", "urgent"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
  quiet: 0,
  info: 1,
  notice: 2,
  act: 3,
  urgent: 4,
};

export const SeveritySchema = z.enum(SEVERITIES);

export type Measure =
  | { readonly kind: "count"; readonly value: number; readonly total?: number; readonly label?: string }
  | {
      readonly kind: "capacity";
      readonly used: number;
      readonly limit: number | null;
      readonly unit: string;
      readonly label?: string;
    }
  | {
      readonly kind: "time";
      readonly at: number;
      readonly meaning: "due" | "cooldown" | "reset" | "fire" | "since";
      readonly label?: string;
    }
  | { readonly kind: "phase"; readonly name: string; readonly step?: number; readonly total?: number }
  | { readonly kind: "money"; readonly currency: "USD"; readonly amount: string; readonly label?: string };

export const MeasureSchema: z.ZodType<Measure> = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("count"),
    value: z.number(),
    total: z.number().optional(),
    label: z.string().optional(),
  }),
  z.object({
    kind: z.literal("capacity"),
    used: z.number(),
    limit: z.number().nullable(),
    unit: z.string(),
    label: z.string().optional(),
  }),
  z.object({
    kind: z.literal("time"),
    at: z.number(),
    meaning: z.enum(["due", "cooldown", "reset", "fire", "since"]),
    label: z.string().optional(),
  }),
  z.object({
    kind: z.literal("phase"),
    name: z.string(),
    step: z.number().int().nonnegative().optional(),
    total: z.number().int().positive().optional(),
  }),
  z.object({
    kind: z.literal("money"),
    currency: z.literal("USD"),
    amount: z.string(),
    label: z.string().optional(),
  }),
]);

export const ProgressNodeSchema: z.ZodType<ProgressNode> = z.lazy(() =>
  z.object({
    id: z.string().min(1),
    title: z.string(),
    badge: z.string().max(16).optional(),
    state: z.enum(PROGRESS_NODE_STATES),
    done: z.number().nonnegative().optional(),
    total: z.number().nonnegative().optional(),
    critical: z.boolean().optional(),
    rounds: z.number().nonnegative().optional(),
    toolCalls: z.number().int().nonnegative().optional(),
    estimatedCalls: z.number().int().positive().optional(),
    estimatedRounds: z.number().int().positive().optional(),
    estimateSource: z.enum(ESTIMATE_SOURCES).optional(),
    activeTool: z.string().optional(),
    owner: z.string().optional(),
    children: z.array(ProgressNodeSchema).optional(),
  }),
);

export const ProgressBottleneckSchema: z.ZodType<ProgressBottleneck> = z.object({
  id: z.string().min(1),
  title: z.string(),
  owner: z.string().optional(),
});

export const ProgressSummarySchema: z.ZodType<ProgressSummary> = z.object({
  unit: z.enum(PROGRESS_UNITS),
  criticalSteps: z.number().nonnegative(),
  totalWork: z.number().nonnegative(),
  parallelism: z.number().nonnegative().nullable(),
  toolCalls: z.number().int().nonnegative().optional(),
  estimatedCalls: z.number().int().positive().optional(),
  estimatedRounds: z.number().int().positive().optional(),
  estimateSource: z.enum(ESTIMATE_SOURCES).optional(),
  done: z.number().nonnegative().optional(),
  total: z.number().nonnegative().optional(),
  fraction: z.number().min(0).max(1).optional(),
  bottleneck: ProgressBottleneckSchema.optional(),
  tree: z.array(ProgressNodeSchema),
});

export type ItemOrigin = "system" | "external" | "agent";

export interface Item {
  readonly id: string;
  readonly subject: Ref;
  readonly decisionKey?: string;
  readonly severity: Severity;
  readonly short: string;
  readonly title: string;
  /** Optional ultra-short 1-2 word badge (<=24 chars) for compact status bars. */
  readonly badge?: string;
  readonly subtitle?: string;
  readonly origin: ItemOrigin;
  readonly measures: readonly Measure[];
  readonly open: Target;
  readonly commands: readonly CommandId[];
  /** Back-references aggregated when multiple slices share one `decisionKey`. */
  readonly related?: readonly Ref[];
  /** Optional Kimi Critical-Path progress summary + bounded progress tree. */
  readonly progress?: ProgressSummary;
  readonly nextChangeAt?: number;
  readonly slice?: SliceId;
  readonly root?: RootId;
  readonly session?: SessionId;
  readonly run?: RunId;
  readonly sortAt?: number;
}

export const ItemSchema: z.ZodType<Item> = z.object({
  id: z.string().min(1),
  subject: RefSchema,
  decisionKey: z.string().min(1).optional(),
  severity: SeveritySchema,
  short: z.string(),
  title: z.string(),
  badge: z.string().max(24).optional(),
  subtitle: z.string().optional(),
  origin: z.enum(["system", "external", "agent"]),
  measures: z.array(MeasureSchema),
  open: TargetSchema,
  commands: z.array(z.string()),
  related: z.array(RefSchema).optional(),
  progress: ProgressSummarySchema.optional(),
  nextChangeAt: z.number().optional(),
  slice: z.string().optional(),
  root: z.string().optional(),
  session: z.string().optional(),
  run: z.string().optional(),
  sortAt: z.number().optional(),
});

export type SectionStatus = "fresh" | "stale" | "unavailable";

export interface SectionDoc {
  readonly id: string;
  readonly title?: string;
  readonly status: SectionStatus;
  readonly observedAt?: number;
  readonly error?: string;
  readonly total: number | null;
  readonly items: readonly Item[];
  readonly more?: Target;
  readonly globalUrgent?: boolean;
}

export const SectionDocSchema: z.ZodType<SectionDoc> = z.object({
  id: z.string().min(1),
  title: z.string().optional(),
  status: z.enum(["fresh", "stale", "unavailable"]),
  observedAt: z.number().optional(),
  error: z.string().optional(),
  total: z.number().int().nonnegative().nullable(),
  items: z.array(ItemSchema),
  more: TargetSchema.optional(),
  globalUrgent: z.boolean().optional(),
});

export interface GlanceDoc {
  readonly view: ViewId;
  readonly audience: Audience;
  readonly scope: ResolvedScope;
  readonly asOf: number;
  readonly quiet?: boolean;
  readonly sections: readonly SectionDoc[];
}

export const GlanceDocSchema: z.ZodType<GlanceDoc> = z.object({
  view: z.string().min(1),
  audience: AudienceSchema,
  scope: ResolvedScopeSchema,
  asOf: z.number(),
  quiet: z.boolean().optional(),
  sections: z.array(SectionDocSchema),
});

// ---------------------------------------------------------------------------
// Slices, Views, Placements & SurfacesOptions (§2.4–§2.5)
// ---------------------------------------------------------------------------

export interface SliceContext {
  readonly auth: ReadContext;
  readonly scope: ResolvedScope;
  readonly audience: Audience;
  readonly now: number;
}

export interface SliceSpec<SafeRow = any> {
  readonly id: SliceId;
  /** Source instance or SourceId backing this slice. */
  readonly source: Source<any, any, SafeRow> | SourceId;
  readonly title?: string;
  readonly more?: Target;
  /** Pure synchronous filter over authorized SafeRow. */
  select?(row: SafeRow, ctx: SliceContext): boolean;
  /** Pure synchronous projection from SafeRow to Item (or null to omit). */
  project(row: SafeRow, ctx: SliceContext): Item | null;
  /** How this slice participates in project/session scope filtering. */
  readonly scopeMode?: "project" | "global" | "session" | "any";
  /** Whether urgent items from this slice may appear in the global urgent section. */
  readonly globalUrgent?: boolean;
}

export interface ViewConditionContext {
  readonly scope: ResolvedScope;
  readonly audience: Audience;
  readonly localHour: number;
  readonly now: number;
  readonly quiet: boolean;
}

export interface ViewSectionSpec {
  readonly id?: string;
  readonly title: string;
  readonly select: readonly SliceId[];
  readonly minSeverity?: Severity;
  readonly maxItems?: number;
  readonly more?: Target;
  readonly globalUrgent?: boolean;
  when?(ctx: ViewConditionContext): boolean;
}

export interface ViewSpec {
  readonly kind: "view";
  readonly sections: readonly ViewSectionSpec[];
  readonly minSeverity?: Severity;
  readonly maxItems?: number;
  readonly includeGlobalUrgent?: boolean;
}

export interface ExtendedViewSpec {
  readonly kind: "extend";
  readonly base: ViewId;
  readonly minSeverity?: Severity;
  readonly maxItems?: number;
  readonly includeGlobalUrgent?: boolean;
  readonly addSections?: readonly ViewSectionSpec[];
  readonly omitSections?: readonly string[];
  readonly includeSlices?: readonly SliceId[];
  readonly excludeSlices?: readonly SliceId[];
}

export type ViewDefinition = ViewSpec | ExtendedViewSpec;

export type PlacementId =
  | "cockpit.home"
  | "cockpit.footer"
  | "terminal.pane"
  | "claude.statusline"
  | "codex.statusline"
  | "opencode.sidebar"
  | "opencode.footer"
  | "hook.sessionStart"
  | "hook.promptSubmit"
  | (string & {});

export type PlacementValue =
  | ViewId
  | false
  | ((ctx: ViewConditionContext) => ViewId | false);

export type PlacementSpec = Readonly<Record<PlacementId, PlacementValue>>;

export type SliceTune =
  | false
  | {
      readonly enabled?: boolean;
      readonly minSeverity?: Severity;
      readonly maxItems?: number;
    };

export interface NotificationPolicy {
  readonly quiet?: boolean | ((ctx: { readonly localHour: number; readonly now: number }) => boolean);
  readonly except?: readonly Severity[];
}

export interface ScopeRootEntry {
  readonly id: RootId;
  readonly path: string;
  readonly name?: string;
  readonly branch?: string;
  readonly worktrees?: readonly {
    readonly path: string;
    readonly branch?: string;
    readonly id?: string;
  }[];
}

export const DEFAULT_NAV = ["home", "inbox", "work", "apps"] as const;

export interface SurfacesOptions {
  readonly nav?: readonly string[];
  readonly favorites?: readonly string[];
  readonly slices?: readonly SliceSpec<any>[];
  readonly views?: Readonly<Record<ViewId, ViewDefinition>>;
  readonly placements?: Partial<PlacementSpec>;
  readonly tune?: Readonly<Record<SliceId, SliceTune>>;
  readonly notifications?: NotificationPolicy;
  /** IANA timezone for `localHour` evaluation (defaults to host local time). */
  readonly timeZone?: string;
  readonly cache?: {
    readonly maxVariantsPerSubject?: number;
    readonly maxTotalBytes?: number;
    readonly idleTtlMs?: number;
    readonly maxValidUntilMs?: number;
  };
  /** Optional synchronous provider of registered git roots/worktrees for cwd scope resolution. */
  readonly roots?: () => readonly ScopeRootEntry[];
}

// ---------------------------------------------------------------------------
// Offer Keys (targeted at `"surface"`, optional so hosts without surface boot cleanly)
// ---------------------------------------------------------------------------

/** Offer a domain `Source<K, Row>` to the surface engine. */
export const SURFACE_SOURCE: OfferKey<Source<any, any, any>> = offerKey("surface.source", "surface", {
  optional: true,
});

/** Offer a domain `SliceSpec` to the surface engine. */
export const GLANCE_SLICE: OfferKey<SliceSpec<any>> = offerKey("surface.slice", "surface", {
  optional: true,
});

/** Offer a trusted `UiModule` manifest to the surface catalog. */
export const UI_MODULE: OfferKey<UiModule> = offerKey("surface.ui-module", "surface", {
  optional: true,
});

/** Optional offer allowing a git plugin to provide registered roots/worktrees for cwd scope resolution. */
export const SCOPE_ROOTS_PROVIDER: OfferKey<() => readonly ScopeRootEntry[]> = offerKey(
  "surface.scope-roots",
  "surface",
  { optional: true },
);

// ---------------------------------------------------------------------------
// Definition & Composition Helpers (§2.2–§2.5)
// ---------------------------------------------------------------------------

/** Define and validate a domain `Source`. */
export function defineSource<K, Row, SafeRow = Row>(
  source: Source<K, Row, SafeRow>,
): Source<K, Row, SafeRow> {
  if (!source || typeof source !== "object") {
    throw new TypeError("defineSource: source must be an object");
  }
  assertSafeIdentifier(source.id, "source id");
  if (typeof source.key !== "function") throw new TypeError(`source "${source.id}": key must be a function`);
  if (typeof source.affected !== "function") throw new TypeError(`source "${source.id}": affected must be a function`);
  if (typeof source.snapshot !== "function") throw new TypeError(`source "${source.id}": snapshot must be a function`);
  if (typeof source.lookup !== "function") throw new TypeError(`source "${source.id}": lookup must be a function`);
  if (typeof source.visible !== "function") throw new TypeError(`source "${source.id}": visible must be a function`);
  return source;
}

/** Define and validate a domain `SliceSpec`. */
export function defineSlice<SafeRow = any>(slice: SliceSpec<SafeRow>): SliceSpec<SafeRow> {
  if (!slice || typeof slice !== "object") {
    throw new TypeError("defineSlice: slice must be an object");
  }
  assertSafeIdentifier(slice.id, "slice id");
  if (typeof slice.source === "string") {
    assertSafeIdentifier(slice.source, "slice source id");
  } else if (!slice.source || typeof slice.source !== "object" || typeof slice.source.id !== "string") {
    throw new TypeError(`slice "${slice.id}": source must be a Source or SourceId`);
  }
  if (typeof slice.project !== "function") {
    throw new TypeError(`slice "${slice.id}": project must be a function`);
  }
  return slice;
}

/** Define and validate a trusted `UiModule` manifest. */
export function defineUiModule(mod: UiModule): UiModule {
  if (!mod || typeof mod !== "object") {
    throw new TypeError("defineUiModule: module must be an object");
  }
  assertSafeIdentifier(mod.id, "ui module id");
  if (typeof mod.entry !== "string" || mod.entry.trim().length === 0) {
    throw new TypeError(`ui module "${mod.id}": entry must be a non-empty string`);
  }
  if (!Array.isArray(mod.screens)) {
    throw new TypeError(`ui module "${mod.id}": screens must be an array`);
  }
  const seenScreens = new Set<string>();
  for (const screen of mod.screens) {
    assertSafeIdentifier(screen.id, "screen id");
    if (seenScreens.has(screen.id)) {
      throw new TypeError(`ui module "${mod.id}": duplicate screen id "${screen.id}"`);
    }
    seenScreens.add(screen.id);
    if (typeof screen.title !== "string" || screen.title.trim().length === 0) {
      throw new TypeError(`ui module "${mod.id}" screen "${screen.id}": title must be non-empty`);
    }
    if (screen.owns !== undefined) assertSafeIdentifier(screen.owns, "owned entity kind");
    if (!Array.isArray(screen.layouts) || screen.layouts.length === 0) {
      throw new TypeError(`ui module "${mod.id}" screen "${screen.id}": layouts must be non-empty`);
    }
    for (const layout of screen.layouts) {
      if (!(SCREEN_LAYOUTS as readonly string[]).includes(layout)) {
        throw new TypeError(`ui module "${mod.id}" screen "${screen.id}": invalid layout "${String(layout)}"`);
      }
    }
  }
  if (mod.related !== undefined) {
    for (const rel of mod.related) {
      assertSafeIdentifier(rel.kind, "related entity kind");
      assertSafeIdentifier(rel.section, "related section");
      assertSafeIdentifier(rel.screen, "related screen");
    }
  }
  if (mod.records !== undefined) {
    for (const rec of mod.records) {
      if (typeof rec.recordType !== "string" || rec.recordType.trim().length === 0) {
        throw new TypeError(`ui module "${mod.id}": record renderer requires recordType`);
      }
      assertSafeIdentifier(rec.screen, "record renderer screen");
    }
  }
  return mod;
}

/** Define a custom glance view. */
export function view(spec: Omit<ViewSpec, "kind">): ViewSpec {
  if (!spec || !Array.isArray(spec.sections)) {
    throw new TypeError("view: sections array is required");
  }
  return { kind: "view", ...spec };
}

/** Extend an existing built-in or user view without copying all sections. */
export function extend(base: ViewId, patch: Omit<ExtendedViewSpec, "kind" | "base">): ExtendedViewSpec {
  assertSafeIdentifier(base, "base view id");
  return { kind: "extend", base, ...patch };
}

// ---------------------------------------------------------------------------
// Unified Client Contract: `NiwaClient` (§2.7 — shared by Screens & Apps)
// ---------------------------------------------------------------------------

export type ClientErrorCode =
  | "denied"
  | "conflict"
  | "unavailable"
  | "unsupported"
  | "invalid"
  | "not_found";

export interface ClientErrorShape {
  readonly code: ClientErrorCode;
  readonly message: string;
  readonly details?: JsonObject;
}

export interface ViewerSummary {
  readonly principal: { readonly kind: string; readonly id: string };
  readonly audience: Audience;
  readonly isOwner: boolean;
  readonly capabilities: readonly string[];
  readonly allowedActions?: readonly string[];
  readonly app?: {
    readonly id: AppId;
    readonly digest: Digest;
    readonly generation?: number;
    readonly readOnly?: boolean;
  };
}

export interface PageOptions {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface PageResult<T = unknown> {
  readonly items: readonly T[];
  readonly nextCursor?: string;
  readonly hasMore?: boolean;
  readonly total?: number | null;
  readonly stamp?: Stamp;
}

export interface ChangeNotice {
  readonly topic: string;
  readonly rev?: string;
  readonly policy?: string;
  readonly epoch?: string;
  readonly at: number;
  readonly reset?: boolean;
  readonly revoked?: boolean;
  readonly keys?: readonly string[];
}

export interface StateEntry<T = unknown> {
  readonly key: string;
  readonly value: T;
  readonly version: string;
  readonly updatedAt?: number;
}

export interface StateSetOptions {
  /** Compare-and-swap expected version. Pass `null` to require key creation (must not exist). */
  readonly ifVersion?: string | null;
}

export interface StateSetResult {
  readonly key: string;
  readonly version: string;
}

export interface AppFileEntry {
  readonly name: string;
  readonly size: number;
  readonly contentType?: string;
  readonly digest?: string;
  readonly updatedAt?: number;
}

export interface SafeReport {
  readonly code: string;
  readonly message: string;
  readonly stack?: string;
  readonly source?: string;
  readonly line?: number;
  readonly column?: number;
}

export type ThemeMode = "light" | "dark" | "system";

export interface ThemeInfo {
  readonly mode: ThemeMode;
  readonly resolved: "light" | "dark";
  readonly tokens?: Readonly<Record<string, string>>;
}

export interface DiscussDraftInput {
  readonly target?: Target;
  readonly refs?: readonly Ref[];
  readonly text?: string;
  readonly recipient?: { readonly kind: "harness" | "session"; readonly id?: string };
}

export interface NiwaClientCallOptions {
  readonly operationId?: string;
  readonly reason?: string;
  readonly signal?: AbortSignal;
}

/**
 * Shared client API passed to trusted Screens (via React context) and injected
 * as `window.niwa` inside sandboxed Niwa Apps.
 */
export interface NiwaClient {
  viewer(): Promise<ViewerSummary>;
  call<O = unknown, I = Record<string, unknown>>(
    action: string,
    input?: I,
    opts?: NiwaClientCallOptions,
  ): Promise<O>;
  read<T = unknown>(key: string | Record<string, unknown>, options?: PageOptions): Promise<PageResult<T>>;
  on(topic: string, listener: (event: ChangeNotice) => void): Dispose;
  readonly state: {
    get<T = unknown>(key: string): Promise<StateEntry<T> | null>;
    set<T = unknown>(key: string, value: T, opts?: StateSetOptions): Promise<StateSetResult>;
    delete(key: string, opts?: StateSetOptions): Promise<{ readonly deleted: boolean }>;
    list(prefix?: string, opts?: PageOptions): Promise<PageResult<StateEntry>>;
    on(keyOrPrefix: string, listener: (event: ChangeNotice) => void): Dispose;
  };
  readonly files: {
    list(opts?: PageOptions): Promise<PageResult<AppFileEntry>>;
    upload(
      name: string,
      data: Uint8Array | ArrayBuffer | Blob | string,
      opts?: { readonly contentType?: string },
    ): Promise<AppFileEntry>;
    read(name: string): Promise<{ readonly data: Uint8Array; readonly contentType?: string; readonly size: number }>;
    delete(name: string): Promise<{ readonly deleted: boolean }>;
  };
  readonly workflows: {
    start(name: string, input?: Record<string, unknown>): Promise<{ readonly runId: RunId }>;
    inspect(runId: RunId): Promise<unknown>;
  };
  readonly sessions: {
    start(input: Record<string, unknown>): Promise<{ readonly sessionId: SessionId }>;
    send(sessionId: SessionId, message: string, opts?: Record<string, unknown>): Promise<unknown>;
    read(
      sessionId: SessionId,
      range?: { readonly from?: number; readonly limit?: number; readonly cursor?: string },
    ): Promise<PageResult>;
    stream(sessionId: SessionId, listener: (event: unknown) => void): Dispose;
  };
  readonly requests: {
    open(opts?: PageOptions): Promise<PageResult>;
    review(requestId: string): Promise<void>;
  };
  readonly ui: {
    theme(): ThemeInfo;
    onTheme(listener: (theme: ThemeInfo) => void): Dispose;
    navigate(to: Target | string): Promise<void> | void;
    discuss(draft: DiscussDraftInput): Promise<void> | void;
  };
  report(error: SafeReport): Promise<void>;
}

// ---------------------------------------------------------------------------
// Surface Wire Action Contracts (`surface.read`, `resolve`, `catalog`, `explain`)
// ---------------------------------------------------------------------------

/** Scoped live staleness notification channel for a principal. */
export function surfaceLiveChannel(principal: Pick<Principal, "kind" | "id">): string {
  return `surface.live:${principal.kind}:${principal.id}`;
}

export const SurfaceReadInputSchema = z.object({
  view: z.string().regex(SAFE_ID_PATTERN).optional(),
  placement: z.string().min(1).max(64).optional(),
  scope: ScopeHintSchema.optional(),
  audience: AudienceSchema.optional(),
  ifStamp: StampSchema.optional(),
  maxItems: z.number().int().positive().max(256).optional(),
});
export type SurfaceReadInput = z.output<typeof SurfaceReadInputSchema>;

export const SurfaceReadOutputSchema = ReadResultSchema(GlanceDocSchema);
export type SurfaceReadOutput = ReadResult<GlanceDoc>;

export const SURFACE_READ_ACTION: ActionRef<SurfaceReadInput, SurfaceReadOutput, z.input<typeof SurfaceReadInputSchema>> =
  actionRef("surface.read", {
    description: "Read a compiled glance document for a view or placement within the caller's authorized scope.",
    input: SurfaceReadInputSchema,
    output: SurfaceReadOutputSchema,
  });

export const SurfaceResolveInputSchema = z.object({
  target: z.union([TargetSchema, TargetUriSchema]),
  layout: z.enum(SCREEN_LAYOUTS).optional(),
  scope: ScopeHintSchema.optional(),
});
export type SurfaceResolveInput = z.output<typeof SurfaceResolveInputSchema>;

export const ResolvedScreenHandlerSchema = z.object({
  moduleId: z.string(),
  screenId: z.string(),
  title: z.string(),
  layouts: z.array(z.enum(SCREEN_LAYOUTS)),
  commands: z.array(z.string()),
});

export const ResolvedRelatedHandlerSchema = z.object({
  moduleId: z.string(),
  section: z.string(),
  title: z.string().optional(),
  screenId: z.string(),
});

export const SurfaceResolveOutputSchema = z.object({
  found: z.boolean(),
  canonical: z.string(),
  target: TargetSchema,
  screen: ResolvedScreenHandlerSchema.optional(),
  related: z.array(ResolvedRelatedHandlerSchema).optional(),
  fallback: GlanceDocSchema.optional(),
  webUrl: z.string().optional(),
  openCommand: z.string().optional(),
  reason: z.string().optional(),
});
export type SurfaceResolveOutput = z.output<typeof SurfaceResolveOutputSchema>;

export const SURFACE_RESOLVE_ACTION: ActionRef<
  SurfaceResolveInput,
  SurfaceResolveOutput,
  z.input<typeof SurfaceResolveInputSchema>
> = actionRef("surface.resolve", {
  description: "Resolve a canonical niwa:// target to its owning screen, related sections, or fallback summary.",
  input: SurfaceResolveInputSchema,
  output: SurfaceResolveOutputSchema,
});

export const CatalogScreenSpecSchema = z.object({
  id: z.string(),
  title: z.string(),
  params: z.unknown(),
  owns: z.string().optional(),
  layouts: z.array(z.enum(SCREEN_LAYOUTS)),
  commands: z.array(z.string()),
  description: z.string().optional(),
});

export const CatalogUiModuleSchema = z.object({
  id: z.string(),
  plugin: z.string(),
  entry: z.string(),
  digest: z.string(),
  styles: z.array(z.string()).optional(),
  screens: z.array(CatalogScreenSpecSchema),
  related: z
    .array(
      z.object({
        kind: z.string(),
        section: z.string(),
        title: z.string().optional(),
        screen: z.string(),
      }),
    )
    .optional(),
  records: z
    .array(
      z.object({
        recordType: z.string(),
        screen: z.string(),
      }),
    )
    .optional(),
});

export const SurfaceCatalogInputSchema = z.object({});
export type SurfaceCatalogInput = z.output<typeof SurfaceCatalogInputSchema>;

export const SurfaceCatalogOutputSchema = z.object({
  nav: z.array(z.string()),
  favorites: z.array(z.string()),
  modules: z.array(CatalogUiModuleSchema),
  views: z.array(z.string()),
  placements: z.array(z.string()),
  epoch: z.string(),
});
export type SurfaceCatalogOutput = z.output<typeof SurfaceCatalogOutputSchema>;

export const SURFACE_CATALOG_ACTION: ActionRef<
  SurfaceCatalogInput,
  SurfaceCatalogOutput,
  z.input<typeof SurfaceCatalogInputSchema>
> = actionRef("surface.catalog", {
  description: "Return the registered UI modules, navigation layout, favorites, views, and placements.",
  input: SurfaceCatalogInputSchema,
  output: SurfaceCatalogOutputSchema,
});

export const ExplainSectionSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  status: z.enum(["fresh", "stale", "unavailable"]),
  slices: z.array(z.string()),
  visibleTotal: z.number().int().nonnegative().nullable(),
  displayed: z.number().int().nonnegative(),
  trimmedReason: z.string().optional(),
  observedAt: z.number().optional(),
  error: z.string().optional(),
});
export type ExplainSection = z.output<typeof ExplainSectionSchema>;

export const SurfaceExplainInputSchema = z.object({
  view: z.string().regex(SAFE_ID_PATTERN).optional(),
  placement: z.string().min(1).max(64).optional(),
  scope: ScopeHintSchema.optional(),
  audience: AudienceSchema.optional(),
});
export type SurfaceExplainInput = z.output<typeof SurfaceExplainInputSchema>;

export const SurfaceExplainOutputSchema = z.object({
  view: z.string(),
  placement: z.string().optional(),
  audience: AudienceSchema,
  scope: ResolvedScopeSchema,
  asOf: z.number(),
  quiet: z.boolean(),
  sections: z.array(ExplainSectionSchema),
  rulesApplied: z.array(z.string()),
  cache: z.object({
    hit: z.boolean(),
    bytes: z.number().int().nonnegative(),
    variants: z.number().int().nonnegative(),
    validUntil: z.number().int().nonnegative().optional(),
  }),
});
export type SurfaceExplainOutput = z.output<typeof SurfaceExplainOutputSchema>;

export const SURFACE_EXPLAIN_ACTION: ActionRef<
  SurfaceExplainInput,
  SurfaceExplainOutput,
  z.input<typeof SurfaceExplainInputSchema>
> = actionRef("surface.explain", {
  description: "Explain view resolution, applied rules, freshness, and visible counts without revealing unauthorized objects.",
  input: SurfaceExplainInputSchema,
  output: SurfaceExplainOutputSchema,
});

export { niwaFavicon, niwaSymbol, niwaFrame } from "./brand.ts";
