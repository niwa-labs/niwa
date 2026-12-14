/**
 * tui.ts — native OpenCode TUI plugin for Niwa (`@niwa-labs/opencode-plugin/tui`).
 *
 * Verified against OpenCode's `@opencode/plugin/tui` context contract (`SlotMap`, `Page`,
 * `Keymap`, `Toast`, `Attention`, `Cleanup`):
 * - Uses ONE authorized `@niwa-labs/client/lite` client per plugin instance.
 * - Never implicitly reads owner credentials when running against a remote OpenCode server
 *   (`options.remote === true` or unavailable local socket degrades to copyable `niwa open` + MCP).
 * - Claims `prompt.footer.status` (compact line; tolerates optional `sessionID` and `mode`),
 *   `sidebar.content` (project + decision queue), and `/niwa` route (lists, selection, web link).
 * - Emits deduplicated urgent toast/attention notices ONLY on transitions into `"urgent"`.
 * - Aborts in-flight reads on session switches and disposes all sockets, timers, and slots cleanly.
 */

import { existsSync } from "node:fs";

import type { LiteClient } from "../../../packages/client/src/lite.ts";
import type { GlanceDoc, Item, Stamp } from "../../../packages/surface/src/contract.ts";
import { loadAdaptersLite, loadClientLite } from "./deps.ts";

/** Structural subset of OpenCode's TUI plugin context (avoids coupling to OpenCode internals). */
export interface OpenCodeTuiContext {
  readonly options: Readonly<Record<string, unknown>>;
  readonly location?: { readonly directory?: string };
  readonly data?: {
    readonly session?: {
      get?(sessionID: string): { readonly directory?: string; readonly title?: string } | undefined;
    };
  };
  readonly attention?: {
    notify(options: { readonly title?: string; readonly message: string }): Promise<unknown>;
  };
  readonly keymap?: {
    layer(factory: () => {
      readonly commands?: readonly {
        readonly id?: string;
        readonly title?: string;
        readonly description?: string;
        readonly palette?: true;
        readonly slash?: { readonly name: string; readonly aliases?: string[]; readonly arguments?: true };
        readonly run: (input?: string) => void | Promise<void>;
      }[];
    }): void;
  };
  readonly ui: {
    readonly toast?: {
      show(options: {
        readonly title?: string;
        readonly message: string;
        readonly variant?: "info" | "success" | "warning" | "error";
        readonly duration?: number;
        readonly sessionID?: string;
      }): void;
    };
    readonly router: {
      register(page: {
        readonly name: string;
        readonly render: (input: { readonly data?: Record<string, unknown> }) => unknown;
      }): () => void;
      navigate(destination: { readonly type: "plugin"; readonly name: string; readonly data?: Record<string, unknown> }): void;
    };
    readonly slot: (claim: {
      readonly append: "prompt.footer.status" | "sidebar.content";
      readonly render: (input: {
        readonly sessionID?: string;
        readonly mode?: "normal" | "shell";
        readonly showDetails?: boolean;
      }) => unknown;
    }) => () => void;
  };
}

export type OpenCodeTuiCleanup = () => Promise<void> | void;

export interface OpenCodeTuiPlugin {
  readonly id: string;
  readonly setup: (ctx: OpenCodeTuiContext) => Promise<OpenCodeTuiCleanup> | OpenCodeTuiCleanup;
}

export interface NiwaTuiPluginOptions {
  readonly home?: string;
  readonly token?: string;
  readonly remote?: boolean;
  readonly refreshMs?: number;
  readonly view?: string;
  readonly connect?: (opts: { home: string; id: string; token?: string; timeoutMs?: number }) => Promise<LiteClient>;
}

/** Snapshot view rendered by slots and `/niwa` route. */
export interface NiwaTuiSnapshot {
  readonly connected: boolean;
  readonly offlineHint?: string;
  readonly footerLine: string;
  readonly sidebarLines: readonly string[];
  readonly doc?: GlanceDoc;
  readonly webOrigin?: string;
  readonly selectedTarget?: string;
}

export interface NiwaTuiController {
  readonly state: () => NiwaTuiSnapshot;
  readonly refresh: (sessionID?: string) => Promise<NiwaTuiSnapshot>;
  readonly selectTarget: (targetUri: string) => void;
  readonly openUrlFor: (targetUri?: string) => string;
  readonly dispose: () => Promise<void>;
}

