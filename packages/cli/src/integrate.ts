/**
 * integrate.ts — `niwa integrate <claude|codex|agy|opencode|shell|mcpb> [--print|--install|--check|--uninstall]`.
 *
 * Non-destructive integration installer, checker, and snippet printer for coding harnesses and
 * terminal shells:
 * - NEVER overwrites a user's existing Claude Code `statusLine` blindly: detects conflicts and
 *   guides the user to `--wrap '<existing command>'`.
 * - Uses explicit fenced `# >>> niwa >>>` ... `# <<< niwa <<<` blocks for text configs
 *   (`codex` TOML, `tmux`, `zsh`, `starship`) so `--uninstall` cleanly removes only Niwa lines.
 * - Generates valid Claude Desktop `.mcpb` manifests (`niwa mcp --profile gui`).
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { niwaSvg } from "@niwa-labs/surface/encoders";
import type { CliResult } from "./index.ts";

export const INTEGRATE_USAGE =
  "niwa integrate <claude|codex|agy|opencode|shell|mcpb> [--print|--install|--check|--uninstall] [--project [<dir>]] [--shell tmux|zsh|starship] [--wrap '<cmd>'] [--out <path>]";

export type IntegrateTarget = "claude" | "codex" | "agy" | "opencode" | "shell" | "mcpb";
export type IntegrateAction = "print" | "install" | "check" | "uninstall";
export type ShellKind = "tmux" | "zsh" | "starship";

export interface IntegrateContext {
  readonly home: string;
  readonly cwd: string;
  readonly niwaHome?: string;
}

const VALID_TARGETS = new Set<IntegrateTarget>(["claude", "codex", "agy", "opencode", "shell", "mcpb"]);
const VALID_SHELLS = new Set<ShellKind>(["tmux", "zsh", "starship"]);

const FENCE_START = "# >>> niwa >>>";
const FENCE_END = "# <<< niwa <<<";

function singleQuoteShell(cmd: string): string {
  return `'${cmd.replaceAll("'", "'\\''")}'`;
}

/** Build the Claude Code statusLine command string, optionally wrapping an existing command. */
export function claudeStatuslineCommand(wrap?: string): string {
  if (wrap === undefined || wrap.trim().length === 0) return "niwa statusline claude";
  return `niwa statusline claude --wrap ${singleQuoteShell(wrap.trim())}`;
}

/** Generate a valid Claude Desktop `.mcpb` manifest object. */
export function buildMcpbManifest(opts?: { readonly niwaHome?: string }): Record<string, unknown> {
  const args = opts?.niwaHome
    ? ["--home", opts.niwaHome, "mcp", "--profile", "gui"]
    : ["mcp", "--profile", "gui"];
  return {
    manifest_version: "0.3",
    icon: "niwa.svg",
    name: "niwa",
    display_name: "Niwa",
    version: "0.9.0",
    description: "Connect Claude Desktop to your local Niwa agent host with strictly read-only visual briefs.",
    author: { name: "Niwa Labs", url: "https://niwa.sh" },
    license: "MIT",
    server: {
      type: "binary",
      entry_point: "niwa",
      mcp_config: {
        command: "niwa",
        args,
        env: {
          NIWA_MCP_PROFILE: "gui",
        },
      },
    },
    compatibility: {
      claude_desktop: ">=0.10.0",
      platforms: ["darwin", "linux", "win32"],
    },
  };
}

function shellSnippet(kind: ShellKind): string {
  switch (kind) {
    case "tmux":
      return [
        FENCE_START,
        'set -g status-right-length 120',
        'set -ga status-right " #(niwa statusline tmux)"',
        'bind-key N split-window -h -l 38% "niwa tui repo --here --compact"',
        FENCE_END,
      ].join("\n");
    case "zsh":
      return [
        FENCE_START,
        "niwa_prompt_status() {",
        '  RPS1="$(niwa statusline zsh 2>/dev/null)"',
        "}",
        "autoload -Uz add-zsh-hook",
        "add-zsh-hook precmd niwa_prompt_status",
        FENCE_END,
      ].join("\n");
    case "starship":
      return [
        FENCE_START,
        "[custom.niwa]",
        'command = "niwa statusline starship"',
        "when = true",
        'format = "[$output]($style) "',
        'style = "cyan"',
        FENCE_END,
      ].join("\n");
  }
}

