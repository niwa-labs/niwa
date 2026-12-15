/**
 * surface-tools.ts — minimal MCP surface additions (`niwa_open`, `niwa_glance`, and MCP resources).
 *
 * Strictly obeys Astra §2.9 and Owner Override #2:
 * - Zero `tools/list` bloat for text-only clients (`profile: "text"` adds 0 tools & 0 resources).
 * - Zero `niwa_ui` universal RPC tool, zero per-app generated tools, zero `tools/list` churn on
 *   pins or App publishes.
 * - `niwa_open` (GUI profile) & `niwa_glance` (Codex profile) are strictly read-only, gated on
 *   actual caller visibility of `surface.read`.
 * - `ui://niwa/brief/<buildHash>` serves static, cacheable, strictly read-only HTML with empty CSP
 *   and zero baked tokens or viewer data.
 * - `ui://niwa/statusline/default` serves validated Codex `UiTree` JSON (`application/json`).
 */

import type { CallToolResult, ReadResourceResult, Resource } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import {
  CODEX_STATUSLINE_URI,
  buildCockpitUrl,
  encodeGlanceToUiTree,
  escapeForTerminal,
  formatTargetSimple,
  parseCodexStatuslineState,
  safeOscUrl,
  validateUiTree,
} from "@niwa-labs/adapters";
import { HostError } from "@niwa-labs/client";
import type { NiwaApi } from "@niwa-labs/client";
import { actionName } from "@niwa-labs/core";
import {
  SAFE_ID_PATTERN,
  formatTarget,
  safeParseTarget,
  type GlanceDoc,
  type Item,
  type ProgressNode,
  type ReadResult,
  type SurfaceResolveOutput,
} from "@niwa-labs/surface/contract";
import { encodeAgentCompact } from "@niwa-labs/surface/encoders";

import { BRIEF_CARD_BUILD_HASH, renderBriefCardHtml } from "./brief-card-html.ts";
import {
  BRIEF_CARD_MAX_BYTES,
  BRIEF_CARD_SCHEMA_VERSION,
  briefCardResourceUri,
  type BriefCardItem,
  type BriefCardPayload,
  type BriefCardSection,
} from "./brief-card-types.ts";
import type { Tool } from "./tools.ts";

/** MCP surface exposure profile. Default `"text"` adds zero extra tools or resources. */
export type McpProfile = "text" | "gui" | "codex" | "all";

export const NIWA_OPEN = "niwa_open";
export const NIWA_GLANCE = "niwa_glance";
export const SURFACE_READ_NAME = "surface.read";
export const SURFACE_RESOLVE_NAME = "surface.resolve";
export const WEB_ENDPOINT_NAME = "web.endpoint";

const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

const EMPTY_MCP_APP_CSP = {
  connectDomains: [] as string[],
  resourceDomains: [] as string[],
  frameDomains: [] as string[],
  baseUriDomains: [] as string[],
};

const utf8Encoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export function profileIncludesGui(profile: McpProfile): boolean {
  return profile === "gui" || profile === "all";
}

export function profileIncludesCodex(profile: McpProfile): boolean {
  return profile === "codex" || profile === "all";
}

/** Validated arguments for `niwa_open`: mutually exclusive `target` and `view`. */
export const NiwaOpenInput = z
  .object({
    target: z.string().min(1).optional(),
    view: z.string().regex(SAFE_ID_PATTERN, "invalid view name").optional(),
  })
  .strict()
  .refine((data) => !(data.target !== undefined && data.view !== undefined), {
    message: "target and view are mutually exclusive; pass at most one",
  });

/** Validated arguments for `niwa_glance`: takes no arguments. */
export const NiwaGlanceInput = z.object({}).strict();

