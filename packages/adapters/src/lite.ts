/**
 * lite.ts — zero-Zod runtime entrypoint for fast CLI paths (`statusline`, `glance`, `hook`, `open`)
 * and lightweight external clients (e.g. `@niwa-labs/opencode-plugin`).
 *
 * Runtime dependencies are strictly `node:*` and `@niwa-labs/client/lite` (NEVER `zod`,
 * `@niwa-labs/core` runtime, `@niwa-labs/surface` runtime, or `@niwa-labs/host`).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  connectLite,
  expandHomeLite,
  type LiteClient,
} from "@niwa-labs/client/lite";
import type {
  Audience,
  GlanceDoc,
  ReadResult,
  ScopeHint,
  Stamp,
  SurfaceExplainOutput,
  SurfaceResolveOutput,
} from "@niwa-labs/surface/contract";

import { safeOscUrl } from "./shell.ts";

export * from "./shell.ts";
export * from "./claude.ts";
export * from "./codex.ts";
export * from "./hooks.ts";
export {
  brailleToolBar,
  encodeAgentCompact,
  encodeProgressHuman,
  phaseSegmentedBar,
  type BrailleToolBarOptions,
  type EncodeAgentCompactOptions,
  type EncodeProgressHumanOptions,
  type PhaseCounts,
  type PhaseSegmentedBarOptions,
} from "@niwa-labs/surface/encoders";

// ---------------------------------------------------------------------------
// Zero-Zod canonical `niwa://` target validator (mirrors surface/contract.ts)
// ---------------------------------------------------------------------------

const SAFE_ID_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const DIGEST_RE = /^(?:sha256:)?[a-fA-F0-9]{8,128}$/;
// eslint-disable-next-line no-control-regex
const UNSAFE_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const FORBIDDEN_SCHEME_RE = /^(?:javascript|data|vbscript|file|http|https|blob|about):/i;
const FORBIDDEN_PARAM_KEY_RE =
  /^(?:token|access_token|auth|authorization|bearer|cookie|secret|password|passwd|apikey|api_key|niwa_token|session_token|jwt)$/i;
const FORBIDDEN_SECRET_VALUE_RE = /^(?:Bearer\s+|Basic\s+|niwa_tok_|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/i;
const MAX_TARGET_BYTES = 2_048;

const utf8Encoder = new TextEncoder();

/** Validate a canonical `niwa://...` URI strictly without pulling Zod. */
export function validateTargetUriLite(uri: string): { readonly ok: true; readonly uri: string } | { readonly ok: false; readonly error: string } {
  if (typeof uri !== "string" || uri.length === 0 || uri !== uri.trim()) {
    return { ok: false, error: "target URI must be a non-empty trimmed string" };
  }
  if (utf8Encoder.encode(uri).byteLength > MAX_TARGET_BYTES) {
    return { ok: false, error: `target URI exceeds ${String(MAX_TARGET_BYTES)} bytes` };
  }
  if (UNSAFE_CHAR_RE.test(uri) || uri.includes("\\")) {
    return { ok: false, error: "target URI contains disallowed characters" };
  }
  if (!uri.startsWith("niwa://")) {
    return { ok: false, error: "target URI must start with niwa://" };
  }
  const body = uri.slice("niwa://".length);
  if (body.length === 0) return { ok: false, error: "target URI is missing a route" };

  const hashIdx = body.indexOf("#");
  const withoutHash = hashIdx === -1 ? body : body.slice(0, hashIdx);
  const queryIdx = withoutHash.indexOf("?");
  const pathPart = queryIdx === -1 ? withoutHash : withoutHash.slice(0, queryIdx);
  const rawQuery = queryIdx === -1 ? "" : withoutHash.slice(queryIdx + 1);

  if (pathPart.includes("@") || pathPart.endsWith("/") || pathPart.includes("//")) {
    return { ok: false, error: "target URI path is malformed" };
  }
  const segments = pathPart.split("/");
  const rootType = segments[0];
  if (rootType !== "entity" && rootType !== "screen" && rootType !== "view") {
    return { ok: false, error: `unsupported target route "${String(rootType)}"` };
  }

  for (let i = 1; i < segments.length; i += 1) {
    const raw = segments[i]!;
    if (raw.length === 0 || raw === "." || raw === "..") {
      return { ok: false, error: "invalid path segment in target URI" };
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return { ok: false, error: "malformed percent-encoding in target URI" };
    }
    if (
      decoded.length === 0 ||
      decoded.length > 256 ||
      decoded === "." ||
      decoded === ".." ||
      UNSAFE_CHAR_RE.test(decoded) ||
      FORBIDDEN_SCHEME_RE.test(decoded.trim()) ||
      FORBIDDEN_SECRET_VALUE_RE.test(decoded.trim())
    ) {
      return { ok: false, error: "disallowed segment value in target URI" };
    }
  }

  if (rootType === "entity") {
    if (segments.length < 3) return { ok: false, error: "entity target requires kind and id" };
    const kind = decodeURIComponent(segments[1]!);
    if (!SAFE_ID_RE.test(kind)) return { ok: false, error: `invalid entity kind "${kind}"` };
    if (kind === "pr") {
      if (segments.length !== 4 || !/^[1-9][0-9]*$/.test(decodeURIComponent(segments[3]!))) {
        return { ok: false, error: "pr target requires niwa://entity/pr/<repo>/<number>" };
      }
    } else if (kind === "app") {
      if (segments.length !== 3 && segments.length !== 4) {
        return { ok: false, error: "app target requires niwa://entity/app/<id>[/<digest>]" };
      }
      if (segments.length === 4 && !DIGEST_RE.test(decodeURIComponent(segments[3]!))) {
        return { ok: false, error: "invalid app digest in target URI" };
      }
    } else if (segments.length !== 3) {
      return { ok: false, error: `entity "${kind}" requires exactly one id segment` };
    }
  } else {
    if (segments.length !== 2) return { ok: false, error: `${rootType} target requires niwa://${rootType}/<id>` };
    const id = decodeURIComponent(segments[1]!);
    if (!SAFE_ID_RE.test(id)) return { ok: false, error: `invalid ${rootType} id "${id}"` };
    if (hashIdx !== -1) return { ok: false, error: `${rootType} target does not accept a fragment` };
  }

  if (rawQuery.length > 0) {
    const pairs = rawQuery.split("&");
    if (pairs.length > 16) return { ok: false, error: "too many query parameters" };
    for (const pair of pairs) {
      const eq = pair.indexOf("=");
      if (eq <= 0) return { ok: false, error: "malformed query parameter" };
      let k: string;
      let v: string;
      try {
        k = decodeURIComponent(pair.slice(0, eq));
        v = decodeURIComponent(pair.slice(eq + 1));
      } catch {
        return { ok: false, error: "malformed percent-encoding in query" };
      }
      if (!SAFE_ID_RE.test(k) || FORBIDDEN_PARAM_KEY_RE.test(k)) {
        return { ok: false, error: `disallowed query parameter "${k}"` };
      }
      if (
        v.length > 256 ||
        UNSAFE_CHAR_RE.test(v) ||
        FORBIDDEN_SCHEME_RE.test(v.trim()) ||
        FORBIDDEN_SECRET_VALUE_RE.test(v.trim())
      ) {
        return { ok: false, error: `disallowed value for query parameter "${k}"` };
      }
    }
  }

  return { ok: true, uri };
}