const adaptersLite = await loadAdaptersLite();
const clientLite = await loadClientLite();

const {
  buildCockpitUrl,
  discoverWebEndpointLite,
  escapeForTerminal,
  fetchGlanceLite,
  formatGlanceSingleLine,
  formatMeasure,
  formatTargetSimple,
  readWebEndpointFileLite,
} = adaptersLite;
const { connectLite, homeOfLite, socketPathLite, tokenOfLite } = clientLite;

function resolveOptions(
  defaults: NiwaTuiPluginOptions | undefined,
  ctxOptions: Readonly<Record<string, unknown>>,
): {
  readonly home: string;
  readonly token?: string;
  readonly remote: boolean;
  readonly refreshMs: number;
  readonly view: string;
} {
  const home =
    typeof ctxOptions["home"] === "string" && ctxOptions["home"].trim().length > 0
      ? ctxOptions["home"].trim()
      : (defaults?.home ?? homeOfLite([], process.env));
  const remote = ctxOptions["remote"] === true || defaults?.remote === true;
  const explicitToken =
    typeof ctxOptions["token"] === "string" && ctxOptions["token"].trim().length > 0
      ? ctxOptions["token"].trim()
      : defaults?.token;
  // Never implicitly read owner.token when running against a remote OpenCode server.
  const token = explicitToken ?? (remote ? undefined : tokenOfLite(home, process.env));
  const rawRefresh = typeof ctxOptions["refreshMs"] === "number" ? ctxOptions["refreshMs"] : defaults?.refreshMs;
  const refreshMs = rawRefresh !== undefined && Number.isFinite(rawRefresh) && rawRefresh >= 500 ? rawRefresh : 3_000;
  const view =
    typeof ctxOptions["view"] === "string" && ctxOptions["view"].trim().length > 0
      ? ctxOptions["view"].trim()
      : (defaults?.view ?? "repo");
  return { home, token, remote, refreshMs, view };
}

function buildSidebarLines(doc: GlanceDoc, webOrigin: string | undefined): string[] {
  const lines: string[] = [];
  const scopeTitle =
    doc.scope.kind === "project" && doc.scope.rootName
      ? escapeForTerminal(doc.scope.branch ? `${doc.scope.rootName}/${doc.scope.branch}` : doc.scope.rootName)
      : doc.scope.kind;
  lines.push(`◈ Niwa · ${scopeTitle}`);
  let shown = 0;
  for (const section of doc.sections) {
    if (section.status === "unavailable" && section.items.length === 0) {
      lines.push(`${escapeForTerminal(section.title ?? section.id)}: unavailable`);
      continue;
    }
    for (const item of section.items) {
      const m = item.measures[0] !== undefined ? ` (${escapeForTerminal(formatMeasure(item.measures[0]))})` : "";
      lines.push(`• ${escapeForTerminal(item.short || item.title)}${m}`);
      shown += 1;
      if (shown >= 8) break;
    }
    if (shown >= 8) break;
  }
  if (shown === 0) {
    lines.push("No active items in scope.");
  }
  if (webOrigin) {
    lines.push(`Cockpit: ${webOrigin}`);
  } else {
    lines.push("Open: niwa open 'niwa://view/repo'");
  }
  return lines;
}