/** Build the read-only `niwa_open` MCP tool descriptor with MCP Apps + AGY metadata. */
export function buildNiwaOpenTool(buildHash: string = BRIEF_CARD_BUILD_HASH): Tool {
  return {
    name: NIWA_OPEN,
    title: "Niwa",
    description:
      "Read a concise visual brief of a Niwa view or canonical niwa:// target (strictly read-only; never opens OS windows or runs mutations).",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Canonical niwa:// target URI (mutually exclusive with view).",
        },
        view: {
          type: "string",
          description:
            "Glance view name such as home, repo, inbox, ops, morning, ship, missions, progress (mutually exclusive with target).",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    _meta: {
      ui: { resourceUri: briefCardResourceUri(buildHash) },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "global", title: "Niwa" },
          { type: "aux_pane", title: "Niwa" },
        ],
      },
    },
  };
}

/** Build the read-only `niwa_glance` MCP tool descriptor with Codex statusline metadata. */
export function buildNiwaGlanceTool(): Tool {
  return {
    name: NIWA_GLANCE,
    title: "Niwa",
    description: "Read a compact Niwa status summary (also backs Codex TUI statusline).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    _meta: {
      "openai/ui": {
        entrypoints: [
          { type: "statusline", resourceUri: CODEX_STATUSLINE_URI },
        ],
      },
    },
  };
}

/** List MCP resources available for the active profile and caller visibility. */
export function listSurfaceResources(
  profile: McpProfile,
  canReadSurface: boolean,
  buildHash: string = BRIEF_CARD_BUILD_HASH,
): Resource[] {
  if (!canReadSurface) return [];
  const resources: Resource[] = [];
  if (profileIncludesGui(profile)) {
    resources.push({
      uri: briefCardResourceUri(buildHash),
      name: "Niwa Brief Card",
      description: "Static, cacheable, strictly read-only MCP App card for Niwa summaries.",
      mimeType: MCP_APP_MIME_TYPE,
      _meta: { ui: { csp: EMPTY_MCP_APP_CSP } },
    });
  }
  if (profileIncludesCodex(profile)) {
    resources.push({
      uri: CODEX_STATUSLINE_URI,
      name: "Niwa Statusline",
      description: "Compact Niwa statusline encoded as validated Codex UiTree JSON.",
      mimeType: "application/json",
    });
  }
  return resources;
}

/** Read the static, cacheable, strictly read-only brief card HTML resource. */
export function readBriefCardResource(
  uri: string,
  buildHash: string = BRIEF_CARD_BUILD_HASH,
): ReadResourceResult | undefined {
  const expected = briefCardResourceUri(buildHash);
  if (uri !== expected) return undefined;
  return {
    contents: [
      {
        uri: expected,
        mimeType: MCP_APP_MIME_TYPE,
        text: renderBriefCardHtml(buildHash),
        _meta: { ui: { csp: EMPTY_MCP_APP_CSP } },
      },
    ],
  };
}

function endpointFromWebUrl(rawUrl: string | undefined): { readonly origin?: string; readonly url?: string } {
  const safeUrl = safeOscUrl(rawUrl);
  if (safeUrl === undefined || safeUrl.includes("secret=")) return {};
  try {
    return { origin: new URL(safeUrl).origin, url: safeUrl };
  } catch {
    return {};
  }
}