/**
 * Normalize a user-supplied CLI open target into a canonical `niwa://...` URI.
 * Accepts full `niwa://...` URIs, or safe shorthands like `view/morning`, `s-41`, `req-88`,
 * `run-77`, `app/<id>`. Strictly rejects URLs (`http:`, `javascript:`), tokens, or traversal!
 */
export function normalizeCliTargetLite(raw: string): { readonly ok: true; readonly uri: string } | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: false, error: "target must not be empty" };
  if (trimmed.startsWith("niwa://")) return validateTargetUriLite(trimmed);
  if (FORBIDDEN_SCHEME_RE.test(trimmed) || trimmed.includes("://")) {
    return { ok: false, error: "only niwa:// targets are accepted" };
  }
  if (trimmed.startsWith("view/") || trimmed.startsWith("screen/") || trimmed.startsWith("entity/")) {
    return validateTargetUriLite(`niwa://${trimmed}`);
  }
  // Safe entity ID prefix shorthands.
  if (/^s-[a-zA-Z0-9._-]+$/.test(trimmed)) return validateTargetUriLite(`niwa://entity/session/${encodeURIComponent(trimmed)}`);
  if (/^req-[a-zA-Z0-9._-]+$/.test(trimmed)) return validateTargetUriLite(`niwa://entity/request/${encodeURIComponent(trimmed)}`);
  if (/^run-[a-zA-Z0-9._-]+$/.test(trimmed)) return validateTargetUriLite(`niwa://entity/run/${encodeURIComponent(trimmed)}`);
  if (/^mission-[a-zA-Z0-9._-]+$/.test(trimmed)) return validateTargetUriLite(`niwa://entity/mission/${encodeURIComponent(trimmed)}`);
  if (/^op-[a-zA-Z0-9._-]+$/.test(trimmed)) return validateTargetUriLite(`niwa://entity/operation/${encodeURIComponent(trimmed)}`);
  if (SAFE_ID_RE.test(trimmed)) return validateTargetUriLite(`niwa://view/${encodeURIComponent(trimmed)}`);
  return { ok: false, error: `invalid niwa target "${trimmed}"` };
}