function shellConfigPath(home: string, kind: ShellKind): string {
  switch (kind) {
    case "tmux":
      return join(home, ".tmux.conf");
    case "zsh":
      return join(home, ".zshrc");
    case "starship":
      return join(home, ".config", "starship.toml");
  }
}

function codexSnippet(): string {
  return [
    FENCE_START,
    "[mcp_servers.niwa]",
    'command = "niwa"',
    'args = ["mcp", "--profile", "codex"]',
    FENCE_END,
  ].join("\n");
}

function readText(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  return readFileSync(path, "utf8");
}

function extractFencedBlock(text: string): { readonly start: number; readonly end: number; readonly body: string } | undefined {
  const start = text.indexOf(FENCE_START);
  if (start === -1) return undefined;
  const endMarker = text.indexOf(FENCE_END, start);
  if (endMarker === -1) return undefined;
  const end = endMarker + FENCE_END.length;
  return { start, end, body: text.slice(start, end) };
}

function installFencedFile(path: string, block: string, conflictNeedle?: RegExp): CliResult {
  const existing = readText(path);
  if (existing !== undefined) {
    const fenced = extractFencedBlock(existing);
    if (fenced !== undefined) {
      if (fenced.body === block) {
        return { output: `unchanged ${path}`, code: 0 };
      }
      const updated = `${existing.slice(0, fenced.start)}${block}${existing.slice(fenced.end)}`;
      writeFileSync(path, updated, "utf8");
      return { output: `updated ${path}`, code: 0 };
    }
    if (conflictNeedle !== undefined && conflictNeedle.test(existing)) {
      return {
        output: `conflict ${path}: existing unmanaged Niwa configuration found; not overwriting. Remove or merge manually.`,
        code: 1,
      };
    }
    const separator = existing.length === 0 || existing.endsWith("\n") ? "\n" : "\n\n";
    writeFileSync(path, `${existing}${separator}${block}\n`, "utf8");
    return { output: `installed ${path}`, code: 0 };
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${block}\n`, "utf8");
  return { output: `installed ${path}`, code: 0 };
}

function checkFencedFile(path: string, block: string, conflictNeedle?: RegExp): CliResult {
  const existing = readText(path);
  if (existing === undefined) return { output: `absent ${path}`, code: 0 };
  const fenced = extractFencedBlock(existing);
  if (fenced !== undefined) {
    return { output: `${fenced.body === block ? "installed" : "stale"} ${path}`, code: 0 };
  }
  if (conflictNeedle !== undefined && conflictNeedle.test(existing)) {
    return { output: `unmanaged ${path}`, code: 0 };
  }
  return { output: `absent ${path}`, code: 0 };
}

function uninstallFencedFile(path: string): CliResult {
  const existing = readText(path);
  if (existing === undefined) return { output: `absent ${path}`, code: 0 };
  const fenced = extractFencedBlock(existing);
  if (fenced === undefined) return { output: `absent ${path}`, code: 0 };
  const before = existing.slice(0, fenced.start).replace(/\n+$/, "");
  const after = existing.slice(fenced.end).replace(/^\n+/, "");
  const next = [before, after].filter((part) => part.length > 0).join("\n\n");
  writeFileSync(path, next.length > 0 ? `${next}\n` : "", "utf8");
  return { output: `removed ${path}`, code: 0 };
}

function isNiwaClaudeStatusline(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return obj["type"] === "command" && typeof obj["command"] === "string" && obj["command"].trim().startsWith("niwa statusline claude");
}

function existingClaudeStatuslineCommand(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  return typeof obj["command"] === "string" ? obj["command"] : undefined;
}

function runClaudeIntegration(
  action: IntegrateAction,
  context: IntegrateContext,
  opts: { readonly project?: string; readonly wrap?: string },
): CliResult {
  const settingsPath =
    opts.project !== undefined
      ? join(opts.project, ".claude", "settings.json")
      : join(context.home, ".claude", "settings.json");
  const command = claudeStatuslineCommand(opts.wrap);
  const desired = { type: "command", command };

  if (action === "print") {
    return {
      output: [
        `# Claude Code settings (${settingsPath}):`,
        JSON.stringify({ statusLine: desired }, null, 2),
        "",
        "# Optional MCP server (.mcp.json):",
        JSON.stringify({ mcpServers: { niwa: { command: "niwa", args: ["mcp"] } } }, null, 2),
        "",
        "# Optional SessionStart hook (hooks/hooks.json; promptSubmit stays off unless enabled in host.ts):",
        JSON.stringify(
          {
            hooks: {
              SessionStart: [{ matcher: "*", hooks: [{ type: "command", command: "niwa hook claude session-start" }] }],
            },
          },
          null,
          2,
        ),
      ].join("\n"),
      code: 0,
    };
  }

  let current: Record<string, unknown> = {};
  const raw = readText(settingsPath);
  if (raw !== undefined) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { output: `error: ${settingsPath} is not a JSON object`, code: 1 };
      }
      current = parsed as Record<string, unknown>;
    } catch {
      return { output: `error: ${settingsPath} is not valid JSON`, code: 1 };
    }
  }

  const existingStatusLine = current["statusLine"];

  if (action === "check") {
    if (existingStatusLine === undefined) return { output: `absent ${settingsPath}`, code: 0 };
    if (isNiwaClaudeStatusline(existingStatusLine)) {
      const currentCmd = existingClaudeStatuslineCommand(existingStatusLine);
      return { output: `${currentCmd === command ? "installed" : "configured"} ${settingsPath} (${currentCmd ?? ""})`, code: 0 };
    }
    const otherCmd = existingClaudeStatuslineCommand(existingStatusLine);
    const wrapHint = otherCmd ? ` — run \`niwa integrate claude --install --wrap ${singleQuoteShell(otherCmd)}\` to preserve it` : "";
    return { output: `conflict ${settingsPath}: existing non-Niwa statusLine present${wrapHint}`, code: 1 };
  }

  if (action === "install") {
    if (existingStatusLine !== undefined && !isNiwaClaudeStatusline(existingStatusLine)) {
      const otherCmd = existingClaudeStatuslineCommand(existingStatusLine);
      if (opts.wrap === undefined) {
        const hint = otherCmd
          ? ` Pass \`--wrap ${singleQuoteShell(otherCmd)}\` to chain it without losing your existing statusLine.`
          : " Refusing to overwrite your existing statusLine.";
        return {
          output: `conflict ${settingsPath}: an existing statusLine is already configured.${hint}`,
          code: 1,
        };
      }
    }
    if (isNiwaClaudeStatusline(existingStatusLine) && existingClaudeStatuslineCommand(existingStatusLine) === command) {
      return { output: `unchanged ${settingsPath}`, code: 0 };
    }
    mkdirSync(dirname(settingsPath), { recursive: true });
    const next = { ...current, statusLine: desired };
    writeFileSync(settingsPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    return { output: `installed ${settingsPath}`, code: 0 };
  }

  // uninstall
  if (existingStatusLine === undefined) return { output: `absent ${settingsPath}`, code: 0 };
  if (!isNiwaClaudeStatusline(existingStatusLine)) {
    return { output: `skipped ${settingsPath}: statusLine is not managed by Niwa`, code: 1 };
  }
  const rest = { ...current };
  delete rest["statusLine"];
  writeFileSync(settingsPath, `${JSON.stringify(rest, null, 2)}\n`, "utf8");
  return { output: `removed ${settingsPath}`, code: 0 };
}