async function discoverCockpitEndpoint(
  api: NiwaApi,
  targetUri: string,
  opts: {
    readonly canResolve: boolean;
    readonly canWebEndpoint: boolean;
    readonly signal?: AbortSignal;
  },
): Promise<{ readonly origin?: string; readonly url?: string }> {
  const callOpts = opts.signal === undefined ? undefined : { signal: opts.signal };
  // Prefer server-side `surface.resolve` so MCP never duplicates `<home>/run/web.json` reading.
  if (opts.canResolve) {
    try {
      const resolved = (await api.call(
        actionName(SURFACE_RESOLVE_NAME),
        { target: targetUri },
        callOpts,
      )) as SurfaceResolveOutput;
      const fromResolve = endpointFromWebUrl(resolved.webUrl);
      if (fromResolve.url !== undefined) return fromResolve;
    } catch {
      // Fall back to `web.endpoint` if `surface.resolve` is unavailable or denied.
    }
  }
  if (opts.canWebEndpoint) {
    try {
      const res = (await api.call(actionName(WEB_ENDPOINT_NAME), { target: targetUri }, callOpts)) as unknown;
      if (res !== null && typeof res === "object" && !Array.isArray(res)) {
        const obj = res as Record<string, unknown>;
        if (obj["available"] === true) {
          const origin = safeOscUrl(typeof obj["origin"] === "string" ? obj["origin"] : undefined);
          const url = safeOscUrl(typeof obj["url"] === "string" ? obj["url"] : undefined);
          const safeUrl = url !== undefined && !url.includes("secret=") ? url : undefined;
          if (origin !== undefined) {
            const cleanOrigin = new URL(origin).origin;
            return {
              origin: cleanOrigin,
              url: safeUrl ?? buildCockpitUrl(cleanOrigin, targetUri),
            };
          }
        }
      }
    } catch {
      // Cockpit web server not running or `web.endpoint` unavailable.
    }
  }
  return {};
}

function itemToBriefItem(item: Item, origin: string | undefined): BriefCardItem {
  const itemTarget = formatTargetSimple(item.open);
  const cockpitUrl = origin === undefined ? undefined : buildCockpitUrl(origin, itemTarget);
  return {
    id: item.id,
    severity: item.severity,
    short: escapeForTerminal(item.short),
    title: escapeForTerminal(item.title),
    ...(item.subtitle === undefined ? {} : { subtitle: escapeForTerminal(item.subtitle) }),
    origin: item.origin,
    ...(item.decisionKey === undefined ? {} : { decisionKey: item.decisionKey }),
    measures: item.measures,
    target: itemTarget,
    ...(cockpitUrl === undefined ? {} : { cockpitUrl }),
    ...(item.nextChangeAt === undefined ? {} : { nextChangeAt: item.nextChangeAt }),
    ...(item.progress === undefined ? {} : { progress: item.progress }),
  };
}

function glanceToBriefSections(doc: GlanceDoc, origin: string | undefined): BriefCardSection[] {
  return doc.sections.map((section) => {
    const moreTarget = section.more === undefined ? undefined : formatTargetSimple(section.more);
    const moreCockpitUrl =
      origin !== undefined && moreTarget !== undefined ? buildCockpitUrl(origin, moreTarget) : undefined;
    return {
      id: section.id,
      title: escapeForTerminal(section.title ?? section.id),
      status: section.status,
      ...(section.observedAt === undefined ? {} : { observedAt: section.observedAt }),
      ...(section.error === undefined ? {} : { error: escapeForTerminal(section.error) }),
      total: section.total,
      items: section.items.map((item) => itemToBriefItem(item, origin)),
      ...(moreTarget === undefined ? {} : { moreTarget }),
      ...(moreCockpitUrl === undefined ? {} : { moreCockpitUrl }),
      ...(section.globalUrgent === true ? { globalUrgent: true } : {}),
    };
  });
}

function trimProgressTreeToCriticalLeaves(nodes: readonly ProgressNode[]): ProgressNode[] {
  const out: ProgressNode[] = [];
  for (const node of nodes) {
    if (
      node.critical === true ||
      node.state === "blocked" ||
      node.state === "waiting" ||
      node.state === "failed" ||
      node.state === "active"
    ) {
      const { children: _dropChildren, ...shallow } = node;
      out.push(shallow);
      if (out.length >= 4) break;
    }
  }
  return out;
}

/**
 * Pack a `BriefCardPayload` strictly within `maxBytes` (default 8 KiB UTF-8) by first trimming
 * deep/non-critical `progress.tree` nodes, then dropping whole items from the lowest-priority
 * sections backward, always recording explicit truncation metadata (`truncated: true`,
 * `omittedItems`, `totalBytes`, `readHint`) — zero silent truncation.
 */
