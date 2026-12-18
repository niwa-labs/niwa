/**
 * help.ts — concise, progressive CLI help built from the host's live description.
 *
 * Top-level `niwa` / `niwa help` shows the built-in CLI commands first, followed by either a
 * compact domain directory (on full hosts) or the host's public actions (on minimal hosts).
 * Internal actions and generated dynamic families (`flow.*`, `session.start.*`) stay out of
 * default listings, while `niwa help <domain>`, `niwa help <action>`, `niwa <action> --help`,
 * and `niwa help --all` inspect details on demand without truncation.
 */

import { isFlowAction, isGeneratedAction, isHarnessStartAction, isInternalAction } from "@niwa-labs/core";
import type {
  JsonSchema,
  PartialActionDescription,
  PartialDescription,
  PluginDescription,
} from "@niwa-labs/core";
import { AGENT_USAGE } from "./agent.ts";
import { INSERT_USAGE } from "./insert.ts";
import { INTEGRATE_USAGE } from "./integrate.ts";
import { LOG_USAGE } from "./log.ts";
import { SKILL_USAGE } from "./skill/command.ts";
import { UPDATE_USAGE } from "./update/command.ts";
import { WAIT_USAGE } from "./wait.ts";

/** Maximum public non-generated actions shown inline in top-level help before switching to domains. */
export const INLINE_ACTIONS_LIMIT = 25;

/** Core CLI commands shown at the top of `niwa` / `niwa help` (both online and offline). */
const CORE_COMMANDS: readonly { readonly command: string; readonly summary: string }[] = [
  { command: "status", summary: "Host status and loaded plugins" },
  { command: "stop", summary: "Stop the running host gracefully" },
  { command: "serve [-d] <file>", summary: "Run a host from a composition (-d in background)" },
  { command: "glance [view]", summary: "Compact read-only snapshot (auto agent/human; plain, ansi, json, md, tmux, zsh)" },
  { command: "progress", summary: "Critical-path progress tree (--human | --agent)" },
  { command: "tui [view]", summary: "Interactive terminal workspace for Niwa" },
  { command: "open <target>", summary: "Open a niwa:// target in Cockpit or print its address" },
  { command: "statusline <kind>", summary: "Fast single-line status for claude, tmux, zsh, starship, or agy" },
  { command: "hook <adapter> <event>", summary: "Harness hook adapter (claude, codex, agy, opencode)" },
  { command: "integrate <target>", summary: "Print, install, check, or remove harness & shell integrations" },
  { command: "web [--port N]", summary: "Start web Cockpit and print login link" },
  { command: "mcp [--catalog MODE]", summary: "Serve MCP over stdio (auto | search | direct; --profile)" },
  { command: "log [-n N] [-f] [filters]", summary: "Read or follow journal records" },
  { command: "wait <id...> [options]", summary: "Wait for a session, swarm mission, workflow run, or request" },
  { command: "agent attach [<agent>]", summary: "Attach current native session to an agent" },
  { command: "skill [list|install|...]", summary: "View or install shipped agent skills" },
  { command: "update [options]", summary: "Update Niwa CLI and installed home plugins from npm" },
  { command: "help [<domain|action>]", summary: "Browse domains, actions, or flags (--all for all)" },
];