// ---------------------------------------------------------------------------
// Web endpoint discovery (`<home>/run/web.json` & `web.endpoint` action)
// ---------------------------------------------------------------------------

export interface WebEndpointInfo {
  readonly origin: string;
  readonly path?: string;
  readonly url?: string;
  readonly pid?: number;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? (error as { code?: unknown }).code : undefined;
    return code === "EPERM";
  }
}

/** Read `<home>/run/web.json` safely (verifying origin & liveness; NEVER returns login secrets). */
export function readWebEndpointFileLite(home: string): WebEndpointInfo | undefined {
  const path = join(expandHomeLite(home), "run", "web.json");
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const obj = raw as Record<string, unknown>;
    const origin = safeOscUrl(typeof obj["origin"] === "string" ? obj["origin"] : undefined);
    if (origin === undefined) return undefined;
    // Strip any query/hash/path from origin so a malformed file can never smuggle secrets.
    const cleanOrigin = new URL(origin).origin;
    const pid = typeof obj["pid"] === "number" ? obj["pid"] : undefined;
    if (pid !== undefined && !isPidAlive(pid)) return undefined;
    const rawPath = typeof obj["path"] === "string" && obj["path"].startsWith("/") && !obj["path"].includes("secret=") ? obj["path"] : undefined;
    return {
      origin: cleanOrigin,
      ...(rawPath === undefined ? {} : { path: rawPath }),
      ...(pid === undefined ? {} : { pid }),
    };
  } catch {
    return undefined;
  }
}

/**
 * Discover active local Cockpit endpoint via `web.endpoint` action (when connected) with fallback to
 * `<home>/run/web.json`. Never returns a one-time login secret!
 */