export function packBriefCardPayload(
  payload: BriefCardPayload,
  maxBytes: number = BRIEF_CARD_MAX_BYTES,
): BriefCardPayload {
  const initialJson = JSON.stringify(payload);
  const totalBytes = utf8Bytes(initialJson);
  if (totalBytes <= maxBytes) return payload;

  const sections = payload.sections.map((sec) => ({
    ...sec,
    items: sec.items.map((item) => ({ ...item })),
  }));
  let omittedItems = 0;

  const buildCandidate = (): BriefCardPayload => ({
    ...payload,
    sections,
    truncated: true,
    omittedItems,
    totalBytes,
    readHint: payload.cockpitUrl
      ? `Open ${payload.cockpitUrl} or run \`${payload.openCommand}\` for full details.`
      : `Run \`${payload.openCommand}\` or \`niwa glance ${payload.view ?? "home"}\` for full details.`,
  });

  // Pass 1: trim deep/non-critical progress tree nodes while preserving Kimi C/W/P headers and bottlenecks.
  for (let s = sections.length - 1; s >= 0; s -= 1) {
    const sec = sections[s]!;
    for (let i = sec.items.length - 1; i >= 0; i -= 1) {
      const item = sec.items[i]!;
      if (item.progress === undefined || item.progress.tree.length === 0) continue;
      const trimmedTree = trimProgressTreeToCriticalLeaves(item.progress.tree);
      if (trimmedTree.length < item.progress.tree.length || item.progress.tree.some((n) => n.children && n.children.length > 0)) {
        sec.items[i] = { ...item, progress: { ...item.progress, tree: trimmedTree } };
        if (utf8Bytes(JSON.stringify(buildCandidate())) <= maxBytes) {
          return buildCandidate();
        }
      }
      if (sec.items[i]!.progress!.tree.length > 0) {
        sec.items[i] = { ...item, progress: { ...item.progress, tree: [] } };
        if (utf8Bytes(JSON.stringify(buildCandidate())) <= maxBytes) {
          return buildCandidate();
        }
      }
    }
  }

  // Pass 2: drop whole items from the last section backward until within budget.
  for (let s = sections.length - 1; s >= 0; s -= 1) {
    const sec = sections[s]!;
    while (sec.items.length > 0 && utf8Bytes(JSON.stringify(buildCandidate())) > maxBytes) {
      sec.items.pop();
      omittedItems += 1;
    }
    if (utf8Bytes(JSON.stringify(buildCandidate())) <= maxBytes) {
      return buildCandidate();
    }
  }

  // Pass 3: if section headers themselves still exceed budget, drop trailing empty sections cleanly.
  while (sections.length > 0 && utf8Bytes(JSON.stringify(buildCandidate())) > maxBytes) {
    sections.pop();
  }
  return buildCandidate();
}

function summarizeCompactGlanceText(doc: GlanceDoc, payload: BriefCardPayload): string {
  const lines = [encodeAgentCompact(doc)];
  if (payload.truncated) {
    lines.push(
      `truncated=1 omitted=${String(payload.omittedItems ?? 0)} totalBytes=${String(payload.totalBytes ?? 0)} hint=${JSON.stringify(payload.readHint ?? payload.openCommand)}`,
    );
  }
  if (payload.cockpitUrl) {
    lines.push(`cockpit=${payload.cockpitUrl}`);
  } else {
    lines.push(`open=${payload.openCommand}`);
  }
  return lines.join("\n");
}