/** Detailed help text for built-in CLI commands (works offline). */
const BUILTIN_HELP: Readonly<Record<string, string>> = {
  status: [
    "usage: niwa status [--plugin <name>] [--detail summary|full] [--limit N] [--cursor C] [--agent | --human]",
    "",
    "Show whether the host is up, its PID, home, journal sequence, and loaded plugins.",
    "Auto-detects compact agent output when piped or inside an agent environment.",
  ].join("\n"),
  stop: [
    "usage: niwa stop",
    "",
    "Stop the running host gracefully and wait until it releases the journal.",
  ].join("\n"),
  serve: [
    "usage: niwa serve [-d] <composition.ts>",
    "",
    "Run a host from a TypeScript composition file that exports plugins.",
    "",
    "Options:",
    "  -d    Start detached in the background and print pid, home, and log path",
  ].join("\n"),
  web: [
    "usage: niwa web [--port N]",
    "",
    "Start the web Cockpit for the running host and print its address and login link.",
    "",
    "Options:",
    "  --port <0-65535>    HTTP port to listen on (random free port when omitted)",
  ].join("\n"),
  mcp: [
    "usage: niwa mcp [--catalog auto|search|direct] [--profile text|gui|codex|all] [--allow-blocking]",
    "",
    "Serve the host's actions as an MCP server over stdio.",
    "Blocking wait actions are hidden by default; use CLI `niwa wait` for waiting or opt in with --allow-blocking.",
    "",
    "Options:",
    "  --catalog <auto|search|direct>   Catalog exposure mode (env: NIWA_MCP_CATALOG, default: auto)",
    "  --profile <text|gui|codex|all>   Surface profile (env: NIWA_MCP_PROFILE, default: text)",
    "  --allow-blocking                 Expose blocking wait actions on MCP (env: NIWA_MCP_ALLOW_BLOCKING, default: off)",
    "",
    "Environment:",
    "  NIWA_VISIBLE        Comma-separated allowlist of visible action names",
    "  NIWA_SESSION_MARK   Session mark for live submit_answer schemas",
  ].join("\n"),
  glance: [
    "usage: niwa glance [view] [--here | --global | --cwd <path>] [--agent | --human] [-f plain|ansi|json|md|tmux|zsh|starship|agent|human] [--width N] [--watch] [--explain]",
    "",
    "Read a compiled surface glance snapshot within your authorized scope.",
    "Defaults to compact agent output when piped or inside an agent environment, and rich human output on an interactive TTY.",
    "",
    "Options:",
    "  --here              Scope to the current working directory",
    "  --global            Scope across all accessible projects",
    "  --cwd <path>        Scope to an explicit working directory",
    "  --agent             Force compact agent output (zero ASCII art/bars)",
    "  --human             Force rich human output",
    "  -f, --format <fmt>  Output format: plain, ansi, json, md, tmux, zsh, starship, agent, human",
    "  --width <N>         Maximum terminal column width",
    "  --watch             Stream updates until interrupted (never prompts for input)",
    "  --explain           Explain applied rules, scope, freshness, and visible counts",
  ].join("\n"),
  progress: [
    "usage: niwa progress [--here | --global | --cwd <path>] [--agent | --human] [-f plain|ansi|json|md|agent|human] [--width N] [--watch] [--explain]",
    "",
    "Read the unified critical-path progress tree for active swarms, workflows, plans, and sessions.",
    "Defaults to compact agent output when piped or inside an agent environment, and ASCII progress tree on an interactive TTY.",
    "",
    "Options:",
    "  --here              Scope to the current working directory",
    "  --global            Scope across all accessible projects",
    "  --cwd <path>        Scope to an explicit working directory",
    "  --agent             Force compact agent output (zero ASCII bars or box-drawing)",
    "  --human             Force human-readable ASCII progress tree",
    "  -f, --format <fmt>  Output format: plain, ansi, json, md, agent, human",
    "  --width <N>         Maximum terminal column width",
    "  --watch             Stream live updates (interactive human TTY only)",
    "  --explain           Explain applied rules, scope, freshness, and visible counts",
  ].join("\n"),
  tui: [
    "usage: niwa tui [view] [--here | --session <id>] [--compact]",
    "",
    "Launch Niwa's standalone interactive terminal client.",
    "",
    "Options:",
    "  --here              Scope to the current working directory",
    "  --session <id>      Focus a specific Niwa session",
    "  --compact           Compact companion pane layout (ideal beside a coding CLI)",
  ].join("\n"),
  statusline: [
    "usage: niwa statusline <claude|tmux|zsh|starship|agy> [--wrap '<cmd>'] [--width N] [--view <name>] [--focus <id>] [--mission <id>] [--here] [--global] [--ascii] [--color] [--multiline] [--row <summary|active|session>]",
    "",
    "Render one fast, escaped status line for a harness or shell prompt.",
    "Exits 0 with empty (or wrapped) output when the host is offline or times out.",
    "",
    "agy renders live activity progress across runs, missions, plans, and sessions",
    "(default view: progress, default scope: global).",
    "  --multiline     Render the adaptive 0-2 line agy layout (wrapped output stays line-for-line above it)",
    "  --row <row>     Emit one standalone agy row: summary, active, or session",
    "  --focus <id>    Focus one activity id, including nested workflow/session ids",
    "  --mission <id>  Alias of --focus for a Swarm mission id",
    "  --here          Scope to the current working directory instead of global",
    "  --ascii         Use an ASCII [####--] bar instead of Unicode blocks",
    "  --color         Emit SGR ANSI styling (also enabled by FORCE_COLOR)",
  ].join("\n"),
  open: [
    "usage: niwa open <target> [--pane] [--print]",
    "",
    "Resolve a canonical niwa:// target and open it in local Cockpit (or print its URL/URI).",
    "",
    "Options:",
    "  --pane              Request narrow companion pane mode (?mode=pane)",
    "  --print             Print the resolved URL or niwa:// URI without launching a browser",
  ].join("\n"),
  hook: [
    "usage: niwa hook <claude|codex|agy|opencode> <session-start|prompt-submit>",
    "",
    "Run a read-only harness hook adapter (always exits 0 with valid JSON on offline/error).",
  ].join("\n"),
  integrate: [
    `usage: ${INTEGRATE_USAGE}`,
    "",
    "Print, install, check, or remove Niwa integrations for coding harnesses and shells.",
    "Never overwrites an existing Claude Code statusLine without an explicit --wrap command.",
  ].join("\n"),
  log: [
    `usage: ${LOG_USAGE}`,
    "",
    "Read or follow journal records (hides high-frequency noise unless --all is passed).",
    "",
    "Options:",
    "  -n <N>              Show the last N matching records (default 20)",
    "  -f                  Follow new commits until interrupted, --limit, or --wait-ms",
    "  --run/--session/--request/--task <ID>  Filter by subject entity",
    "  --type <pattern>    Filter by record type or prefix.* (repeatable)",
    "  --actor <A>         Filter by actor",
    "  --stream <S>        Filter by journal stream",
    "  --grep <TEXT>       Substring filter on record data",
    "  --since/--until <SEQ|10m>  Start/end journal seq or relative duration",
    "  --limit <N>         Stop after N records when following",
    "  --wait-ms <N>       Idle timeout in ms when following",
    "  --all               Include high-frequency activity and bookkeeping records",
    "  --json              Emit one JSON record per line",
  ].join("\n"),
  wait: [
    `usage: ${WAIT_USAGE}`,
    "",
    "Wait for one or more Niwa entities and return as soon as the first wakes.",
    "When multiple ids are given, waiters run concurrently and remaining waits cancel on first wakeup.",
    "",
    "Target ID prefixes:",
    "  s-...               Session (calls session.turn-wait; wakes early on open input requests)",
    "  m_...               Swarm mission (waits for new events from current head or --cursor)",
    "  run-...             Workflow run (calls workflow.wait until finished or paused)",
    "  req-...             Request (waits until status leaves \"open\")",
    "",
    "Options:",
    "  -t, --timeout <dur> Timeout as seconds (30, 0) or suffixed duration (500ms, 30s, 5m, 1h)",
    "                      Default: 600s (10 minutes). Use 0 for an instant non-blocking check.",
    "  --cursor <N>        Swarm board cursor (since) for m_... targets (default: current head)",
    "  --channel <name>    Swarm channel filter for m_... targets (e.g. main, *)",
    "  --ignore-requests   Do not wake early on open session.reverse requests for s-... targets",
    "  --json              Output structured JSON ({ target, kind, status, summary, data, elapsedMs })",
    "",
    "Examples:",
    "  niwa wait s-3fa9c2 --timeout 5m",
    "  niwa wait m_abc123 --cursor 12 --channel main",
    "  niwa wait s-3fa9c2 m_abc123 run-9a1b2c --json",
  ].join("\n"),
  agent: [
    `usage: ${AGENT_USAGE}`,
    "",
    "Attach the native coding session this command runs in to a persistent agent and print its briefing.",
    "",
    "See `niwa help agents` for persistent agent actions.",
  ].join("\n"),
  skill: [
    `usage: ${SKILL_USAGE}`,
    "",
    "Print, list, install, check, or uninstall shipped Niwa skills for coding harnesses.",
    "",
    "Subcommands:",
    "  (none) / <name>     Print the base `niwa` skill or a named companion skill",
    "  list                List shipped skills and mark enabled host plugins",
    "  install             Install enabled (or --skill) skills for --harness <kind|all>",
    "  status              Show installed skill files and their state",
    "  uninstall           Remove installed skill files for --harness <kind|all>",
  ].join("\n"),
  insert: [
    `usage: ${INSERT_USAGE}`,
    "",
    "Report a harness insert event from JSON on stdin.",
  ].join("\n"),
  update: [
    `usage: ${UPDATE_USAGE}`,
    "",
    "Check for and install newer versions of the Niwa CLI and managed @niwa-labs/niwa-*",
    "plugins declared in the Niwa home workspace (<home>/package.json).",
    "",
    "Options:",
    "  --check, --dry-run       Check the registry and show the update plan without changing files",
    "  -y, --yes                Apply updates without interactive confirmation",
    "  --tag <tag>              npm dist-tag to track (default: latest)",
    "  --only <scope>           Limit scope: all, cli, home, core, or plugins (default: all)",
    "  --registry <url>         Override the npm registry URL",
    "  --restart                Gracefully restart the running host after updating (refuses when workflows run unless --force)",
    "  --force                  Reinstall current versions or restart even with active workflows",
    "  --composition <file>     Composition file used with --restart (default: <home>/host.ts)",
    "  --json                   Output structured JSON",
  ].join("\n"),
  help: [
    "usage: niwa help [<domain|action|command> | --all]",
    "",
    "Browse built-in commands, plugin domains, actions, and exact action flags.",
    "",
    "Examples:",
    "  niwa help                  Show commands and domains",
    "  niwa help sessions         List actions in the sessions domain",
    "  niwa help session.start    Show flags and schema for one action",
    "  niwa session.start --help  Same as `niwa help session.start`",
    "  niwa help --all            List all public actions grouped by domain",
  ].join("\n"),
};