export async function discoverWebEndpointLite(
  home: string,
  api?: LiteClient,
  opts?: { readonly target?: string; readonly pane?: boolean; readonly timeoutMs?: number },
): Promise<WebEndpointInfo | undefined> {
  if (api !== undefined) {
    try {
      const res = (await api.call(
        "web.endpoint",
        {
          ...(opts?.target === undefined ? {} : { target: opts.target }),
          ...(opts?.pane === true ? { pane: true } : {}),
        },
        opts?.timeoutMs === undefined ? undefined : { timeoutMs: opts.timeoutMs },
      )) as unknown;
      if (res !== null && typeof res === "object" && !Array.isArray(res)) {
        const obj = res as Record<string, unknown>;
        if (obj["available"] === true) {
          const origin = safeOscUrl(typeof obj["origin"] === "string" ? obj["origin"] : undefined);
          const url = safeOscUrl(typeof obj["url"] === "string" ? obj["url"] : undefined);
          const safeUrl = url !== undefined && !url.includes("secret=") ? url : undefined;
          if (origin !== undefined) {
            return {
              origin: new URL(origin).origin,
              ...(typeof obj["path"] === "string" ? { path: obj["path"] } : {}),
              ...(safeUrl === undefined ? {} : { url: safeUrl }),
            };
          }
        }
      }
    } catch {
      // `web.endpoint` may not be registered if web is not running; fall back to web.json.
    }
  }
  return readWebEndpointFileLite(home);
}

/** Build a clean Cockpit URL from a validated origin and canonical `niwa://...` target URI. */
export function buildCockpitUrl(origin: string, targetUri: string, opts?: { readonly pane?: boolean }): string | undefined {
  const safeOrigin = safeOscUrl(origin);
  if (safeOrigin === undefined) return undefined;
  const base = new URL(safeOrigin).origin;
  const valid = validateTargetUriLite(targetUri);
  if (!valid.ok) return undefined;

  // App targets open directly at `/a/<id>/` or `/a/<id>/<digest>/` when not in pane mode.
  const appMatch = /^niwa:\/\/entity\/app\/([^/?#]+)(?:\/([^/?#]+))?$/.exec(valid.uri);
  if (appMatch !== null && opts?.pane !== true) {
    const id = appMatch[1]!;
    const digest = appMatch[2];
    return digest !== undefined ? `${base}/a/${id}/${digest}/` : `${base}/a/${id}/`;
  }

  const params = new URLSearchParams({ target: valid.uri });
  if (opts?.pane === true) params.set("mode", "pane");
  return `${base}/?${params.toString()}`;
}

// ---------------------------------------------------------------------------
// Fast-path surface RPC helpers over `@niwa-labs/client/lite`
// ---------------------------------------------------------------------------

export interface FetchGlanceLiteOptions {
  readonly view?: string;
  readonly placement?: string;
  readonly scope?: ScopeHint;
  readonly audience?: Audience;
  readonly ifStamp?: Stamp;
  readonly maxItems?: number;
  readonly timeoutMs?: number;
}

/** Call `surface.read` over `LiteClient` with optional timeout. */
export async function fetchGlanceLite(
  api: LiteClient,
  opts: FetchGlanceLiteOptions = {},
): Promise<ReadResult<GlanceDoc>> {
  const input: Record<string, unknown> = {};
  if (opts.view !== undefined) input["view"] = opts.view;
  if (opts.placement !== undefined) input["placement"] = opts.placement;
  if (opts.scope !== undefined && Object.keys(opts.scope).length > 0) input["scope"] = opts.scope;
  if (opts.audience !== undefined) input["audience"] = opts.audience;
  if (opts.ifStamp !== undefined) input["ifStamp"] = opts.ifStamp;
  if (opts.maxItems !== undefined) input["maxItems"] = opts.maxItems;
  return await api.call<ReadResult<GlanceDoc>>(
    "surface.read",
    input,
    opts.timeoutMs === undefined ? undefined : { timeoutMs: opts.timeoutMs },
  );
}

/** Call `surface.explain` over `LiteClient`. */
export async function fetchExplainLite(
  api: LiteClient,
  opts: { readonly view?: string; readonly placement?: string; readonly scope?: ScopeHint; readonly audience?: Audience; readonly timeoutMs?: number } = {},
): Promise<SurfaceExplainOutput> {
  const input: Record<string, unknown> = {};
  if (opts.view !== undefined) input["view"] = opts.view;
  if (opts.placement !== undefined) input["placement"] = opts.placement;
  if (opts.scope !== undefined && Object.keys(opts.scope).length > 0) input["scope"] = opts.scope;
  if (opts.audience !== undefined) input["audience"] = opts.audience;
  return await api.call<SurfaceExplainOutput>(
    "surface.explain",
    input,
    opts.timeoutMs === undefined ? undefined : { timeoutMs: opts.timeoutMs },
  );
}

/** Call `surface.resolve` over `LiteClient`. */
export async function resolveTargetLite(
  api: LiteClient,
  target: string,
  opts: { readonly layout?: "full" | "pane" | "card"; readonly scope?: ScopeHint; readonly timeoutMs?: number } = {},
): Promise<SurfaceResolveOutput> {
  const input: Record<string, unknown> = { target };
  if (opts.layout !== undefined) input["layout"] = opts.layout;
  if (opts.scope !== undefined && Object.keys(opts.scope).length > 0) input["scope"] = opts.scope;
  return await api.call<SurfaceResolveOutput>(
    "surface.resolve",
    input,
    opts.timeoutMs === undefined ? undefined : { timeoutMs: opts.timeoutMs },
  );
}

/** Connect with a tight deadline, run `fn`, and always close cleanly. */
export async function withLiteClient<T>(
  opts: { readonly home: string; readonly id: string; readonly token?: string; readonly timeoutMs?: number },
  fn: (api: LiteClient) => Promise<T>,
): Promise<T> {
  const api = await connectLite({
    home: opts.home,
    id: opts.id,
    ...(opts.token === undefined ? {} : { token: opts.token }),
    ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
  });
  try {
    return await fn(api);
  } finally {
    await api.close().catch(() => undefined);
  }
}

function killWrappedProcess(
  child: ReturnType<typeof Bun.spawn>,
  pid: number | undefined,
  killGroup: boolean,
): void {
  try {
    child.kill("SIGKILL");
  } catch {
    // Already exited.
  }
  if (killGroup && typeof pid === "number" && pid > 0) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Not a process-group leader or already gone.
    }
  }
}

