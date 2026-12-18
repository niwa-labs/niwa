// Tests for `niwa integrate` across claude, codex, agy, opencode, shell, and mcpb.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildMcpbManifest, claudeStatuslineCommand, runIntegrate } from "../src/integrate.ts";

function makeTempContext() {
  const root = mkdtempSync(join(tmpdir(), "niwa-integrate-"));
  const home = join(root, "home");
  const cwd = join(root, "proj");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return {
    root,
    context: { home, cwd },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe("niwa integrate", () => {
  test("claude never overwrites an existing non-Niwa statusLine blindly and supports --wrap", () => {
    const env = makeTempContext();
    try {
      const settingsPath = join(env.context.home, ".claude", "settings.json");
      mkdirSync(join(env.context.home, ".claude"), { recursive: true });
      const original = { theme: "dark", statusLine: { type: "command", command: "my-custom-statusline" } };
      writeFileSync(settingsPath, `${JSON.stringify(original, null, 2)}\n`);

      // Check reports conflict and recommends --wrap.
      const checked = runIntegrate(["claude", "--check"], env.context);
      expect(checked.code).toBe(1);
      expect(checked.output).toContain("conflict");
      expect(checked.output).toContain("--wrap 'my-custom-statusline'");

      // Install without --wrap MUST refuse and leave settings untouched!
      const refused = runIntegrate(["claude", "--install"], env.context);
      expect(refused.code).toBe(1);
      expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual(original);

      // Install WITH --wrap chains cleanly while preserving other settings keys.
      const wrapped = runIntegrate(["claude", "--install", "--wrap", "my-custom-statusline"], env.context);
      expect(wrapped.code).toBe(0);
      const updated = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
      expect(updated["theme"]).toBe("dark");
      expect(updated["statusLine"]).toEqual({
        type: "command",
        command: claudeStatuslineCommand("my-custom-statusline"),
      });

      // Uninstall removes only statusLine and preserves other keys.
      const removed = runIntegrate(["claude", "--uninstall"], env.context);
      expect(removed.code).toBe(0);
      expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ theme: "dark" });
    } finally {
      env.cleanup();
    }
  });

  test("codex installs, checks, and uninstalls inside fenced markers without clobbering user config", () => {
    const env = makeTempContext();
    try {
      const codexPath = join(env.context.home, ".codex", "config.toml");
      mkdirSync(join(env.context.home, ".codex"), { recursive: true });
      writeFileSync(codexPath, 'model = "gpt-5"\n');

      expect(runIntegrate(["codex", "--install"], env.context).code).toBe(0);
      const text = readFileSync(codexPath, "utf8");
      expect(text).toContain('model = "gpt-5"');
      expect(text).toContain("[mcp_servers.niwa]");
      expect(text).toContain('args = ["mcp", "--profile", "codex"]');

      expect(runIntegrate(["codex", "--check"], env.context).output).toContain("installed");
      expect(runIntegrate(["codex", "--install"], env.context).output).toContain("unchanged");
      expect(runIntegrate(["codex", "--uninstall"], env.context).code).toBe(0);
      expect(readFileSync(codexPath, "utf8").trim()).toBe('model = "gpt-5"');
    } finally {
      env.cleanup();
    }
  });

  test("shell installs and removes tmux, zsh, and starship fenced blocks cleanly", () => {
    const env = makeTempContext();
    try {
      for (const shell of ["tmux", "zsh", "starship"] as const) {
        expect(runIntegrate(["shell", "--shell", shell, "--install"], env.context).code).toBe(0);
        expect(runIntegrate(["shell", "--shell", shell, "--check"], env.context).output).toContain("installed");
        expect(runIntegrate(["shell", "--shell", shell, "--uninstall"], env.context).code).toBe(0);
        expect(runIntegrate(["shell", "--shell", shell, "--check"], env.context).output).toContain("absent");
      }
    } finally {
      env.cleanup();
    }
  });

  test("agy, opencode, and mcpb print, install, check, and uninstall cleanly", () => {
    const env = makeTempContext();
    try {
      expect(runIntegrate(["agy", "--install"], env.context).code).toBe(0);
      expect(runIntegrate(["agy", "--check"], env.context).output).toContain("installed");
      expect(runIntegrate(["agy", "--print"], env.context).output).toContain("niwa statusline agy");
      expect(runIntegrate(["agy", "--uninstall"], env.context).code).toBe(0);

      expect(runIntegrate(["opencode", "--install"], env.context).code).toBe(0);
      expect(runIntegrate(["opencode", "--check"], env.context).output).toContain("installed");
      expect(runIntegrate(["opencode", "--uninstall"], env.context).code).toBe(0);

      const outFile = join(env.context.cwd, "manifest.json");
      expect(runIntegrate(["mcpb", "--install", "--out", outFile], env.context).code).toBe(0);
      expect(existsSync(outFile)).toBe(true);
      expect(JSON.parse(readFileSync(outFile, "utf8"))).toEqual(buildMcpbManifest());
      expect(runIntegrate(["mcpb", "--check", "--out", outFile], env.context).output).toContain("installed");
      expect(runIntegrate(["mcpb", "--uninstall", "--out", outFile], env.context).code).toBe(0);
      expect(existsSync(outFile)).toBe(false);
    } finally {
      env.cleanup();
    }
  });
});