function runJsonServerIntegration(
  action: IntegrateAction,
  configPath: string,
  sectionKey: string,
  entryKey: string,
  entryValue: Record<string, unknown>,
  printHeading: string,
  extraNotes: readonly string[] = [],
): CliResult {
  if (action === "print") {
    const body = [
      `# ${printHeading} (${configPath}):`,
      JSON.stringify({ [sectionKey]: { [entryKey]: entryValue } }, null, 2),
      ...extraNotes,
    ];
    return { output: body.join("\n"), code: 0 };
  }

  let current: Record<string, unknown> = {};
  const raw = readText(configPath);
  if (raw !== undefined) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { output: `error: ${configPath} is not a JSON object`, code: 1 };
      }
      current = parsed as Record<string, unknown>;
    } catch {
      return { output: `error: ${configPath} is not valid JSON`, code: 1 };
    }
  }

  const sectionRaw = current[sectionKey];
  const section =
    sectionRaw !== null && typeof sectionRaw === "object" && !Array.isArray(sectionRaw)
      ? ({ ...(sectionRaw as Record<string, unknown>) })
      : {};
  const existing = section[entryKey];

  if (action === "check") {
    if (existing === undefined) return { output: `absent ${configPath}`, code: 0 };
    const same = JSON.stringify(existing) === JSON.stringify(entryValue);
    return { output: `${same ? "installed" : "configured"} ${configPath}`, code: 0 };
  }

  if (action === "install") {
    if (existing !== undefined && JSON.stringify(existing) === JSON.stringify(entryValue)) {
      return { output: `unchanged ${configPath}`, code: 0 };
    }
    section[entryKey] = entryValue;
    const next = { ...current, [sectionKey]: section };
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    return { output: `installed ${configPath}`, code: 0 };
  }

  if (existing === undefined) return { output: `absent ${configPath}`, code: 0 };
  delete section[entryKey];
  const next = { ...current, [sectionKey]: section };
  writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return { output: `removed ${configPath}`, code: 0 };
}