/** Create a standalone testable controller backing the OpenCode TUI plugin. */
export function createNiwaTuiController(
  ctx: OpenCodeTuiContext,
  opts?: NiwaTuiPluginOptions,
): NiwaTuiController {
  const resolved = resolveOptions(opts, ctx.options ?? {});
  const connector = opts?.connect ?? connectLite;

  let client: LiteClient | undefined;
  let connecting: Promise<LiteClient | undefined> | undefined;
  let activeAbort: AbortController | undefined;
  let lastSessionId: string | undefined;
  let lastStamp: Stamp | undefined;
  let disposed = false;
  const alertedUrgentKeys = new Set<string>();

  let current: NiwaTuiSnapshot = {
    connected: false,
    offlineHint: "niwa open 'niwa://view/repo'",
    footerLine: "",
    sidebarLines: ["◈ Niwa offline · run `niwa open 'niwa://view/repo'` or use MCP"],
  };

  const ensureClient = async (): Promise<LiteClient | undefined> => {
    if (disposed) return undefined;
    if (resolved.remote) return undefined;
    if (client !== undefined) return client;
    if (connecting !== undefined) return connecting;
    if (opts?.connect === undefined && !existsSync(socketPathLite(resolved.home))) {
      return undefined;
    }
    connecting = connector({
      home: resolved.home,
      id: "opencode-tui",
      ...(resolved.token === undefined ? {} : { token: resolved.token }),
      timeoutMs: 2_000,
    })
      .then((opened) => {
        if (disposed) {
          void opened.close().catch(() => undefined);
          return undefined;
        }
        client = opened;
        return opened;
      })
      .catch(() => undefined)
      .finally(() => {
        connecting = undefined;
      });
    return connecting;
  };

  const notifyNewUrgent = (doc: GlanceDoc, sessionID?: string): void => {
    const nextUrgent = new Set<string>();
    const newlyUrgent: Item[] = [];
    for (const sec of doc.sections) {
      for (const item of sec.items) {
        if (item.severity !== "urgent") continue;
        const key = item.decisionKey ?? item.id;
        nextUrgent.add(key);
        if (!alertedUrgentKeys.has(key)) {
          newlyUrgent.push(item);
        }
      }
    }
    // Clear keys that are no longer urgent so a future re-escalation notifies cleanly.
    for (const key of [...alertedUrgentKeys]) {
      if (!nextUrgent.has(key)) alertedUrgentKeys.delete(key);
    }
    if (newlyUrgent.length === 0) return;
    for (const item of newlyUrgent) {
      alertedUrgentKeys.add(item.decisionKey ?? item.id);
    }
    const first = newlyUrgent[0]!;
    const title = "Niwa urgent";
    const message =
      newlyUrgent.length === 1
        ? escapeForTerminal(first.title || first.short)
        : `${escapeForTerminal(first.title || first.short)} (+${String(newlyUrgent.length - 1)} more)`;
    ctx.ui.toast?.show({
      title,
      message,
      variant: "warning",
      ...(sessionID === undefined ? {} : { sessionID }),
    });
    void ctx.attention?.notify({ title, message }).catch(() => undefined);
  };

  const refresh = async (sessionID?: string): Promise<NiwaTuiSnapshot> => {
    if (disposed) return current;
    if (sessionID !== lastSessionId) {
      // Cancel in-flight reads from the previous session immediately.
      activeAbort?.abort();
      activeAbort = undefined;
      lastSessionId = sessionID;
      lastStamp = undefined;
    }

    const api = await ensureClient();
    if (api === undefined) {
      current = {
        connected: false,
        offlineHint: "niwa open 'niwa://view/repo'",
        footerLine: "",
        sidebarLines: ["◈ Niwa unavailable · use `niwa open 'niwa://view/repo'` or MCP"],
      };
      return current;
    }

    activeAbort?.abort();
    const abort = new AbortController();
    activeAbort = abort;

    const sessionDir = sessionID !== undefined ? ctx.data?.session?.get?.(sessionID)?.directory : undefined;
    const cwd = sessionDir ?? ctx.location?.directory;
    const scope = cwd ? { cwd } : undefined;

    try {
      const readRes = await fetchGlanceLite(api, {
        placement: "opencode.sidebar",
        view: resolved.view,
        scope,
        audience: "publicLine",
        ifStamp: lastStamp,
        timeoutMs: 2_000,
      });
      if (abort.signal.aborted || disposed) return current;

      if (readRes.state === "unchanged") {
        lastStamp = readRes.stamp;
        return current;
      }
      if (readRes.state === "ok") {
        lastStamp = readRes.stamp;
        const doc = readRes.value;
        const webEp = (await discoverWebEndpointLite(resolved.home, api, { timeoutMs: 1_000 })) ?? readWebEndpointFileLite(resolved.home);
        if (abort.signal.aborted || disposed) return current;
        notifyNewUrgent(doc, sessionID);
        current = {
          connected: true,
          footerLine: formatGlanceSingleLine(doc, { format: "plain", width: 80, includeScope: false }),
          sidebarLines: buildSidebarLines(doc, webEp?.origin),
          doc,
          ...(webEp?.origin === undefined ? {} : { webOrigin: webEp.origin }),
          ...(current.selectedTarget === undefined ? {} : { selectedTarget: current.selectedTarget }),
        };
        return current;
      }
      current = {
        ...current,
        connected: true,
        footerLine: "niwa: unavailable",
      };
      return current;
    } catch {
      if (abort.signal.aborted || disposed) return current;
      const failed = client;
      client = undefined;
      await failed?.close().catch(() => undefined);
      current = {
        connected: false,
        offlineHint: "niwa open 'niwa://view/repo'",
        footerLine: "",
        sidebarLines: ["◈ Niwa disconnected · run `niwa open 'niwa://view/repo'`"],
      };
      return current;
    }
  };

  return {
    state: () => current,
    refresh,
    selectTarget: (targetUri: string) => {
      current = { ...current, selectedTarget: targetUri };
    },
    openUrlFor: (targetUri?: string) => {
      const uri = targetUri ?? current.selectedTarget ?? `niwa://view/${resolved.view}`;
      if (current.webOrigin) {
        return buildCockpitUrl(current.webOrigin, uri) ?? uri;
      }
      return `niwa open '${uri}'`;
    },
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      activeAbort?.abort();
      activeAbort = undefined;
      const openClient = client;
      client = undefined;
      await openClient?.close().catch(() => undefined);
    },
  };
}