/** Execute a user's wrapped statusLine command with a strict timeout and stdin forwarding. */
export async function runWrappedStatuslineCommand(
  command: string,
  stdinText: string,
  timeoutMs = 1_500,
  opts: { readonly preserveLines?: boolean } = {},
): Promise<string> {
  const killGroup = opts.preserveLines === true;
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    child = Bun.spawn(["sh", "-c", command], {
      stdin: stdinText.length > 0 ? new TextEncoder().encode(stdinText) : "ignore",
      stdout: "pipe",
      stderr: "ignore",
      detached: killGroup,
    });
    const pid = child.pid;
    const stdout = child.stdout;
    if (stdout === undefined || typeof stdout === "number") {
      killWrappedProcess(child, pid, killGroup);
      return "";
    }
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let out = "";
    const readPromise = (async () => {
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          if (chunk.value !== undefined && chunk.value.length > 0) {
            out += decoder.decode(chunk.value, { stream: true });
          }
        }
        out += decoder.decode();
      } catch {
        // Cancelled at the deadline: keep whatever arrived before it.
      }
    })();
    let settled = false;
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        if (!settled) {
          killWrappedProcess(child!, pid, killGroup);
          try {
            void reader.cancel().catch(() => undefined);
          } catch {
            // Stream already closed.
          }
        }
        resolve();
      }, timeoutMs);
      timer.unref?.();
    });
    const completion = Promise.all([readPromise, child.exited.catch(() => undefined)]).then(() => undefined);
    await Promise.race([completion, timeoutPromise]);
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    out += decoder.decode();
    if (opts.preserveLines === true) return out;
    return out.replace(/\r?\n/g, " ").trim();
  } catch {
    if (timer !== undefined) clearTimeout(timer);
    if (child !== undefined) {
      killWrappedProcess(child, child.pid, killGroup);
    }
    return "";
  }
}
