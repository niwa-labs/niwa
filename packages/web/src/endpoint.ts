/**
 * endpoint.ts — local web discovery (`<home>/run/web.json` and `web.endpoint` read action).
 *
 * Security invariants (Astra §2.2, §2.10):
 * - `<home>/run/web.json` is written atomically with mode `0600` inside `<home>/run` (`0700`).
 * - It stores ONLY the active loopback `origin`, base `path`, `pid`, and `startedAt`.
 * - It NEVER writes the one-time login secret, `loginUrl`, session cookie, or any token.
 * - Shutdown cleans up the file only if it still points to this exact server instance.
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { z } from "zod";

import { action, actionRef, ValidationError } from "@niwa-labs/core";
import type { Action } from "@niwa-labs/core";
import { formatTarget, isAppRef, safeParseTarget } from "@niwa-labs/surface/contract";

/** Relative path under `<home>` for the active web server discovery descriptor. */
export const WEB_ENDPOINT_REL_PATH = join("run", "web.json");

/** Schema of `<home>/run/web.json`: active origin + path ONLY — never secrets or login URLs. */
export const WebEndpointRecordSchema = z.strictObject({
  origin: z
    .string()
    .url()
    .refine((value) => {
      try {
        const parsed = new URL(value);
        return (
          (parsed.protocol === "http:" || parsed.protocol === "https:") &&
          parsed.username === "" &&
          parsed.password === "" &&
          parsed.search === "" &&
          parsed.hash === "" &&
          (parsed.pathname === "" || parsed.pathname === "/")
        );
      } catch {
        return false;
      }
    }, "origin must be a bare http(s) origin without credentials, query, or fragment"),
  path: z
    .string()
    .startsWith("/")
    .refine((value) => !value.includes("?") && !value.includes("#"), "path must not contain query or fragment"),
  pid: z.number().int().positive(),
  startedAt: z.number().int().nonnegative(),
});
export type WebEndpointRecord = z.infer<typeof WebEndpointRecordSchema>;

export const WebEndpointInputSchema = z.object({
  target: z.string().min(1).max(2048).optional().describe("Optional canonical niwa:// target URI to resolve to a web URL"),
  pane: z.boolean().optional().describe("Format URL for compact companion pane mode (?mode=pane)"),
});
export type WebEndpointInput = z.input<typeof WebEndpointInputSchema>;

export const WebEndpointOutputSchema = z.object({
  available: z.boolean(),
  origin: z.string().optional(),
  path: z.string().optional(),
  url: z.string().optional(),
});
export type WebEndpointOutput = z.infer<typeof WebEndpointOutputSchema>;

/** Read-only action reporting the active local web origin and resolving canonical targets to URLs. */
export const webEndpoint = actionRef("web.endpoint", {
  description: "Return the active local Niwa web origin and optional resolved URL for a canonical niwa:// target.",
  input: WebEndpointInputSchema,
  output: WebEndpointOutputSchema,
});

/** Absolute path to `<home>/run/web.json`. */
export function webEndpointFilePath(home: string): string {
  return join(home, WEB_ENDPOINT_REL_PATH);
}

/** Check whether a local PID is still alive (`ESRCH` -> dead, `EPERM` -> alive). */
function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

/**
 * Resolve a canonical `niwa://` target into a relative path + query on the active web server.
 * Rejects any non-canonical or unsafe URI.
 */
