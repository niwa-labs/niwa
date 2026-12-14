// Verification tests for shipped harness & shell integrations under `integrations/`
// and the native `@niwa-labs/opencode-plugin` TUI & GUI modules.

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { LiteClient } from "../../packages/client/src/lite.ts";
import type { GlanceDoc } from "../../packages/surface/src/contract.ts";

import { generateMcpbManifest } from "../mcpb/generate.ts";
import {
  SavedLinksStore,
  createNiwaGuiPlugin,
  createNiwaTuiPlugin,
  type NiwaGuiPanelView,
  type OpenCodeTuiContext,
} from "../opencode/src/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");

function readJson(relPath: string): Record<string, unknown> {
  const full = resolve(REPO_ROOT, relPath);
  expect(existsSync(full), `missing ${relPath}`).toBe(true);
  return JSON.parse(readFileSync(full, "utf8")) as Record<string, unknown>;
}

describe("shipped integration manifests and snippets", () => {
  test("AGY, Claude, Codex, MCPB, OpenCode, and shell integration files are valid and consistent", () => {
    const agyPlugin = readJson("integrations/agy/plugin.json");
    expect(agyPlugin["name"]).toBe("niwa");
    const agyMcp = readJson("integrations/agy/mcp.json");
    expect(agyMcp["mcpServers"]).toMatchObject({ niwa: { command: "niwa", args: ["mcp", "--profile", "gui"] } });
    expect(existsSync(resolve(REPO_ROOT, "integrations/agy/skills/niwa-surface/SKILL.md"))).toBe(true);

    const claudePlugin = readJson("integrations/claude/.claude-plugin/plugin.json");
    expect(claudePlugin["name"]).toBe("niwa");
    const claudeMcp = readJson("integrations/claude/.mcp.json");
    expect(claudeMcp["mcpServers"]).toMatchObject({ niwa: { command: "niwa", args: ["mcp"] } });
    const claudeHooks = readJson("integrations/claude/hooks/hooks.json");
    expect(claudeHooks["hooks"]).toHaveProperty("SessionStart");
    expect(claudeHooks["hooks"]).toHaveProperty("UserPromptSubmit");

    const codexPlugin = readJson("integrations/codex/plugin.json");
    expect(codexPlugin["mcp_servers"]).toMatchObject({ niwa: { command: "niwa", args: ["mcp", "--profile", "codex"] } });
    const codexToml = readFileSync(resolve(REPO_ROOT, "integrations/codex/config.toml"), "utf8");
    expect(codexToml).toContain("[mcp_servers.niwa]");
    expect(codexToml).toContain('args = ["mcp", "--profile", "codex"]');

    const mcpbManifest = readJson("integrations/mcpb/manifest.json");
    expect(mcpbManifest).toEqual(generateMcpbManifest());

    const opencodePkg = readJson("integrations/opencode/package.json");
    expect(opencodePkg["name"]).toBe("@niwa-labs/opencode-plugin");

    const tmuxConf = readFileSync(resolve(REPO_ROOT, "integrations/shell/tmux.conf"), "utf8");
    expect(tmuxConf).toContain("niwa statusline tmux");
    expect(tmuxConf).toContain("niwa tui repo --here --compact");

    const zsh = readFileSync(resolve(REPO_ROOT, "integrations/shell/niwa.zsh"), "utf8");
    expect(zsh).toContain("niwa statusline zsh");
    const zshCode = zsh
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    expect(zshCode).not.toMatch(/\beval\b/);

    const starship = readFileSync(resolve(REPO_ROOT, "integrations/shell/starship.toml"), "utf8");
    expect(starship).toContain("niwa statusline starship");
  });
});