function summarizePayloadText(payload: BriefCardPayload): string {
  const lines: string[] = [];
  const scopeParts: string[] = [];
  if (payload.scope.rootName) scopeParts.push(payload.scope.rootName);
  if (payload.scope.branch) scopeParts.push(payload.scope.branch);
  const scopeSuffix = scopeParts.length > 0 ? ` (${scopeParts.join("/")})` : "";
  lines.push(`${payload.title}${scopeSuffix} · ${payload.target}`);

  if (payload.notice) {
    lines.push(payload.notice);
  }

  for (const sec of payload.sections) {
    if (sec.status === "unavailable" && sec.items.length === 0) {
      lines.push(`${sec.title}: unavailable${sec.error ? ` (${sec.error})` : ""}`);
      continue;
    }
    if (sec.items.length === 0) continue;
    const preview = sec.items
      .slice(0, 3)
      .map((item) => item.short || item.title)
      .join(" · ");
    const extra = sec.total !== null && sec.total > sec.items.length ? ` (+${String(sec.total - sec.items.length)} more)` : "";
    lines.push(`${sec.title}: ${preview}${extra}`);
  }

  if (payload.truncated) {
    const omitted = payload.omittedItems ?? 0;
    const label = omitted > 0 ? `${String(omitted)} items omitted` : "progress tree trimmed";
    lines.push(`(${label} to stay within 8 KiB; ${payload.readHint ?? payload.openCommand})`);
  }

  if (payload.cockpitUrl) {
    lines.push(`Cockpit: ${payload.cockpitUrl}`);
  } else {
    lines.push(`Open: ${payload.openCommand}`);
  }
  return lines.join("\n");
}

function isReadResult(value: unknown): value is ReadResult<GlanceDoc> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const state = (value as { state?: unknown }).state;
  return state === "ok" || state === "unchanged" || state === "unavailable";
}

/** Execute `niwa_open({ target?, view? })` cleanly within caller grants and 8 KiB budget. */
export async function executeNiwaOpen(
  api: NiwaApi,
  rawArgs: Record<string, unknown>,
  opts: {
    readonly canResolve: boolean;
    readonly canWebEndpoint: boolean;
    readonly signal?: AbortSignal;
  },
): Promise<CallToolResult> {
  const parsed = NiwaOpenInput.safeParse(rawArgs);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
      .join("; ");
    throw new Error(`invalid ${NIWA_OPEN} arguments: ${summary}`);
  }

  const callOpts = opts.signal === undefined ? undefined : { signal: opts.signal };
  const now = Date.now();
  let canonicalTarget: string;
  let payload: BriefCardPayload;
  let glanceDoc: GlanceDoc | undefined;

  if (parsed.data.target !== undefined) {
    const checked = safeParseTarget(parsed.data.target);
    if (!checked.ok) {
      throw new Error(`invalid target: ${checked.error}`);
    }
    const targetObj = checked.value;
    canonicalTarget = formatTarget(targetObj);

    if (targetObj.type === "view") {
      const endpoint = await discoverCockpitEndpoint(api, canonicalTarget, opts);
      const readRes = await api.call(
        actionName(SURFACE_READ_NAME),
        {
          view: targetObj.id,
          ...(targetObj.scope === undefined ? {} : { scope: targetObj.scope }),
          audience: "model",
        },
        callOpts,
      );
      if (isReadResult(readRes) && readRes.state === "ok") glanceDoc = readRes.value;
      payload = payloadFromReadResult(readRes, targetObj.id, canonicalTarget, endpoint, now);
    } else if (opts.canResolve) {
      const resolved = (await api.call(
        actionName(SURFACE_RESOLVE_NAME),
        { target: canonicalTarget, layout: "card" },
        callOpts,
      )) as SurfaceResolveOutput;
      let endpoint = endpointFromWebUrl(resolved.webUrl);
      if (endpoint.url === undefined && opts.canWebEndpoint) {
        endpoint = await discoverCockpitEndpoint(api, canonicalTarget, {
          canResolve: false,
          canWebEndpoint: true,
          ...(opts.signal === undefined ? {} : { signal: opts.signal }),
        });
      }
      const doc = resolved.fallback;
      if (doc !== undefined) glanceDoc = doc;
      payload = {
        schemaVersion: BRIEF_CARD_SCHEMA_VERSION,
        kind: resolved.found ? targetObj.type : "empty",
        title: resolved.screen?.title ?? (targetObj.type === "entity" ? `${targetObj.ref.kind}` : targetObj.id),
        target: resolved.canonical || canonicalTarget,
        asOf: doc?.asOf ?? now,
        scope: doc
          ? {
              kind: doc.scope.kind,
              ...(doc.scope.rootName === undefined ? {} : { rootName: doc.scope.rootName }),
              ...(doc.scope.branch === undefined ? {} : { branch: doc.scope.branch }),
              ...(doc.scope.session === undefined ? {} : { session: doc.scope.session }),
              ...(doc.scope.run === undefined ? {} : { run: doc.scope.run }),
              ...(doc.scope.reason === undefined ? {} : { reason: doc.scope.reason }),
            }
          : { kind: "global" },
        sections: doc ? glanceToBriefSections(doc, endpoint.origin) : [],
        ...(endpoint.url === undefined ? {} : { cockpitUrl: endpoint.url }),
        openCommand: resolved.openCommand ?? `niwa open '${canonicalTarget}'`,
        ...(resolved.reason === undefined ? {} : { notice: escapeForTerminal(resolved.reason) }),
      };
    } else {
      const endpoint = await discoverCockpitEndpoint(api, canonicalTarget, {
        canResolve: false,
        canWebEndpoint: opts.canWebEndpoint,
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
      });
      payload = {
        schemaVersion: BRIEF_CARD_SCHEMA_VERSION,
        kind: targetObj.type,
        title: targetObj.type === "entity" ? targetObj.ref.kind : targetObj.id,
        target: canonicalTarget,
        asOf: now,
        scope: { kind: "global" },
        sections: [],
        ...(endpoint.url === undefined ? {} : { cockpitUrl: endpoint.url }),
        openCommand: `niwa open '${canonicalTarget}'`,
      };
    }
  } else {
    const viewId = parsed.data.view ?? "home";
    canonicalTarget = `niwa://view/${viewId}`;
    const endpoint = await discoverCockpitEndpoint(api, canonicalTarget, opts);
    const readRes = await api.call(
      actionName(SURFACE_READ_NAME),
      { view: viewId, audience: "model" },
      callOpts,
    );
    if (isReadResult(readRes) && readRes.state === "ok") glanceDoc = readRes.value;
    payload = payloadFromReadResult(readRes, viewId, canonicalTarget, endpoint, now);
  }

  const packed = packBriefCardPayload(payload, BRIEF_CARD_MAX_BYTES);
  const text =
    glanceDoc !== undefined && packed.kind === "view"
      ? summarizeCompactGlanceText(glanceDoc, packed)
      : summarizePayloadText(packed);
  return {
    content: [{ type: "text", text }],
    structuredContent: packed as unknown as Record<string, unknown>,
  };
}