/** Return static offline help for a built-in CLI command name, if any. */
export function builtinHelp(name: string): string | undefined {
  return BUILTIN_HELP[name.toLowerCase()];
}

function isBooleanOnlySchema(schema: unknown): boolean {
  return typeLabel(schema) === "boolean";
}

function camelCaseFlag(flag: string): string {
  return flag.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

/**
 * Whether `args` asks for `--help` / `-h` as a flag (not as the value of another flag).
 *
 * When `action` declares an explicit `help` field in its input schema, `--help` is left to the action.
 */
export function wantsHelp(args: readonly string[], action?: PartialActionDescription): boolean {
  const properties = (action?.input as { properties?: Record<string, unknown> } | undefined)?.properties;
  if (properties !== undefined && Object.hasOwn(properties, "help")) return false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") return true;
    if (arg === "--") return false;
    if (arg === "--json") {
      index += 1;
      continue;
    }
    if (arg.startsWith("--") && !arg.includes("=")) {
      const next = args[index + 1];
      if (properties !== undefined) {
        if ((arg === "--allow" || arg === "--only") && Object.hasOwn(properties, "box")) {
          index += 1;
          continue;
        }
        const raw = arg.slice(2);
        const key = Object.hasOwn(properties, raw) ? raw : camelCaseFlag(raw);
        if (Object.hasOwn(properties, key)) {
          if (isBooleanOnlySchema(properties[key])) {
            if (next === "true" || next === "false") index += 1;
          } else {
            index += 1;
          }
          continue;
        }
      }
      if (next !== undefined && !next.startsWith("-")) {
        index += 1;
      }
    } else if (arg === "-n") {
      index += 1;
    }
  }
  return false;
}