/** Run `niwa integrate <target> [--print|--install|--check|--uninstall] ...`. */
export function runIntegrate(args: readonly string[], context: IntegrateContext): CliResult {
  const [rawTarget, ...rest] = args;
  if (rawTarget === undefined || !VALID_TARGETS.has(rawTarget as IntegrateTarget)) {
    return {
      output: `expected integration target (${[...VALID_TARGETS].join(" | ")}); usage: ${INTEGRATE_USAGE}`,
      code: 2,
    };
  }
  const target = rawTarget as IntegrateTarget;

  let action: IntegrateAction = "print";
  let actionSet = false;
  let project: string | undefined;
  let shell: ShellKind | undefined;
  let wrap: string | undefined;
  let outPath: string | undefined;

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--print" || arg === "--install" || arg === "--check" || arg === "--uninstall") {
      if (actionSet) {
        return { output: `pass at most one of --print, --install, --check, --uninstall; usage: ${INTEGRATE_USAGE}`, code: 2 };
      }
      action = arg.slice(2) as IntegrateAction;
      actionSet = true;
    } else if (arg === "--project") {
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        project = resolve(context.cwd, next);
        i += 1;
      } else {
        project = context.cwd;
      }
    } else if (arg === "--shell" || arg.startsWith("--shell=")) {
      const val = arg === "--shell" ? rest[++i] : arg.slice("--shell=".length);
      if (val === undefined || !VALID_SHELLS.has(val as ShellKind)) {
        return { output: `--shell must be tmux, zsh, or starship; usage: ${INTEGRATE_USAGE}`, code: 2 };
      }
      shell = val as ShellKind;
    } else if (arg === "--wrap" || arg.startsWith("--wrap=")) {
      const val = arg === "--wrap" ? rest[++i] : arg.slice("--wrap=".length);
      if (val === undefined || val.trim().length === 0) {
        return { output: "--wrap needs an existing statusLine command string", code: 2 };
      }
      wrap = val;
    } else if (arg === "--out" || arg.startsWith("--out=")) {
      const val = arg === "--out" ? rest[++i] : arg.slice("--out=".length);
      if (val === undefined || val.trim().length === 0) {
        return { output: "--out needs a file or directory path", code: 2 };
      }
      outPath = resolve(context.cwd, val);
    } else {
      return { output: `unexpected argument "${arg}"; usage: ${INTEGRATE_USAGE}`, code: 2 };
    }
  }

  switch (target) {
    case "claude":
      return runClaudeIntegration(action, context, { project, wrap });

    case "codex": {
      const codexPath =
        project !== undefined
          ? join(project, ".codex", "config.toml")
          : join(context.home, ".codex", "config.toml");
      const block = codexSnippet();
      if (action === "print") {
        return {
          output: [
            `# Codex MCP config (${codexPath}):`,
            block,
            "",
            "# In Codex TUI, run /statusline and select Niwa.",
          ].join("\n"),
          code: 0,
        };
      }
      if (action === "check") return checkFencedFile(codexPath, block, /^\[mcp_servers\.niwa\]/m);
      if (action === "install") return installFencedFile(codexPath, block, /^\[mcp_servers\.niwa\]/m);
      return uninstallFencedFile(codexPath);
    }

    case "agy": {
      const agyPath =
        project !== undefined
          ? join(project, ".antigravity", "mcp.json")
          : join(context.home, ".gemini", "antigravity", "mcp_config.json");
      return runJsonServerIntegration(
        action,
        agyPath,
        "mcpServers",
        "niwa",
        { command: "niwa", args: ["mcp", "--profile", "gui"] },
        "Antigravity MCP config",
        [
          "",
          "# Companion terminal workspace alongside AGY CLI:",
          "#   niwa tui repo --here --compact",
          "# Live activity progress status line (default 78 columns, safe for powerline exec):",
          "#   niwa statusline agy",
        ],
      );
    }

    case "opencode": {
      const ocPath =
        project !== undefined
          ? join(project, "opencode.json")
          : join(context.home, ".config", "opencode", "opencode.json");
      return runJsonServerIntegration(
        action,
        ocPath,
        "mcp",
        "niwa",
        { type: "local", command: ["niwa", "mcp", "--profile", "gui"], enabled: true },
        "OpenCode config",
        [
          "",
          "# Optional native TUI/GUI plugin (add to plugin array in opencode.json):",
          '#   "plugin": ["@niwa-labs/opencode-plugin"]',
        ],
      );
    }

    case "shell": {
      const targets: ShellKind[] = shell !== undefined ? [shell] : ["tmux", "zsh", "starship"];
      if (action === "print") {
        return {
          output: targets
            .map((kind) => `# ${kind} (${shellConfigPath(context.home, kind)}):\n${shellSnippet(kind)}`)
            .join("\n\n"),
          code: 0,
        };
      }
      if (shell === undefined) {
        return { output: `niwa integrate shell --${action} requires --shell tmux|zsh|starship`, code: 2 };
      }
      const path = shellConfigPath(context.home, shell);
      const block = shellSnippet(shell);
      if (action === "check") return checkFencedFile(path, block);
      if (action === "install") return installFencedFile(path, block);
      return uninstallFencedFile(path);
    }

    case "mcpb": {
      const manifest = buildMcpbManifest({ niwaHome: context.niwaHome });
      const text = `${JSON.stringify(manifest, null, 2)}\n`;
      if (action === "print") return { output: text.trimEnd(), code: 0 };
      const targetPath = outPath ?? join(context.cwd, "niwa.mcpb.manifest.json");
      const icon = join(dirname(targetPath), "niwa.svg");
      const svg = niwaSvg() + "\n";
      if (action === "check") {
        const existing = readText(targetPath);
        if (existing === undefined) return { output: `absent ${targetPath}`, code: 0 };
        return { output: `${existing === text && readText(icon) === svg ? "installed" : "stale"} ${targetPath}`, code: 0 };
      }
      if (action === "install") {
        mkdirSync(dirname(targetPath), { recursive: true });
        if (resolve(icon) === resolve(targetPath) || (existsSync(icon) && readText(icon) !== svg)) {
          return { output: `icon conflict ${icon}`, code: 1 };
        }
        if (!existsSync(icon)) writeFileSync(icon, svg, { flag: "wx" });
        writeFileSync(targetPath, text, "utf8");
        return { output: `installed ${targetPath}`, code: 0 };
      }
      if (!existsSync(targetPath)) return { output: `absent ${targetPath}`, code: 0 };
      rmSync(targetPath);
      return { output: `removed ${targetPath}`, code: 0 };
    }
  }
}