function payloadFromReadResult(
  raw: unknown,
  viewId: string,
  canonicalTarget: string,
  endpoint: { readonly origin?: string; readonly url?: string },
  now: number,
): BriefCardPayload {
  if (!isReadResult(raw) || raw.state === "unavailable") {
    const reason =
      isReadResult(raw) && raw.state === "unavailable" && raw.reason
        ? escapeForTerminal(raw.reason)
        : "Surface summary is temporarily unavailable.";
    return {
      schemaVersion: BRIEF_CARD_SCHEMA_VERSION,
      kind: "unavailable",
      title: `Niwa · ${viewId}`,
      view: viewId,
      target: canonicalTarget,
      asOf: now,
      scope: { kind: "empty", reason },
      sections: [],
      ...(endpoint.url === undefined ? {} : { cockpitUrl: endpoint.url }),
      openCommand: `niwa open '${canonicalTarget}'`,
      notice: reason,
    };
  }

  if (raw.state === "unchanged") {
    return {
      schemaVersion: BRIEF_CARD_SCHEMA_VERSION,
      kind: "view",
      title: `Niwa · ${viewId}`,
      view: viewId,
      target: canonicalTarget,
      asOf: now,
      scope: { kind: "global" },
      sections: [],
      ...(endpoint.url === undefined ? {} : { cockpitUrl: endpoint.url }),
      openCommand: `niwa open '${canonicalTarget}'`,
    };
  }

  const doc = raw.value;
  return {
    schemaVersion: BRIEF_CARD_SCHEMA_VERSION,
    kind: "view",
    title: `Niwa · ${escapeForTerminal(doc.view)}`,
    view: doc.view,
    target: canonicalTarget,
    asOf: doc.asOf,
    ...(doc.quiet === true ? { quiet: true } : {}),
    scope: {
      kind: doc.scope.kind,
      ...(doc.scope.rootName === undefined ? {} : { rootName: doc.scope.rootName }),
      ...(doc.scope.branch === undefined ? {} : { branch: doc.scope.branch }),
      ...(doc.scope.session === undefined ? {} : { session: doc.scope.session }),
      ...(doc.scope.run === undefined ? {} : { run: doc.scope.run }),
      ...(doc.scope.reason === undefined ? {} : { reason: doc.scope.reason }),
    },
    sections: glanceToBriefSections(doc, endpoint.origin),
    ...(endpoint.url === undefined ? {} : { cockpitUrl: endpoint.url }),
    openCommand: `niwa open '${canonicalTarget}'`,
  };
}