/** Normalize whitespace for single-line descriptions without losing text. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Public, non-generated actions sorted alphabetically by name. */
export function publicCliActions(description: PartialDescription): PartialActionDescription[] {
  return description.actions
    .filter((entry) => !isInternalAction(entry) && !isGeneratedAction(String(entry.name)))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Group public actions by owning plugin name (sorted alphabetically). */
function groupByDomain(
  actions: readonly PartialActionDescription[],
  plugins: readonly PluginDescription[] | undefined,
): Array<{
  readonly name: string;
  readonly summary?: string;
  readonly skill?: string;
  readonly actions: PartialActionDescription[];
}> {
  const meta = new Map<string, PluginDescription>();
  for (const plugin of plugins ?? []) {
    meta.set(String(plugin.name), plugin);
  }
  const byPlugin = new Map<string, PartialActionDescription[]>();
  for (const entry of actions) {
    const domain = entry.plugin === undefined ? "other" : String(entry.plugin);
    const list = byPlugin.get(domain);
    if (list === undefined) byPlugin.set(domain, [entry]);
    else list.push(entry);
  }
  return [...byPlugin.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, domainActions]) => {
      const info = meta.get(name);
      return {
        name,
        ...(info?.summary === undefined || info.summary.trim() === "" ? {} : { summary: oneLine(info.summary) }),
        ...(info?.skill === undefined || info.skill.trim() === "" ? {} : { skill: info.skill.trim() }),
        actions: domainActions,
      };
    });
}