/** Build the native OpenCode TUI plugin definition for Niwa. */
export function createNiwaTuiPlugin(opts?: NiwaTuiPluginOptions): OpenCodeTuiPlugin {
  return {
    id: "niwa",
    setup: (ctx) => {
      const controller = createNiwaTuiController(ctx, opts);
      const refreshMs =
        typeof ctx.options?.["refreshMs"] === "number" && ctx.options["refreshMs"] >= 500
          ? ctx.options["refreshMs"]
          : (opts?.refreshMs ?? 3_000);

      let latestSessionId: string | undefined;
      void controller.refresh(undefined);
      const timer = setInterval(() => {
        void controller.refresh(latestSessionId);
      }, refreshMs);
      timer.unref?.();

      const releaseFooter = ctx.ui.slot({
        append: "prompt.footer.status",
        render: (input) => {
          if (input.sessionID !== latestSessionId) {
            latestSessionId = input.sessionID;
            void controller.refresh(input.sessionID);
          }
          if (input.mode === "shell") return null;
          const snap = controller.state();
          return snap.footerLine ? { type: "text", text: snap.footerLine } : null;
        },
      });

      const releaseSidebar = ctx.ui.slot({
        append: "sidebar.content",
        render: (input) => {
          if (input.sessionID !== latestSessionId) {
            latestSessionId = input.sessionID;
            void controller.refresh(input.sessionID);
          }
          const snap = controller.state();
          return { type: "list", lines: snap.sidebarLines };
        },
      });

      const releaseRoute = ctx.ui.router.register({
        name: "niwa",
        render: () => {
          const snap = controller.state();
          const items = (snap.doc?.sections ?? []).flatMap((sec) =>
            sec.items.map((item) => ({
              id: item.id,
              title: escapeForTerminal(item.title || item.short),
              severity: item.severity,
              target: formatTargetSimple(item.open),
              openUrl: controller.openUrlFor(formatTargetSimple(item.open)),
            })),
          );
          return {
            type: "niwa-route",
            connected: snap.connected,
            items,
            openUrl: controller.openUrlFor(),
            offlineHint: snap.offlineHint,
          };
        },
      });

      ctx.keymap?.layer(() => ({
        commands: [
          {
            id: "niwa.open",
            title: "Open Niwa",
            description: "Open the Niwa workspace view in OpenCode TUI",
            palette: true,
            slash: { name: "niwa" },
            run: () => {
              void controller.refresh(latestSessionId);
              ctx.ui.router.navigate({ type: "plugin", name: "niwa" });
            },
          },
        ],
      }));

      return async () => {
        clearInterval(timer);
        releaseFooter();
        releaseSidebar();
        releaseRoute();
        await controller.dispose();
      };
    },
  };
}

export default createNiwaTuiPlugin();