describe("@niwa-labs/opencode-plugin TUI & GUI", () => {
  function sampleDoc(severity: "notice" | "urgent"): GlanceDoc {
    return {
      view: "repo",
      audience: "publicLine",
      scope: { kind: "project", root: "r-1", rootName: "demo", branch: "main" },
      asOf: 1_700_000_000_000,
      sections: [
        {
          id: "decisions",
          title: "Decisions",
          status: "fresh",
          total: 1,
          items: [
            {
              id: "req-1",
              subject: { kind: "request", id: "req-1" },
              decisionKey: "request:req-1",
              severity,
              short: "Approve release",
              title: "Approve release",
              origin: "system",
              measures: [],
              open: { type: "entity", ref: { kind: "request", id: "req-1" } },
              commands: [],
            },
          ],
        },
      ],
    };
  }

  test("TUI plugin opens one LiteClient, claims footer/sidebar/route, deduplicates urgent toasts, and cleans up", async () => {
    let connects = 0;
    let closed = 0;
    let currentSeverity: "notice" | "urgent" = "notice";
    const toasts: Array<{ title?: string; message: string }> = [];
    const released: string[] = [];
    const slots = new Map<string, (input: Record<string, unknown>) => unknown>();
    let routeRender: ((input: { data?: Record<string, unknown> }) => unknown) | undefined;

    const fakeClient: LiteClient = {
      async call<O>(action: string): Promise<O> {
        if (action === "surface.read") {
          return {
            state: "ok",
            value: sampleDoc(currentSeverity),
            stamp: { epoch: "e1", policy: "p1", rev: currentSeverity },
          } as unknown as O;
        }
        return { available: false } as unknown as O;
      },
      describe: (async () => ({ actions: [], types: [] })) as LiteClient["describe"],
      subscribe: async () => () => {},
      close: async () => {
        closed += 1;
      },
    };

    const ctx: OpenCodeTuiContext = {
      options: { home: "/tmp/fake-home", refreshMs: 60_000 },
      location: { directory: "/tmp/demo" },
      ui: {
        toast: { show: (opts) => toasts.push({ title: opts.title, message: opts.message }) },
        router: {
          register: (page) => {
            routeRender = page.render;
            return () => released.push(`route:${page.name}`);
          },
          navigate: () => {},
        },
        slot: (claim) => {
          slots.set(claim.append, claim.render as (input: Record<string, unknown>) => unknown);
          return () => released.push(`slot:${claim.append}`);
        },
      },
    };

    const plugin = createNiwaTuiPlugin({
      connect: async () => {
        connects += 1;
        return fakeClient;
      },
    });

    const cleanup = await plugin.setup(ctx);
    await new Promise((r) => setTimeout(r, 25));

    // Only one LiteClient opened; notice does not trigger urgent toast.
    expect(connects).toBe(1);
    expect(toasts).toHaveLength(0);

    // Footer renders in normal mode and hides in shell mode.
    const footerRender = slots.get("prompt.footer.status")!;
    expect(footerRender({ mode: "normal" })).toMatchObject({ type: "text" });
    expect(footerRender({ mode: "shell" })).toBeNull();

    // Escalate to urgent and switch session -> triggers toast ONCE (deduplicated!).
    currentSeverity = "urgent";
    footerRender({ mode: "normal", sessionID: "oc-sess-2" });
    await new Promise((r) => setTimeout(r, 25));
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.message).toContain("Approve release");

    // Second render with same session / urgent key does NOT duplicate toast.
    footerRender({ mode: "normal", sessionID: "oc-sess-2" });
    await new Promise((r) => setTimeout(r, 25));
    expect(toasts).toHaveLength(1);

    // `/niwa` route exposes items and safe `niwa open` command.
    const routeView = routeRender!({}) as { connected: boolean; items: Array<{ target: string }> };
    expect(routeView.connected).toBe(true);
    expect(routeView.items[0]?.target).toBe("niwa://entity/request/req-1");

    // Cleanup closes client and unregisters all slots & route.
    await cleanup();
    expect(closed).toBe(1);
    expect(released.sort()).toEqual(["route:niwa", "slot:prompt.footer.status", "slot:sidebar.content"]);
  });

  test("TUI plugin in remote mode never connects to local socket and degrades to copyable command", async () => {
    let connects = 0;
    let sidebarRender: ((input: Record<string, unknown>) => unknown) | undefined;
    const ctx: OpenCodeTuiContext = {
      options: { remote: true },
      ui: {
        router: { register: () => () => {}, navigate: () => {} },
        slot: (claim) => {
          if (claim.append === "sidebar.content") {
            sidebarRender = claim.render as (input: Record<string, unknown>) => unknown;
          }
          return () => {};
        },
      },
    };
    const plugin = createNiwaTuiPlugin({
      connect: async () => {
        connects += 1;
        throw new Error("should not connect in remote mode");
      },
    });
    const cleanup = await plugin.setup(ctx);
    await new Promise((r) => setTimeout(r, 20));
    expect(connects).toBe(0);
    const rendered = sidebarRender!({}) as { lines: string[] };
    expect(rendered.lines.join("\n")).toContain("niwa open");
    await cleanup();
  });

  test("GUI plugin validates canonical niwa:// links and renders read-only saved links without fake counters or cookies", () => {
    const store = new SavedLinksStore();
    expect(store.save("javascript:alert(1)").ok).toBe(false);
    expect(store.save("http://127.0.0.1:4321/login?secret=abc").ok).toBe(false);
    expect(store.save("niwa://entity/session/s-41?token=leak").ok).toBe(false);

    const saved = store.save("niwa://entity/session/s-41", "Session 41");
    expect(saved.ok).toBe(true);

    const registered: Array<{ registry: unknown; entry: Record<string, unknown> }> = [];
    const plugin = createNiwaGuiPlugin(store);
    const dispose = plugin.setup({
      id: "niwa",
      add: (registry, entry) => {
        registered.push({ registry, entry: entry as Record<string, unknown> });
      },
    });

    const panel = registered.find((r) => r.registry === "Panel")?.entry as {
      region: string;
      list: (input: { open: readonly string[] }) => unknown[];
      render: () => NiwaGuiPanelView;
    };
    expect(panel.region).toBe("side");
    expect(panel.list({ open: [] })).toHaveLength(1);
    const view = panel.render();
    expect(view.readOnly).toBe(true);
    expect(view.links).toHaveLength(1);
    expect(view.links[0]?.target).toBe("niwa://entity/session/s-41");
    expect(view.links[0]?.openCommand).toBe("niwa open 'niwa://entity/session/s-41'");
    dispose?.();
  });
});