function renderActionRows(actions: readonly PartialActionDescription[], indent = "  "): string[] {
  const width = actions.reduce((max, entry) => Math.max(max, String(entry.name).length), 0);
  return actions.map((entry) => `${indent}${String(entry.name).padEnd(width)}  ${oneLine(entry.description)}`);
}

/** Concise top-level CLI usage (online or offline). */
export function renderOverview(description?: PartialDescription): string {
  const cmdWidth = CORE_COMMANDS.reduce((max, entry) => Math.max(max, entry.command.length), 0);
  const lines: string[] = [
    "usage: niwa [--home <dir>] [--json] <command> [--field value ...]",
    "",
    "Commands:",
    ...CORE_COMMANDS.map((entry) => `  ${entry.command.padEnd(cmdWidth)}  ${entry.summary}`),
    "",
  ];

  if (description === undefined) {
    lines.push("No host answers at this home, so host actions are not listed.");
  } else {
    const actions = publicCliActions(description);
    if (actions.length === 0) {
      lines.push("No public actions are declared by this host.");
    } else if (actions.length <= INLINE_ACTIONS_LIMIT) {
      lines.push("Actions (run `niwa help <action>` for flags):");
      lines.push(...renderActionRows(actions));
    } else {
      const domains = groupByDomain(actions, description.plugins);
      const nameWidth = domains.reduce((max, d) => Math.max(max, d.name.length), 0);
      const countWidth = domains.reduce((max, d) => Math.max(max, `(${String(d.actions.length)})`.length), 0);
      lines.push(
        `Domains (${String(actions.length)} actions; \`niwa help <domain>\` for actions, \`niwa help <action>\` for flags):`,
      );
      for (const domain of domains) {
        const count = `(${String(domain.actions.length)})`.padStart(countWidth);
        const tail = domain.summary === undefined ? "" : `  ${domain.summary}`;
        lines.push(`  ${domain.name.padEnd(nameWidth)}  ${count}${tail}`);
      }
    }
  }

  lines.push(
    "",
    "Home:  --home, else NIWA_HOME, else ~/.niwa.",
    "Input: --field value or --json '{...}' (or -) after command; --json before command for JSON output.",
    "Help:  niwa help <domain|action|command>  |  niwa <command> --help  |  niwa help --all",
  );
  return lines.join("\n");
}