/** Execute `niwa_glance({})` cleanly for Codex TUI / compact text summaries. */
export async function executeNiwaGlance(
  api: NiwaApi,
  rawArgs: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<CallToolResult> {
  const parsed = NiwaGlanceInput.safeParse(rawArgs);
  if (!parsed.success) {
    throw new Error(`invalid ${NIWA_GLANCE} arguments: no arguments are accepted`);
  }
  const callOpts = signal === undefined ? undefined : { signal };
  const result = await api.call(
    actionName(SURFACE_READ_NAME),
    { placement: "codex.statusline", view: "repo", audience: "model" },
    callOpts,
  );
  if (!isReadResult(result) || result.state !== "ok") {
    return {
      content: [{ type: "text", text: "niwa: unavailable (niwa://view/repo)" }],
    };
  }
  const compact = encodeAgentCompact(result.value);
  return {
    content: [{ type: "text", text: `${compact}\nniwa://view/${result.value.view}` }],
  };
}

/** Read `ui://niwa/statusline/default` and return strictly validated Codex `UiTree` JSON. */
export async function readCodexStatuslineResource(
  api: NiwaApi,
  meta: unknown,
  signal?: AbortSignal,
): Promise<ReadResourceResult> {
  const { scope } = parseCodexStatuslineState(meta);
  const callOpts = signal === undefined ? undefined : { signal };
  let raw: unknown;
  try {
    raw = await api.call(
      actionName(SURFACE_READ_NAME),
      {
        placement: "codex.statusline",
        view: "repo",
        ...(Object.keys(scope).length > 0 ? { scope } : {}),
        audience: "publicLine",
      },
      callOpts,
    );
  } catch (error) {
    // Grant denials MUST be surfaced as errors (never masked as quiet/empty!).
    if (error instanceof HostError && error.denied !== undefined) throw error;
    const fallback = validateUiTree({ type: "text", children: ["niwa: unavailable"] });
    return {
      contents: [
        {
          uri: CODEX_STATUSLINE_URI,
          mimeType: "application/json",
          text: fallback.ok ? fallback.json : "null",
        },
      ],
    };
  }

  let treeJson: string;
  if (isReadResult(raw) && raw.state === "ok") {
    const encoded = encodeGlanceToUiTree(raw.value);
    const validated = validateUiTree(encoded);
    treeJson = validated.ok ? validated.json : JSON.stringify({ type: "text", children: ["niwa"] });
  } else {
    const fallback = validateUiTree({ type: "text", children: ["niwa: unavailable"] });
    treeJson = fallback.ok ? fallback.json : "null";
  }

  return {
    contents: [
      {
        uri: CODEX_STATUSLINE_URI,
        mimeType: "application/json",
        text: treeJson,
      },
    ],
  };
}
