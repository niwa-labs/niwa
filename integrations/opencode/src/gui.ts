/**
 * gui.ts — native OpenCode GUI plugin for Niwa (`@niwa-labs/opencode-plugin/gui`).
 *
 * Verified against OpenCode's `@opencode/plugin/gui` (`Panel`, `PanelTab`, `Command`, `Setup`)
 * and `packages/gui-plugins/src/mcp-app/renderer.tsx` (Astra §2.10):
 * - Primary embedded surface in OpenCode GUI is native MCP Apps (`niwa_open` with `mcp_apps`
 *   enabled, rendering the static strictly read-only visual card).
 * - This optional companion GUI plugin provides ONLY:
 *   1. An explicit user command `"Save Niwa link"` (validating canonical `niwa://...` targets via
 *      `validateTargetUriLite` — rejecting arbitrary URLs, JS schemes, or tokens!).
 *   2. A side `Panel` (`region: "side"`, `list`, `render`) showing the user's explicitly saved
 *      Niwa links with copyable `niwa open '<target>'` commands.
 * - Explicitly does NOT fake live counters without a data channel, does NOT embed Cockpit in an
 *   iframe with owner cookies, and does NOT register custom server HTTP routes!
 */

import { loadAdaptersLite } from "./deps.ts";

const { escapeForTerminal, validateTargetUriLite } = await loadAdaptersLite();

export interface SavedNiwaLink {
  readonly id: string;
  readonly target: string;
  readonly label: string;
  readonly savedAt: number;
}

/** Local store for explicitly user-saved Niwa links (zero live polling, zero cookies). */
export class SavedLinksStore {
  private readonly links: SavedNiwaLink[] = [];
  private readonly listeners = new Set<() => void>();

  constructor(initial: readonly SavedNiwaLink[] = []) {
    for (const item of initial) {
      const check = validateTargetUriLite(item.target);
      if (check.ok) {
        this.links.push({
          id: item.id,
          target: check.uri,
          label: escapeForTerminal(item.label || check.uri),
          savedAt: item.savedAt,
        });
      }
    }
  }

  list(): readonly SavedNiwaLink[] {
    return [...this.links];
  }

  /** Save a validated canonical `niwa://...` link explicitly chosen by the user. */
  save(rawTarget: string, label?: string): { readonly ok: true; readonly link: SavedNiwaLink } | { readonly ok: false; readonly error: string } {
    const check = validateTargetUriLite(rawTarget);
    if (!check.ok) return { ok: false, error: check.error };
    const existingIdx = this.links.findIndex((entry) => entry.target === check.uri);
    const cleanLabel = escapeForTerminal(label && label.trim().length > 0 ? label : check.uri);
    const link: SavedNiwaLink = {
      id: existingIdx >= 0 ? this.links[existingIdx]!.id : `link-${String(Date.now())}-${String(this.links.length)}`,
      target: check.uri,
      label: cleanLabel,
      savedAt: Date.now(),
    };
    if (existingIdx >= 0) {
      this.links[existingIdx] = link;
    } else {
      this.links.unshift(link);
    }
    this.notify();
    return { ok: true, link };
  }

  remove(targetOrId: string): boolean {
    const idx = this.links.findIndex((entry) => entry.id === targetOrId || entry.target === targetOrId);
    if (idx < 0) return false;
    this.links.splice(idx, 1);
    this.notify();
    return true;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private notify(): void {
    for (const fn of this.listeners) fn();
  }
}

/** Structural subset of OpenCode's GUI plugin setup context (`@opencode/plugin/gui`). */
export interface OpenCodeGuiContext {
  readonly id: string;
  readonly add: (registry: unknown, entry: unknown) => (() => void) | void;
  readonly registries?: {
    readonly Command?: unknown;
    readonly Panel?: unknown;
  };
  readonly layout?: {
    open?(tabKey: string, session?: unknown, opts?: { readonly tab?: "select" }): void;
  };
  readonly sessions?: {
    current?(): unknown;
  };
  readonly promptLink?: () => Promise<{ readonly target: string; readonly label?: string } | undefined>;
}

export interface OpenCodeGuiPlugin {
  readonly setup: (ctx: OpenCodeGuiContext) => (() => void) | void;
}

export interface NiwaGuiPanelView {
  readonly kind: "niwa-saved-links";
  readonly readOnly: true;
  readonly mcpAppsNote: string;
  readonly links: readonly {
    readonly id: string;
    readonly label: string;
    readonly target: string;
    readonly openCommand: string;
  }[];
}

/** Build the OpenCode GUI plugin registering `"Save Niwa link"` and the saved-links `Panel.render`. */
export function createNiwaGuiPlugin(store: SavedLinksStore = new SavedLinksStore()): OpenCodeGuiPlugin & { readonly store: SavedLinksStore } {
  return {
    store,
    setup(ctx) {
      const cleanups: Array<() => void> = [];
      const CommandRegistry = ctx.registries?.Command ?? "Command";
      const PanelRegistry = ctx.registries?.Panel ?? "Panel";

      const tabId = "saved-links";
      const tabObj = {
        id: tabId,
        title: "Niwa Links",
        closable: "hover" as const,
      };

      const cmdDispose = ctx.add(CommandRegistry, {
        id: "save-link",
        title: "Save Niwa link",
        description: "Save a canonical niwa:// link to the Niwa side panel",
        section: "navigation",
        run: async (input?: string) => {
          if (typeof input === "string" && input.trim().length > 0) {
            store.save(input.trim());
          } else if (ctx.promptLink) {
            const picked = await ctx.promptLink();
            if (picked) store.save(picked.target, picked.label);
          }
          const session = ctx.sessions?.current?.();
          ctx.layout?.open?.(`${ctx.id}:${tabId}`, session, { tab: "select" });
        },
      });
      if (typeof cmdDispose === "function") cleanups.push(cmdDispose);

      const panelDispose = ctx.add(PanelRegistry, {
        id: "saved-links",
        region: "side",
        width: "narrow",
        list: (input: { readonly open: readonly string[] }) =>
          input.open.includes(tabId) || store.list().length > 0 ? [tabObj] : [],
        render: (): NiwaGuiPanelView => ({
          kind: "niwa-saved-links",
          readOnly: true,
          mcpAppsNote:
            "For live visual snapshots, call `niwa_open` via MCP Apps (strictly read-only card). Saved links below do not embed Cockpit cookies or poll live counters.",
          links: store.list().map((entry) => ({
            id: entry.id,
            label: entry.label,
            target: entry.target,
            openCommand: `niwa open '${entry.target}'`,
          })),
        }),
      });
      if (typeof panelDispose === "function") cleanups.push(panelDispose);

      return () => {
        for (const fn of cleanups.splice(0)) fn();
      };
    },
  };
}

export default createNiwaGuiPlugin();