/** Human-readable compact type label for one JSON Schema property. */
function typeLabel(schema: unknown): string {
  if (schema === null || typeof schema !== "object") return "any";
  const obj = schema as {
    type?: unknown;
    enum?: unknown;
    const?: unknown;
    anyOf?: unknown;
    oneOf?: unknown;
  };
  if (Array.isArray(obj.enum) && obj.enum.length > 0 && obj.enum.length <= 5) {
    const primitives = obj.enum.every(
      (item) => typeof item === "string" || typeof item === "number" || typeof item === "boolean",
    );
    if (primitives) {
      const joined = obj.enum.map(String).join("|");
      if (joined.length <= 36) return joined;
    }
  }
  if (obj.const !== undefined) {
    return obj.const === null ? "null" : String(obj.const);
  }
  if (typeof obj.type === "string") return obj.type;
  if (Array.isArray(obj.type)) {
    const list = obj.type.filter((item): item is string => typeof item === "string");
    if (list.length > 0) return list.join("|");
  }
  const branches = [obj.anyOf, obj.oneOf].flatMap((entry) => (Array.isArray(entry) ? entry : []));
  if (branches.length > 0) {
    const labels = [...new Set(branches.map(typeLabel).filter((item) => item !== ""))];
    if (labels.length > 0) {
      const joined = labels.join("|");
      return joined.length <= 36 ? joined : "any";
    }
  }
  return "any";
}

function fieldDescription(schema: unknown): string | undefined {
  if (schema === null || typeof schema !== "object") return undefined;
  const raw = (schema as { description?: unknown }).description;
  if (typeof raw !== "string") return undefined;
  const cleaned = oneLine(raw);
  return cleaned.length === 0 ? undefined : cleaned;
}