export function resolveTargetWebPath(basePath: string, targetUri?: string, pane?: boolean): string {
  const cleanBase = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  if (targetUri === undefined) {
    const rootPath = cleanBase === "" ? "/" : `${cleanBase}/`;
    return pane ? `${rootPath}?mode=pane` : rootPath;
  }

  const parsed = safeParseTarget(targetUri);
  if (!parsed.ok) {
    throw new ValidationError(`invalid target URI: ${parsed.error}`);
  }
  const canonical = formatTarget(parsed.value);
  const t = parsed.value;

  const withQuery = (path: string, extra?: Record<string, string>): string => {
    const params = new URLSearchParams();
    if (extra !== undefined) {
      for (const [k, v] of Object.entries(extra)) params.set(k, v);
    }
    if (pane === true) params.set("mode", "pane");
    const qs = params.toString();
    return qs === "" ? path : `${path}?${qs}`;
  };

  if (t.type === "entity" && isAppRef(t.ref)) {
    const encodedId = encodeURIComponent(t.ref.id);
    const appPath =
      t.ref.digest !== undefined
        ? `${cleanBase}/a/${encodedId}/${encodeURIComponent(t.ref.digest)}/`
        : `${cleanBase}/a/${encodedId}/`;
    const extra: Record<string, string> = {};
    if (t.section !== undefined) extra.section = t.section;
    const base = withQuery(appPath, Object.keys(extra).length > 0 ? extra : undefined);
    return t.anchor !== undefined ? `${base}#${encodeURIComponent(t.anchor)}` : base;
  }

  if (t.type === "view") {
    const params: Record<string, string> = {};
    if (t.scope?.root !== undefined) params.root = t.scope.root;
    if (t.scope?.session !== undefined) params.session = t.scope.session;
    if (t.scope?.run !== undefined) params.run = t.scope.run;
    if (t.scope?.cwd !== undefined) params.cwd = t.scope.cwd;
    if (t.scope?.global === true) params.global = "true";

    if (t.id === "home" || t.id === "morning") {
      if (t.id === "morning") params.view = "morning";
      return withQuery(`${cleanBase || "/"}`, Object.keys(params).length > 0 ? params : undefined);
    }
    if (t.id === "inbox" || t.id === "work" || t.id === "apps") {
      return withQuery(`${cleanBase}/${t.id}`, Object.keys(params).length > 0 ? params : undefined);
    }
    params.view = t.id;
    return withQuery(`${cleanBase || "/"}`, params);
  }

  // Canonical entity & screen targets open via Cockpit's target router.
  return withQuery(`${cleanBase || "/"}`, { target: canonical });
}

/** Atomically write `<home>/run/web.json` with mode `0600` (origin + path ONLY, never secrets). */
export async function writeWebEndpoint(home: string, record: WebEndpointRecord): Promise<void> {
  const validated = WebEndpointRecordSchema.parse(record);
  const filePath = webEndpointFilePath(home);
  const runDir = dirname(filePath);
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  await chmod(runDir, 0o700).catch(() => undefined);

  const tmpPath = join(runDir, `.web-${String(process.pid)}-${randomBytes(6).toString("hex")}.tmp`);
  const payload = `${JSON.stringify(validated, null, 2)}\n`;
  try {
    await writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, filePath);
    await chmod(filePath, 0o600).catch(() => undefined);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Read `<home>/run/web.json` if present, valid, and backed by a live PID.
 * Returns `null` when no live web server is active for this home.
 */
export function readWebEndpoint(home: string): WebEndpointRecord | null {
  const filePath = webEndpointFilePath(home);
  if (!existsSync(filePath)) return null;
  try {
    const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    const parsed = WebEndpointRecordSchema.safeParse(raw);
    if (!parsed.success) return null;
    if (!isPidAlive(parsed.data.pid)) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

/** Remove `<home>/run/web.json` during shutdown if it still belongs to this instance. */
export async function removeWebEndpoint(home: string, expectedOrigin: string, expectedPid: number): Promise<void> {
  const filePath = webEndpointFilePath(home);
  try {
    if (!existsSync(filePath)) return;
    const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    const parsed = WebEndpointRecordSchema.safeParse(raw);
    if (parsed.success && (parsed.data.origin !== expectedOrigin || parsed.data.pid !== expectedPid)) {
      return;
    }
    await unlink(filePath);
  } catch {
    // Ignore already-deleted or unreadable files during shutdown.
  }
}

/** Build the host-side `web.endpoint` read action bound to a home directory resolver. */
export function createWebEndpointAction(home: () => string): Action<z.output<typeof WebEndpointInputSchema>, WebEndpointOutput> {
  return action(webEndpoint, {
    recovery: "repeat",
    effect: "read",
    world: "local",
    idempotent: true,
    run: (input) => {
      const active = readWebEndpoint(home());
      if (active === null) {
        if (input.target !== undefined) {
          // Validate target even when web is offline so invalid URIs are always rejected.
          resolveTargetWebPath("/", input.target, input.pane);
        }
        return { available: false };
      }
      const resolvedPath = resolveTargetWebPath(active.path, input.target, input.pane);
      const url = `${active.origin.replace(/\/+$/, "")}${resolvedPath}`;
      return {
        available: true,
        origin: active.origin,
        path: resolvedPath,
        url,
      };
    },
  });
}