/** Detailed help for one action, showing all input flags, types, descriptions, and metadata. */
export function renderActionHelp(action: PartialActionDescription, displayName?: string): string {
  const command = displayName ?? String(action.name);
  const schema = (action.input ?? {}) as JsonSchema & {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  const properties = schema.properties ?? {};
  const required = new Set(schema.required ?? []);
  const entries = Object.entries(properties);

  const lines: string[] = [
    `usage: niwa ${command}${entries.length > 0 ? " [options]" : ""}`,
    "",
    oneLine(action.description),
  ];

  const rows: Array<{ readonly flag: string; readonly detail: string }> = entries.map(([name, fieldSchema]) => {
    const label = typeLabel(fieldSchema);
    const flag = label === "boolean" ? `--${name} [boolean]` : `--${name} <${label}>`;
    const desc = fieldDescription(fieldSchema);
    const reqTag = required.has(name) ? "(required)" : "";
    const detail = [reqTag, desc ?? ""].filter((part) => part.length > 0).join(" ");
    return { flag, detail };
  });
  rows.push({ flag: "--json <json|->", detail: "Pass full input as JSON (or - for stdin)" });

  const flagWidth = rows.reduce((max, row) => Math.max(max, row.flag.length), 0);
  lines.push("", "Options:");
  for (const row of rows) {
    lines.push(row.detail.length > 0 ? `  ${row.flag.padEnd(flagWidth)}  ${row.detail}` : `  ${row.flag}`);
  }

  if (Object.hasOwn(properties, "box")) {
    lines.push(
      "",
      "Sandbox: --allow <item> adds to the host default; --only <item> replaces it",
      "         (profile, project, toolchains, read:<path>, write:<path>, net:<host>).",
    );
  }

  const metaParts = [`Effect: ${action.effect}`, `Recovery: ${action.recovery}`];
  if (action.plugin !== undefined) metaParts.push(`Domain: ${String(action.plugin)}`);
  if (isInternalAction(action)) metaParts.push("Internal: yes");
  lines.push("", metaParts.join("  "));
  return lines.join("\n");
}

/** Render all public non-generated actions grouped by domain (`niwa help --all`). */
export function renderAllActions(description: PartialDescription): string {
  const actions = publicCliActions(description);
  if (actions.length === 0) return "No public actions are declared by this host.";
  const domains = groupByDomain(actions, description.plugins);
  const blocks: string[] = [];
  for (const domain of domains) {
    const skillTag = domain.skill === undefined ? "" : ` (skill: ${domain.skill})`;
    const header =
      domain.summary === undefined ? `${domain.name}${skillTag}` : `${domain.name} — ${domain.summary}${skillTag}`;
    blocks.push([header, ...renderActionRows(domain.actions)].join("\n"));
  }
  blocks.push("Run `niwa help <action>` for flags.");
  return blocks.join("\n\n");
}

/** Render focused help for `niwa help [args...]` against a host description. */
export function renderHelpTopic(
  description: PartialDescription,
  args: readonly string[],
  aliases: Readonly<Record<string, string>>,
): { readonly ok: true; readonly output: string } | { readonly ok: false; readonly output: string } {
  if (args.length === 0) {
    return { ok: true, output: renderOverview(description) };
  }
  if (args.length === 1 && (args[0] === "--all" || args[0] === "-a")) {
    return { ok: true, output: renderAllActions(description) };
  }
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    return { ok: true, output: BUILTIN_HELP["help"]! };
  }
  if (args.length > 1) {
    return {
      ok: false,
      output: `unexpected argument "${String(args[1])}". Run "niwa help <domain|action|command>".`,
    };
  }

  const topic = args[0]!;
  const lower = topic.toLowerCase();

  // 1. Built-in alias (`status` -> `niwa.host.status`, `stop` -> static stop help).
  const aliased = aliases[lower];
  if (aliased !== undefined) {
    if (lower === "stop") {
      return { ok: true, output: BUILTIN_HELP["stop"]! };
    }
    const target = description.actions.find((entry) => entry.name === aliased);
    if (target !== undefined) {
      return { ok: true, output: renderActionHelp(target, lower) };
    }
  }

  // 2. Exact action match (including explicit lookup of internal or generated actions).
  const exactAction = description.actions.find((entry) => entry.name === topic);
  if (exactAction !== undefined) {
    return { ok: true, output: renderActionHelp(exactAction) };
  }

  // 3. Built-in CLI command help.
  const builtin = builtinHelp(lower);
  if (builtin !== undefined) {
    return { ok: true, output: builtin };
  }

  const publicActions = publicCliActions(description);
  const domains = groupByDomain(publicActions, description.plugins);

  // 4. Exact plugin/domain match.
  const domain = domains.find((entry) => entry.name.toLowerCase() === lower);
  if (domain !== undefined) {
    const skillTag = domain.skill === undefined ? "" : ` (skill: ${domain.skill})`;
    const header =
      domain.summary === undefined ? `${domain.name}${skillTag}` : `${domain.name} — ${domain.summary}${skillTag}`;
    return {
      ok: true,
      output: [header, "", ...renderActionRows(domain.actions), "", "Run `niwa help <action>` for flags."].join("\n"),
    };
  }

  // 5. Explicit generated family prefix (`flow.` or `session.start.`) when requested directly.
  if (isFlowAction(topic) || isHarnessStartAction(topic)) {
    const generated = description.actions
      .filter((entry) => !isInternalAction(entry) && String(entry.name).startsWith(topic))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (generated.length > 0) {
      return {
        ok: true,
        output: [
          `Actions matching "${topic}":`,
          "",
          ...renderActionRows(generated),
          "",
          "Run `niwa help <action>` for flags.",
        ].join("\n"),
      };
    }
  }

  // 6. Prefix match on public actions (e.g. `session`, `forge.pr`, `workflow.`).
  const prefixMatches = publicActions.filter((entry) => {
    const name = String(entry.name).toLowerCase();
    return name.startsWith(lower) || name.startsWith(`${lower}.`);
  });
  if (prefixMatches.length > 0) {
    return {
      ok: true,
      output: [
        `Actions matching "${topic}":`,
        "",
        ...renderActionRows(prefixMatches),
        "",
        "Run `niwa help <action>` for flags.",
      ].join("\n"),
    };
  }

  // 7. Keyword substring match across action names and descriptions.
  const keywordMatches = publicActions.filter(
    (entry) =>
      String(entry.name).toLowerCase().includes(lower) || oneLine(entry.description).toLowerCase().includes(lower),
  );
  if (keywordMatches.length > 0) {
    return {
      ok: true,
      output: [
        `Actions matching "${topic}":`,
        "",
        ...renderActionRows(keywordMatches),
        "",
        "Run `niwa help <action>` for flags.",
      ].join("\n"),
    };
  }

  return {
    ok: false,
    output: `no command, domain, or action matching "${topic}". Run "niwa help" to list domains.`,
  };
}
