#!/usr/bin/env bun
// The `niwa` command. Razor-thin lazy dispatcher: top-level imports are strictly `node:*` and
// `@niwa-labs/client/lite` so fast paths (`status`, `stop`, `insert report`, `glance`, `progress`,
// `statusline`, `open`, `hook`, and direct `--json` action calls) execute without loading `zod`,
// `@niwa-labs/cli`, `@niwa-labs/host`, `@niwa-labs/web`, `@niwa-labs/mcp`, `@niwa-labs/tui`,
// `@niwa-labs/surface` runtime engine, or any `@niwa-labs/harness-*` package.
//
// Usage: bun bin/niwa.ts [--home <dir>] [--json] [--agent | --human] <command> [--field value ...]
//
// The home of the host: --home, else NIWA_HOME, else ~/.niwa.
// The output is for a person by default and for a machine under --json. A failure exits
// non-zero, and the exit code says what went wrong.

import { homedir } from "node:os";

import {
  connectLite,
  homeOfLite,
  isHostDownError,
  livingHolderPid,
  readOwnerTokenLite,
  tokenOfLite,
  withWorkingDirectory,
} from "@niwa-labs/client/lite";

const CLI_CLIENT_ID = "cli";
const HOST_DOWN = 3;
const STOP_TIMEOUT = 4;
const STOP_WAIT_MS = 30_000;
const STATUS_ACTION = "niwa.host.status";
const STOP_ACTION = "niwa.host.stop";
const INSERT_REPORT = "insert.report";
const INSERT_USAGE = "usage: niwa insert report   (the event as JSON on stdin)";
const DEFAULT_STATUSLINE_TIMEOUT_MS = 1_500;

interface StatusPluginView {
  readonly name: string;
  readonly version?: string;
  readonly summary?: Readonly<Record<string, number>>;
  readonly summaryAgeMs?: number;
  readonly summaryError?: string;
}

interface StatusView {
  readonly pid: number;
  readonly home: string;
  readonly seq: number;
  readonly version?: string;
  readonly uptimeMs?: number;
  readonly health?: string;
  readonly pluginCount?: number;
  readonly plugins?: readonly StatusPluginView[];
  readonly nextCursor?: string;
  readonly hasMore?: true;
}

/**
 * Split the command line into the CLI's own flags and the command.
 *
 * The CLI's flags are the ones before the command: `--home`, `--json`. Everything after the
 * command belongs to the command, so an action may have a field called "json" and the CLI does
 * not take it away.
 */
function splitFlags(args: string[]): { flags: string[]; rest: string[] } {
  const flags: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === undefined) continue;
    if (argument === "--home") {
      const value = args[index + 1];
      if (value === undefined) {
        console.error("--home needs a directory");
        process.exit(2);
      }
      flags.push(argument, value);
      index += 1;
      continue;
    }
    if (argument.startsWith("--home=") || argument === "--json" || argument === "--agent" || argument === "--human") {
      flags.push(argument);
      continue;
    }
    return { flags, rest: args.slice(index) };
  }
  return { flags, rest: [] };
}

/** Lightweight `--help` / `-h` flag detection for built-in subcommands without loading `@niwa-labs/cli`. */
function hasHelpFlag(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") return true;
    if (arg === "--") return false;
    if (arg === "--json") {
      const next = args[index + 1];
      if (next !== undefined && next !== "--help" && next !== "-h") {
        index += 1;
      }
      continue;
    }
    if (arg.startsWith("--") && !arg.includes("=")) {
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        index += 1;
      }
    } else if (arg === "-n" || arg === "-f") {
      index += 1;
    }
  }
  return false;
}

function hasExplicitSkillFlag(args: readonly string[]): boolean {
  return args.some((arg) => arg === "--skill" || arg.startsWith("--skill="));
}

function isStatusView(value: unknown): value is StatusView {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj["pid"] !== "number" || !Number.isInteger(obj["pid"])) return false;
  if (typeof obj["home"] !== "string") return false;
  if (typeof obj["seq"] !== "number" || !Number.isInteger(obj["seq"]) || obj["seq"] < 0) return false;
  if (obj["version"] !== undefined && typeof obj["version"] !== "string") return false;
  if (obj["uptimeMs"] !== undefined && typeof obj["uptimeMs"] !== "number") return false;
  if (obj["health"] !== undefined && typeof obj["health"] !== "string") return false;
  if (obj["pluginCount"] !== undefined && (typeof obj["pluginCount"] !== "number" || !Number.isInteger(obj["pluginCount"]))) {
    return false;
  }
  if (obj["plugins"] !== undefined) {
    if (!Array.isArray(obj["plugins"])) return false;
    for (const plugin of obj["plugins"]) {
      if (plugin === null || typeof plugin !== "object" || Array.isArray(plugin)) return false;
      const item = plugin as Record<string, unknown>;
      if (typeof item["name"] !== "string") return false;
      if (item["version"] !== undefined && typeof item["version"] !== "string") return false;
      if (item["summary"] !== undefined) {
        if (item["summary"] === null || typeof item["summary"] !== "object" || Array.isArray(item["summary"])) {
          return false;
        }
        for (const count of Object.values(item["summary"] as Record<string, unknown>)) {
          if (typeof count !== "number") return false;
        }
      }
      if (item["summaryAgeMs"] !== undefined && typeof item["summaryAgeMs"] !== "number") return false;
      if (item["summaryError"] !== undefined && typeof item["summaryError"] !== "string") return false;
    }
  }
  if (obj["nextCursor"] !== undefined && (typeof obj["nextCursor"] !== "string" || obj["nextCursor"].length === 0)) {
    return false;
  }
  if (obj["hasMore"] !== undefined && obj["hasMore"] !== true) return false;
  return true;
}

function formatUptimeLite(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${String(sec)}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${String(min)}m`;
  const hrs = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${String(hrs)}h${String(remMin)}m` : `${String(hrs)}h`;
}

function renderStatusLite(status: StatusView): string {
  const counts = (summary: Readonly<Record<string, number>>): string =>
    Object.entries(summary)
      .map(([name, count]) => `${name}=${String(count)}`)
      .join(" ");
  const plugins = status.plugins ?? [];
  const labels = plugins.map((plugin) => {
    const version = plugin.version ?? "1";
    return version === "1" ? plugin.name : `${plugin.name}@${version}`;
  });
  const width = labels.reduce((max, label) => Math.max(max, label.length), 0);
  const headParts = [
    status.health === undefined || status.health === "ok" ? "up" : status.health,
    `pid ${String(status.pid)}`,
    status.home,
    `journal seq ${String(status.seq)}`,
  ];
  if (status.version !== undefined) headParts.push(`v${status.version}`);
  if (status.uptimeMs !== undefined) headParts.push(`uptime ${formatUptimeLite(status.uptimeMs)}`);
  if (status.pluginCount !== undefined && plugins.length === 0) {
    headParts.push(`${String(status.pluginCount)} ${status.pluginCount === 1 ? "plugin" : "plugins"}`);
  }
  const lines = [
    headParts.join("  "),
    ...plugins.map((plugin, index) => {
      const label = labels[index]!;
      const parts: string[] = [];
      if (plugin.summary !== undefined) {
        const rendered = counts(plugin.summary);
        if (rendered !== "") parts.push(rendered);
      }
      if (plugin.summaryAgeMs !== undefined) parts.push(`age=${formatUptimeLite(plugin.summaryAgeMs)}`);
      if (plugin.summaryError !== undefined) parts.push(`error=${plugin.summaryError}`);
      const suffix = parts.join(" ");
      return suffix === "" ? label : `${label.padEnd(width)}  ${suffix}`;
    }),
  ];
  if (status.nextCursor !== undefined) lines.push(`nextCursor: ${status.nextCursor}`);
  return lines.join("\n");
}

function compactStatusTokenLite(raw: string): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  return /\s/.test(cleaned) ? JSON.stringify(cleaned) : cleaned;
}

function renderStatusAgentLite(status: StatusView): string {
  const plugins = status.plugins ?? [];
  const headParts = [
    `status=${status.health === undefined || status.health === "ok" ? "up" : compactStatusTokenLite(status.health)}`,
    `pid=${String(status.pid)}`,
    `seq=${String(status.seq)}`,
  ];
  if (status.version !== undefined) headParts.push(`v=${compactStatusTokenLite(status.version)}`);
  if (status.uptimeMs !== undefined) headParts.push(`up=${formatUptimeLite(status.uptimeMs)}`);
  if (status.pluginCount !== undefined) {
    headParts.push(`plugins=${String(status.pluginCount)}`);
  } else if (status.plugins !== undefined) {
    headParts.push(`plugins=${String(plugins.length)}`);
  }
  headParts.push(`home=${compactStatusTokenLite(status.home)}`);

  const lines = [headParts.join(" ")];
  for (const plugin of plugins) {
    const version = plugin.version ?? "1";
    const label = version === "1" ? plugin.name : `${plugin.name}@${version}`;
    const parts = [`plugin=${compactStatusTokenLite(label)}`];
    if (plugin.summary !== undefined) {
      for (const [k, v] of Object.entries(plugin.summary)) {
        parts.push(`${k}=${String(v)}`);
      }
    }
    if (plugin.summaryAgeMs !== undefined) parts.push(`age=${formatUptimeLite(plugin.summaryAgeMs)}`);
    if (plugin.summaryError !== undefined) parts.push(`err=${compactStatusTokenLite(plugin.summaryError)}`);
    lines.push(parts.join(" "));
  }
  if (status.nextCursor !== undefined) lines.push(`nextCursor=${compactStatusTokenLite(status.nextCursor)}`);
  return lines.join("\n");
}

function errorCodeOf(error: unknown): string | undefined {
  const raw = error instanceof Error && "code" in error ? (error as { code?: unknown }).code : undefined;
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

function failHostDown(home: string): never {
  console.error(`no host is serving ${home} (start it with "niwa serve <composition>")`);
  process.exit(HOST_DOWN);
}

function failWithError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  const code = errorCodeOf(error);
  console.error(message);
  if (code !== undefined) console.error(`(${code})`);
  process.exit(1);
}

async function parseDirectJsonInput(raw: string): Promise<Record<string, unknown>> {
  const text = raw === "-" ? await Bun.stdin.text() : raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    console.error(`"${text}" is not valid JSON`);
    process.exit(1);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.error("--json must hold an object");
    process.exit(1);
  }
  return parsed as Record<string, unknown>;
}

async function readStdinWithTimeout(timeoutMs: number): Promise<string> {
  if (process.stdin.isTTY) return "";
  return await new Promise<string>((resolve) => {
    let settled = false;
    const finish = (text: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(text);
    };
    const timer = setTimeout(() => finish(""), timeoutMs);
    timer.unref?.();
    Bun.stdin
      .text()
      .then(finish)
      .catch(() => finish(""));
  });
}

async function untilDown(home: string): Promise<boolean> {
  const deadline = Date.now() + STOP_WAIT_MS;
  while (livingHolderPid(home) !== undefined) {
    if (Date.now() >= deadline) return false;
    await Bun.sleep(100);
  }
  return true;
}

async function resolveEnabledSkills(niwaHome: string): Promise<{ hostReachable: boolean; enabledSkills?: string[] }> {
  const token = tokenOfLite(niwaHome);
  let api: Awaited<ReturnType<typeof connectLite>> | undefined;
  try {
    api = await connectLite({ home: niwaHome, id: "cli-skill", ...(token === undefined ? {} : { token }) });
    let description: { plugins?: Array<{ skill?: string }> };
    try {
      description = await api.describe({ parts: [] });
    } catch {
      description = await api.describe();
    }
    const enabledSkills = [
      ...new Set(
        (description.plugins ?? [])
          .map((plugin) => plugin.skill)
          .filter((skill): skill is string => typeof skill === "string" && skill.length > 0),
      ),
    ];
    return { hostReachable: true, enabledSkills };
  } catch {
    return { hostReachable: false };
  } finally {
    await api?.close().catch(() => undefined);
  }
}

/** Parse lightweight `niwa status` flags (`--detail`, `--plugin`, `--limit`, `--cursor`, `--agent`, `--human`, `--json`). */
function parseFastStatusArgs(
  cmdArgs: readonly string[],
  globalJson: boolean,
): { readonly input: Record<string, unknown>; readonly agent: boolean; readonly human: boolean; readonly json: boolean } | undefined {
  if (cmdArgs.length === 0) return { input: {}, agent: false, human: false, json: false };
  if (globalJson && cmdArgs.length === 2 && cmdArgs[0] === "--json") return undefined;
  const input: Record<string, unknown> = {};
  let agent = false;
  let human = false;
  let trailingJson = false;
  for (let i = 0; i < cmdArgs.length; i += 1) {
    const arg = cmdArgs[i]!;
    if (arg === "--agent") {
      agent = true;
    } else if (arg === "--human") {
      human = true;
    } else if (arg === "--json" && i === cmdArgs.length - 1) {
      trailingJson = true;
    } else if (arg === "--detail" || arg.startsWith("--detail=")) {
      const val = arg === "--detail" ? cmdArgs[++i] : arg.slice("--detail=".length);
      if (val === undefined) return undefined;
      input["detail"] = val;
    } else if (arg === "--plugin" || arg.startsWith("--plugin=")) {
      const val = arg === "--plugin" ? cmdArgs[++i] : arg.slice("--plugin=".length);
      if (val === undefined) return undefined;
      input["plugin"] = val;
    } else if (arg === "--limit" || arg.startsWith("--limit=")) {
      const val = arg === "--limit" ? cmdArgs[++i] : arg.slice("--limit=".length);
      const parsed = Number(val);
      if (val === undefined || !Number.isInteger(parsed) || parsed <= 0) return undefined;
      input["limit"] = parsed;
    } else if (arg === "--cursor" || arg.startsWith("--cursor=")) {
      const val = arg === "--cursor" ? cmdArgs[++i] : arg.slice("--cursor=".length);
      if (val === undefined) return undefined;
      input["cursor"] = val;
    } else {
      return undefined;
    }
  }
  return { input, agent, human, json: trailingJson };
}

async function runFastStatus(
  home: string,
  json: boolean,
  cmdArgs: readonly string[],
  modeFlags: { readonly agent: boolean; readonly human: boolean },
): Promise<never> {
  const fastParsed =
    json && cmdArgs.length === 2 && cmdArgs[0] === "--json" ? undefined : parseFastStatusArgs(cmdArgs, json);
  const wantAgent = modeFlags.agent || (fastParsed?.agent ?? false);
  const wantHuman = modeFlags.human || (fastParsed?.human ?? false);
  if (wantAgent && wantHuman) {
    console.error("cannot combine --agent and --human");
    process.exit(2);
  }
  const effectiveJson = json || (fastParsed?.json ?? false);

  const token = tokenOfLite(home);
  let api: Awaited<ReturnType<typeof connectLite>>;
  try {
    api = await connectLite({ home, id: CLI_CLIENT_ID, ...(token === undefined ? {} : { token }) });
  } catch (error) {
    if (isHostDownError(error)) failHostDown(home);
    throw error;
  }
  try {
    const parsedArgs =
      json && cmdArgs.length === 2 && cmdArgs[0] === "--json"
        ? await parseDirectJsonInput(cmdArgs[1]!)
        : (fastParsed?.input ?? {});
    if (effectiveJson) {
      const result = await api.call(STATUS_ACTION, parsedArgs);
      console.log(JSON.stringify(result ?? null));
      await api.close().catch(() => undefined);
      process.exit(0);
    }
    const { detectCallerMode } = await import("@niwa-labs/adapters/lite");
    const callerMode = detectCallerMode(process.env, Boolean(process.stdout.isTTY), {
      agent: wantAgent,
      human: wantHuman,
    });
    const render = callerMode === "agent" ? renderStatusAgentLite : renderStatusLite;

    const baseInput =
      parsedArgs["limit"] === undefined && parsedArgs["cursor"] === undefined
        ? { ...parsedArgs, limit: 100 }
        : parsedArgs;
    const first = await api.call(STATUS_ACTION, baseInput);
    if (isStatusView(first)) {
      if (first.plugins !== undefined && parsedArgs["limit"] === undefined && parsedArgs["cursor"] === undefined) {
        const plugins = [...first.plugins];
        let cursor = first.nextCursor;
        while (cursor !== undefined) {
          const next = await api.call(STATUS_ACTION, { ...parsedArgs, limit: 100, cursor });
          if (!isStatusView(next) || next.plugins === undefined) break;
          plugins.push(...next.plugins);
          cursor = next.nextCursor;
        }
        console.log(
          render({
            ...first,
            plugins,
            nextCursor: undefined,
            hasMore: undefined,
          }),
        );
      } else {
        console.log(render(first));
      }
    } else {
      console.log(JSON.stringify(first ?? null));
    }
    await api.close().catch(() => undefined);
    process.exit(0);
  } catch (error) {
    await api.close().catch(() => undefined);
    failWithError(error);
  }
}

async function runFastStop(home: string, json: boolean, cmdArgs: readonly string[]): Promise<never> {
  const token = tokenOfLite(home);
  let api: Awaited<ReturnType<typeof connectLite>>;
  try {
    api = await connectLite({ home, id: CLI_CLIENT_ID, ...(token === undefined ? {} : { token }) });
  } catch (error) {
    if (isHostDownError(error)) failHostDown(home);
    throw error;
  }
  let result: unknown;
  try {
    const input = cmdArgs.length === 2 ? await parseDirectJsonInput(cmdArgs[1]!) : {};
    result = await api.call(STOP_ACTION, input);
  } catch (error) {
    await api.close().catch(() => undefined);
    failWithError(error);
  }
  await api.close().catch(() => undefined);
  if (!(await untilDown(home))) {
    console.error(`the host did not stop within ${String(STOP_WAIT_MS / 1000)} s`);
    process.exit(STOP_TIMEOUT);
  }
  console.log(json ? JSON.stringify(result ?? null) : "stopped");
  process.exit(0);
}

async function runFastInsert(home: string, insertArgs: readonly string[]): Promise<never> {
  if (hasHelpFlag(insertArgs)) {
    const { builtinHelp } = await import("@niwa-labs/cli");
    console.log(builtinHelp("insert") ?? "");
    process.exit(0);
  }
  if (insertArgs[0] !== "report" || insertArgs.length !== 1) {
    console.error(INSERT_USAGE);
    process.exit(2);
  }
  let event: unknown;
  try {
    event = JSON.parse(await Bun.stdin.text());
  } catch (error) {
    console.error(`niwa insert report: the event on stdin is not JSON: ${String(error)}`);
    process.exit(2);
  }
  if (event === null || typeof event !== "object" || Array.isArray(event)) {
    console.error("niwa insert report: the event on stdin must be a JSON object");
    process.exit(2);
  }
  // Connects without a token on purpose: harness hooks report as default profile, never as NIWA_ID.
  let api: Awaited<ReturnType<typeof connectLite>> | undefined;
  try {
    api = await connectLite({ home, id: "insert-report" });
    await api.call(INSERT_REPORT, event);
    await api.close().catch(() => undefined);
    process.exit(0);
  } catch (error) {
    await api?.close().catch(() => undefined);
    console.error(`niwa insert report: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

async function runFastGlance(
  home: string,
  globalJson: boolean,
  cmdArgs: readonly string[],
  opts: { readonly fixedView?: string; readonly globalAgent?: boolean; readonly globalHuman?: boolean } = {},
): Promise<never> {
  const helpTopic = opts.fixedView === "progress" ? "progress" : "glance";
  if (hasHelpFlag(cmdArgs)) {
    const { builtinHelp } = await import("@niwa-labs/cli");
    console.log(builtinHelp(helpTopic) ?? "");
    process.exit(0);
  }
  const adapters = await import("@niwa-labs/adapters/lite");
  const { resolve } = await import("node:path");

  type GlanceFmt = "plain" | "ansi" | "json" | "md" | "tmux" | "zsh" | "starship" | "agent" | "human";
  const validFormats = new Set<GlanceFmt>([
    "plain",
    "ansi",
    "json",
    "md",
    "tmux",
    "zsh",
    "starship",
    "agent",
    "human",
  ]);

  let view: string | undefined = opts.fixedView;
  let here = false;
  let globalScope = false;
  let cwdPath: string | undefined;
  let format: GlanceFmt | undefined = globalJson ? "json" : undefined;
  let width: number | undefined;
  let watch = false;
  let explain = false;
  let flagAgent = opts.globalAgent === true;
  let flagHuman = opts.globalHuman === true;

  for (let i = 0; i < cmdArgs.length; i += 1) {
    const arg = cmdArgs[i]!;
    if (arg === "--here") {
      here = true;
    } else if (arg === "--global") {
      globalScope = true;
    } else if (arg === "--agent") {
      flagAgent = true;
    } else if (arg === "--human") {
      flagHuman = true;
    } else if (arg === "--json") {
      format = "json";
    } else if (arg === "--cwd" || arg.startsWith("--cwd=")) {
      const val = arg === "--cwd" ? cmdArgs[++i] : arg.slice("--cwd=".length);
      if (val === undefined || val.length === 0) {
        console.error("--cwd needs a path");
        process.exit(2);
      }
      cwdPath = resolve(process.cwd(), val);
    } else if (arg === "-f" || arg === "--format" || arg.startsWith("--format=")) {
      const val = arg === "-f" || arg === "--format" ? cmdArgs[++i] : arg.slice("--format=".length);
      if (val === undefined || !validFormats.has(val as GlanceFmt)) {
        console.error("--format must be one of: plain, ansi, json, md, tmux, zsh, starship, agent, human");
        process.exit(2);
      }
      format = val as GlanceFmt;
    } else if (arg === "--width" || arg.startsWith("--width=")) {
      const val = arg === "--width" ? cmdArgs[++i] : arg.slice("--width=".length);
      const parsed = Number(val);
      if (val === undefined || !Number.isInteger(parsed) || parsed <= 0) {
        console.error("--width needs a positive integer");
        process.exit(2);
      }
      width = parsed;
    } else if (arg === "--watch") {
      watch = true;
    } else if (arg === "--explain") {
      explain = true;
    } else if (!arg.startsWith("-") && view === undefined) {
      view = arg;
    } else {
      console.error(`unexpected argument "${arg}"`);
      process.exit(2);
    }
  }

  if (here && globalScope) {
    console.error("cannot combine --here and --global");
    process.exit(2);
  }
  if (flagAgent && flagHuman) {
    console.error("cannot combine --agent and --human");
    process.exit(2);
  }
  if ((flagAgent && format === "human") || (flagHuman && format === "agent")) {
    console.error("cannot combine conflicting --agent/--human and --format options");
    process.exit(2);
  }

  const scope = globalScope
    ? { global: true }
    : cwdPath !== undefined
      ? { cwd: cwdPath }
      : here
        ? { cwd: process.cwd() }
        : undefined;
  const resolvedView = view ?? (here || cwdPath !== undefined ? "repo" : "home");
  const isTty = Boolean(process.stdout.isTTY);
  const noColor = Boolean(process.env["NO_COLOR"]);
  const effectiveAgent = flagAgent || format === "agent";
  const effectiveHuman = flagHuman || format === "human";
  const callerMode = adapters.detectCallerMode(process.env, isTty, {
    agent: effectiveAgent,
    human: effectiveHuman,
  });

  if (watch && opts.fixedView === "progress" && (callerMode !== "human" || !isTty)) {
    console.error("niwa progress --watch is only available in an interactive human TTY");
    process.exit(2);
  }
  if (watch && effectiveAgent) {
    console.error("cannot combine --watch with --agent");
    process.exit(2);
  }

  const effectiveWidth = width ?? (isTty ? process.stdout.columns : undefined);
  const useAgentCompact =
    format === "agent" || (format === undefined && callerMode === "agent");
  const audience: "owner" | "model" | "publicLine" =
    format === "tmux" || format === "zsh" || format === "starship"
      ? "publicLine"
      : useAgentCompact || (format === "json" && callerMode === "agent")
        ? "model"
        : "owner";

  const token = tokenOfLite(home);
  let api: Awaited<ReturnType<typeof connectLite>>;
  try {
    api = await connectLite({ home, id: CLI_CLIENT_ID, ...(token === undefined ? {} : { token }) });
  } catch (error) {
    if (isHostDownError(error)) failHostDown(home);
    throw error;
  }

  try {
    if (explain) {
      const explained = await adapters.fetchExplainLite(api, { view: resolvedView, scope, audience });
      if (format === "json") {
        console.log(JSON.stringify(explained));
      } else {
        const lines: string[] = [
          `view: ${explained.view}  audience: ${explained.audience}  scope: ${explained.scope.kind}${explained.scope.rootName ? ` (${explained.scope.rootName})` : ""}`,
          `asOf: ${new Date(explained.asOf).toISOString()}  quiet: ${String(explained.quiet)}`,
          `cache: hit=${String(explained.cache.hit)} bytes=${String(explained.cache.bytes)} variants=${String(explained.cache.variants)}`,
        ];
        if (explained.rulesApplied.length > 0) {
          lines.push(`rules: ${explained.rulesApplied.join(", ")}`);
        }
        for (const sec of explained.sections) {
          const trim = sec.trimmedReason ? ` trimmed=${sec.trimmedReason}` : "";
          lines.push(
            `  ${sec.id}: status=${sec.status} displayed=${String(sec.displayed)} visibleTotal=${String(sec.visibleTotal)}${trim}`,
          );
        }
        console.log(lines.join("\n"));
      }
      await api.close().catch(() => undefined);
      process.exit(0);
    }

    const webEndpoint = isTty ? adapters.readWebEndpointFileLite(home) : undefined;
    const useAnsiOutput =
      !useAgentCompact &&
      format !== "json" &&
      format !== "plain" &&
      format !== "md" &&
      format !== "tmux" &&
      format !== "zsh" &&
      format !== "starship" &&
      (format === "ansi" ? !noColor : isTty && !noColor);

    const renderDoc = (doc: Parameters<typeof adapters.formatGlanceDocument>[0]): string => {
      if (format === "json") return JSON.stringify(doc);
      if (format === "agent" || useAgentCompact) return adapters.encodeAgentCompact(doc);
      const hasProgress =
        doc.view === "progress" ||
        doc.sections.some((sec) => sec.items.some((item) => item.progress !== undefined));
      if (
        hasProgress &&
        (format === undefined || format === "human" || format === "plain" || format === "ansi")
      ) {
        return adapters.encodeProgressHuman(doc, {
          ansi: useAnsiOutput,
          width: effectiveWidth,
        });
      }
      const docFormat =
        format === undefined || format === "human"
          ? useAnsiOutput
            ? "ansi"
            : "plain"
          : format;
      return adapters.formatGlanceDocument(doc, docFormat, {
        width: effectiveWidth,
        color: docFormat === "ansi" && !noColor,
        oscLinks: isTty && docFormat === "ansi",
        webOrigin: webEndpoint?.origin,
      });
    };

    let lastStamp: { epoch: string; policy: string; rev: string; validUntil?: number } | undefined;
    const readOnce = async (): Promise<boolean> => {
      let res = await adapters.fetchGlanceLite(api, { view: resolvedView, scope, audience, ifStamp: lastStamp });
      if (res.state === "unavailable" && res.retryAfterMs !== undefined && res.retryAfterMs > 0 && res.retryAfterMs <= 500 && !watch) {
        await Bun.sleep(res.retryAfterMs);
        res = await adapters.fetchGlanceLite(api, { view: resolvedView, scope, audience, ifStamp: lastStamp });
      }
      if (res.state === "ok") {
        lastStamp = res.stamp;
        const out = renderDoc(res.value);
        if (watch && isTty && useAnsiOutput) {
          process.stdout.write(`\x1b[2J\x1b[H${out}\n`);
        } else {
          console.log(out);
        }
        return true;
      }
      if (res.state === "unchanged") {
        lastStamp = res.stamp;
        return true;
      }
      if (!watch) {
        console.error(res.reason ? `surface unavailable: ${res.reason}` : "surface unavailable");
        return false;
      }
      return true;
    };

    const ok = await readOnce();
    if (!watch) {
      await api.close().catch(() => undefined);
      process.exit(ok ? 0 : 1);
    }

    // Watch mode: poll with `ifStamp` (never requests stdin input; exits cleanly on SIGINT/SIGTERM).
    let stopping = false;
    const stop = (): void => {
      stopping = true;
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);

    while (!stopping) {
      await Bun.sleep(1_500);
      if (stopping) break;
      try {
        await readOnce();
      } catch {
        // Keep watching across transient hiccups until interrupted.
      }
    }
    await api.close().catch(() => undefined);
    process.exit(0);
  } catch (error) {
    await api.close().catch(() => undefined);
    failWithError(error);
  }
}

async function runFastStatusline(home: string, cmdArgs: readonly string[]): Promise<never> {
  if (hasHelpFlag(cmdArgs)) {
    const { builtinHelp } = await import("@niwa-labs/cli");
    console.log(builtinHelp("statusline") ?? "");
    process.exit(0);
  }
  const kind = cmdArgs[0];
  if (kind !== "claude" && kind !== "tmux" && kind !== "zsh" && kind !== "starship" && kind !== "agy") {
    console.error(
      "usage: niwa statusline <claude|tmux|zsh|starship|agy> [--wrap '<cmd>'] [--width N] [--view <name>] [--focus <id>] [--mission <id>] [--here] [--global] [--ascii] [--color] [--multiline] [--row <summary|active|session>]",
    );
    process.exit(2);
  }

  let wrap: string | undefined;
  let width: number | undefined;
  let view: string | undefined;
  let focus: string | undefined;
  let here = false;
  let globalScope = false;
  let ascii = false;
  let colorFlag = false;
  let multiline = false;
  let rowRequested = false;
  let rowRaw: string | undefined;
  for (let i = 1; i < cmdArgs.length; i += 1) {
    const arg = cmdArgs[i]!;
    if (arg === "--wrap" || arg.startsWith("--wrap=")) {
      wrap = arg === "--wrap" ? cmdArgs[++i] : arg.slice("--wrap=".length);
    } else if (arg === "--width" || arg.startsWith("--width=")) {
      const val = arg === "--width" ? cmdArgs[++i] : arg.slice("--width=".length);
      const parsed = Number(val);
      if (Number.isInteger(parsed) && parsed > 0) width = parsed;
    } else if (arg === "--view" || arg.startsWith("--view=")) {
      view = arg === "--view" ? cmdArgs[++i] : arg.slice("--view=".length);
    } else if (arg === "--focus" || arg.startsWith("--focus=")) {
      focus = arg === "--focus" ? cmdArgs[++i] : arg.slice("--focus=".length);
    } else if (arg === "--mission" || arg.startsWith("--mission=")) {
      // --mission is kept as an alias of --focus.
      focus = arg === "--mission" ? cmdArgs[++i] : arg.slice("--mission=".length);
    } else if (arg === "--here") {
      here = true;
    } else if (arg === "--global") {
      globalScope = true;
    } else if (arg === "--ascii") {
      ascii = true;
    } else if (arg === "--color") {
      colorFlag = true;
    } else if (arg === "--multiline") {
      multiline = true;
    } else if (arg === "--row" || arg.startsWith("--row=")) {
      rowRequested = true;
      rowRaw = arg === "--row" ? cmdArgs[++i] : arg.slice("--row=".length);
    }
  }
  if (here && globalScope) {
    console.error("cannot combine --here and --global");
    process.exit(2);
  }
  if (rowRequested && rowRaw === undefined) {
    console.error("--row requires a value: summary, active, or session");
    process.exit(2);
  }
  if (rowRequested && rowRaw !== "summary" && rowRaw !== "active" && rowRaw !== "session") {
    console.error("--row must be summary, active, or session");
    process.exit(2);
  }
  let row: "summary" | "active" | "session" | undefined;
  if (rowRaw === "summary" || rowRaw === "active" || rowRaw === "session") row = rowRaw;

  const adapters = await import("@niwa-labs/adapters/lite");
  const envTimeout = Number(process.env["NIWA_STATUSLINE_TIMEOUT_MS"]);
  const timeoutMs = Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_STATUSLINE_TIMEOUT_MS;
  const readsStdin = kind === "claude" || kind === "agy";
  const stdinText = readsStdin ? await readStdinWithTimeout(Math.min(250, timeoutMs)) : "";
  const claudeParsed = kind === "claude" ? adapters.parseClaudeStatuslineStdin(stdinText) : undefined;
  const agyParsed = kind === "agy" ? adapters.parseAgyStatuslineStdin(stdinText) : undefined;

  const wrappedPromise =
    wrap !== undefined && wrap.trim().length > 0
      ? adapters.runWrappedStatuslineCommand(
          wrap,
          stdinText,
          timeoutMs,
          kind === "agy" && multiline ? { preserveLines: true } : {},
        )
      : Promise.resolve("");

  let doc: Parameters<typeof adapters.formatGlanceSingleLine>[0] | null = null;
  try {
    const token = tokenOfLite(home);
    let ownerToken: string | undefined;
    if (kind === "agy") {
      try {
        ownerToken = readOwnerTokenLite(home);
      } catch {
        ownerToken = undefined;
      }
    }
    const isOwner = token !== undefined && ownerToken !== undefined && token === ownerToken;
    const res = await adapters.withLiteClient(
      { home, id: `statusline-${kind}`, ...(token === undefined ? {} : { token }), timeoutMs },
      (api) =>
        adapters.fetchGlanceLite(
          api,
          kind === "agy"
            ? {
                view: view ?? "progress",
                scope: here ? { cwd: process.cwd() } : { global: true },
                audience: isOwner ? "owner" : "publicLine",
                timeoutMs,
              }
            : {
                placement: kind === "claude" ? "claude.statusline" : undefined,
                view: view ?? (kind === "claude" ? "repo" : "line"),
                scope: kind === "claude" ? claudeParsed?.scope : { cwd: process.cwd() },
                audience: "publicLine",
                timeoutMs,
              },
        ),
    );
    if (res.state === "ok") doc = res.value;
  } catch {
    // Decorative statuslines NEVER emit errors or non-zero exit codes when offline/timed out.
    doc = null;
  }

  const wrappedPrefix = await wrappedPromise;
  let output = "";
  let exactOutput = false;
  if (kind === "claude") {
    const useColor = !Boolean(process.env["NO_COLOR"]) && Boolean(process.env["FORCE_COLOR"]);
    output = adapters.renderClaudeStatusline(doc, claudeParsed?.ambient ?? {}, {
      width,
      color: useColor,
      wrappedPrefix,
    });
  } else if (kind === "agy") {
    const useColor =
      colorFlag || (!Boolean(process.env["NO_COLOR"]) && Boolean(process.env["FORCE_COLOR"]));
    const layoutWidth = width ?? agyParsed?.terminalWidth;
    const renderAgyLines = (renderWidth: number | undefined): string[] =>
      adapters.renderAgyStatuslineMultiline(doc, {
        ...(renderWidth === undefined ? {} : { width: renderWidth }),
        ascii,
        color: useColor,
        ...(focus === undefined ? {} : { focus }),
        ...(row === undefined ? {} : { row }),
        ...(agyParsed === undefined ? {} : { stdin: agyParsed }),
        ...(agyParsed?.conversationId !== undefined || agyParsed?.sessionId !== undefined
          ? { currentSessionId: agyParsed.conversationId ?? agyParsed.sessionId }
          : {}),
        ...(agyParsed?.cwd === undefined ? {} : { currentCwd: agyParsed.cwd }),
      });
    if (multiline || row !== undefined) {
      const lines = renderAgyLines(layoutWidth);
      if (multiline) {
        const niwaText = lines.join("\n");
        if (wrappedPrefix.length === 0) {
          output = niwaText;
        } else if (niwaText.length === 0) {
          output = wrappedPrefix;
          exactOutput = true;
        } else {
          const separator = wrappedPrefix.endsWith("\n") ? "" : "\n";
          output = `${wrappedPrefix}${separator}${niwaText}`;
        }
      } else {
        const rowText = lines[0] ?? "";
        if (rowText.length === 0) {
          output = "";
        } else if (wrappedPrefix.length === 0) {
          output = rowText;
        } else {
          const totalWidth = layoutWidth ?? 78;
          const sanitizedPrefix = adapters.escapeForTerminal(wrappedPrefix);
          const separatorWidth = 3;
          const maxPrefixWidth = Math.max(0, totalWidth - separatorWidth - 1);
          const prefix = adapters.truncateToWidth(sanitizedPrefix, maxPrefixWidth);
          if (prefix.length === 0) {
            output = rowText;
          } else {
            const remainingWidth = Math.max(1, totalWidth - adapters.displayWidth(prefix) - separatorWidth);
            const fittedRow = renderAgyLines(remainingWidth)[0] ?? "";
            output = fittedRow.length > 0 ? `${prefix} · ${fittedRow}` : prefix;
          }
        }
      }
    } else {
      const totalWidth = layoutWidth ?? 78;
      const sanitizedPrefix = adapters.escapeForTerminal(wrappedPrefix);
      const fullAgyPart =
        doc === null
          ? ""
          : adapters.renderAgyStatusline(doc, {
              width: totalWidth,
              ascii,
              color: useColor,
              focus,
            });
      // Hide cleanly when offline, idle, or filtered out even when a wrapper is configured.
      if (fullAgyPart.length === 0) {
        output = "";
      } else if (sanitizedPrefix.length === 0) {
        output = fullAgyPart;
      } else {
        const separatorWidth = 3;
        const maxPrefixWidth = Math.max(0, totalWidth - separatorWidth - 1);
        const prefix = adapters.truncateToWidth(sanitizedPrefix, maxPrefixWidth);
        if (prefix.length === 0) {
          output = fullAgyPart;
        } else {
          const remainingWidth = Math.max(1, totalWidth - adapters.displayWidth(prefix) - separatorWidth);
          const fittedAgy =
            doc === null
              ? ""
              : adapters.renderAgyStatusline(doc, {
                  width: remainingWidth,
                  ascii,
                  color: useColor,
                  focus,
                });
          output = fittedAgy.length > 0 ? `${prefix} · ${fittedAgy}` : prefix;
        }
      }
    }
  } else {
    const niwaPart =
      doc === null ? "" : adapters.formatGlanceSingleLine(doc, { format: kind, width, color: false });
    if (wrappedPrefix && niwaPart) {
      output = `${wrappedPrefix} · ${niwaPart}`;
    } else {
      output = wrappedPrefix || niwaPart;
    }
  }

  if (output.length > 0) {
    process.stdout.write(exactOutput ? output : `${output}\n`);
  }
  process.exit(0);
}

async function runFastOpen(home: string, cmdArgs: readonly string[]): Promise<never> {
  if (hasHelpFlag(cmdArgs)) {
    const { builtinHelp } = await import("@niwa-labs/cli");
    console.log(builtinHelp("open") ?? "");
    process.exit(0);
  }
  let rawTarget: string | undefined;
  let pane = false;
  let printOnly = false;
  for (const arg of cmdArgs) {
    if (arg === "--pane") pane = true;
    else if (arg === "--print") printOnly = true;
    else if (!arg.startsWith("-") && rawTarget === undefined) rawTarget = arg;
    else {
      console.error(`unexpected argument "${arg}"`);
      process.exit(2);
    }
  }
  if (rawTarget === undefined) {
    console.error("usage: niwa open <target> [--pane] [--print]");
    process.exit(2);
  }

  const adapters = await import("@niwa-labs/adapters/lite");
  const normalized = adapters.normalizeCliTargetLite(rawTarget);
  if (!normalized.ok) {
    console.error(`niwa open: ${normalized.error}`);
    process.exit(2);
  }
  let canonical = normalized.uri;
  let resolvedUrl: string | undefined;

  try {
    const token = tokenOfLite(home);
    await adapters.withLiteClient(
      { home, id: "cli-open", ...(token === undefined ? {} : { token }), timeoutMs: 2_000 },
      async (api) => {
        try {
          const resolved = await adapters.resolveTargetLite(api, canonical, {
            layout: pane ? "pane" : "full",
            timeoutMs: 2_000,
          });
          if (resolved.canonical) canonical = resolved.canonical;
          const safeResolved = adapters.safeOscUrl(resolved.webUrl);
          if (safeResolved !== undefined && !safeResolved.includes("secret=")) {
            resolvedUrl = safeResolved;
          }
        } catch {
          // Host may lack `surface.resolve`; fall through to `web.endpoint` / web.json.
        }
        if (resolvedUrl === undefined) {
          const ep = await adapters.discoverWebEndpointLite(home, api, { target: canonical, pane, timeoutMs: 1_500 });
          if (ep !== undefined) {
            resolvedUrl = ep.url ?? adapters.buildCockpitUrl(ep.origin, canonical, { pane });
          }
        }
      },
    );
  } catch {
    const ep = adapters.readWebEndpointFileLite(home);
    if (ep !== undefined) {
      resolvedUrl = adapters.buildCockpitUrl(ep.origin, canonical, { pane });
    }
  }

  if (resolvedUrl !== undefined && pane && !resolvedUrl.includes("mode=pane")) {
    const joiner = resolvedUrl.includes("?") ? "&" : "?";
    resolvedUrl = `${resolvedUrl}${joiner}mode=pane`;
  }

  if (printOnly || resolvedUrl === undefined) {
    console.log(resolvedUrl ?? canonical);
    process.exit(0);
  }

  // Launch OS browser cleanly without blocking.
  const opener =
    process.platform === "darwin"
      ? ["open", resolvedUrl]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", "", resolvedUrl]
        : ["xdg-open", resolvedUrl];
  try {
    const child = Bun.spawn(opener, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    child.unref();
  } catch {
    // Print URL regardless if OS opener is unavailable in a headless environment.
  }
  console.log(resolvedUrl);
  process.exit(0);
}

async function runFastHook(home: string, cmdArgs: readonly string[]): Promise<never> {
  if (hasHelpFlag(cmdArgs)) {
    const { builtinHelp } = await import("@niwa-labs/cli");
    console.log(builtinHelp("hook") ?? "");
    process.exit(0);
  }
  const adapters = await import("@niwa-labs/adapters/lite");
  const adapter = adapters.normalizeHookAdapter(cmdArgs[0]);
  const event = adapters.normalizeHookEvent(cmdArgs[1]);
  if (adapter === undefined || event === undefined) {
    console.error("usage: niwa hook <claude|codex|agy|opencode> <session-start|prompt-submit>");
    process.exit(2);
  }

  const envTimeout = Number(process.env["NIWA_HOOK_TIMEOUT_MS"]);
  const timeoutMs = Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_STATUSLINE_TIMEOUT_MS;
  const stdinText = await readStdinWithTimeout(Math.min(250, timeoutMs));
  const parsed = adapters.parseHookInput(stdinText, process.cwd());

  try {
    const token = tokenOfLite(home);
    const placement = event === "session-start" ? "hook.sessionStart" : "hook.promptSubmit";
    const res = await adapters.withLiteClient(
      { home, id: `hook-${adapter}`, ...(token === undefined ? {} : { token }), timeoutMs },
      (api) =>
        adapters.fetchGlanceLite(api, {
          placement,
          // `hook.promptSubmit` is opt-in (off by default); NEVER fall back to another view!
          ...(event === "session-start" ? { view: "brief" } : {}),
          scope: parsed.scope,
          audience: "model",
          timeoutMs,
        }),
    );

    if (res.state !== "ok") {
      console.log(adapters.formatHookOutput(adapter, event, null));
      process.exit(0);
    }

    if (event === "session-start") {
      const brief = adapters.buildSessionStartBrief(res.value);
      console.log(adapters.formatHookOutput(adapter, event, brief));
      process.exit(0);
    }

    const chatKey = parsed.chatKey ?? parsed.scope.cwd ?? "default";
    const prev = adapters.readHookDedupState(home, adapter, chatKey);
    const delta = adapters.computePromptSubmitDelta(res.value, prev);
    try {
      adapters.writeHookDedupState(home, adapter, chatKey, delta.nextState);
    } catch {
      // Best-effort state persistence.
    }
    console.log(adapters.formatHookOutput(adapter, event, delta.text));
    process.exit(0);
  } catch {
    // Hooks MUST always return valid empty response and exit 0 on offline/timeout/error.
    console.log(adapters.formatHookOutput(adapter, event, null));
    process.exit(0);
  }
}

/**
 * Direct machine invocation (`niwa --json <action>` with no flags or ONLY `--json '{...}'` / `-`).
 *
 * Returns `false` only when the action is absent on a host that supports targeted `describe`, so
 * the caller can fall through to `@niwa-labs/cli` for full-catalog "Did you mean" suggestions.
 */
async function runFastJsonAction(
  home: string,
  command: string,
  cmdArgs: readonly string[],
): Promise<boolean> {
  const token = tokenOfLite(home);
  let api: Awaited<ReturnType<typeof connectLite>>;
  try {
    api = await connectLite({ home, id: CLI_CLIENT_ID, ...(token === undefined ? {} : { token }) });
  } catch (error) {
    if (isHostDownError(error)) failHostDown(home);
    throw error;
  }
  try {
    type InputSchema = Parameters<typeof withWorkingDirectory>[0];
    let schemaInput: InputSchema | undefined;
    let fillCwd = false;
    let legacyHost = false;
    try {
      const targeted = await api.describe({ action: command, parts: ["input"] });
      const entry = targeted.actions.find((action) => action.name === command);
      if (entry === undefined) {
        await api.close().catch(() => undefined);
        return false;
      }
      schemaInput = entry.input;
      fillCwd = entry.effect !== "read";
    } catch {
      // Older host rejected filtered wire `describe`: dispatch directly without paying for a full
      // legacy `niwa.describe` scan, and only probe input schema if validation rejects a missing
      // working-directory field (which happens before any action side effects).
      legacyHost = true;
    }
    const rawInput = cmdArgs.length === 2 ? await parseDirectJsonInput(cmdArgs[1]!) : {};
    const finalInput =
      schemaInput === undefined
        ? rawInput
        : withWorkingDirectory(schemaInput, rawInput, undefined, { fillCwd });
    let result: unknown;
    try {
      result = await api.call(command, finalInput);
    } catch (callError) {
      if (!legacyHost || errorCodeOf(callError) !== "ValidationError") throw callError;
      let retryInput: Record<string, unknown> | undefined;
      try {
        const desc = (await api.call("niwa.describe", {
          names: [command],
          schemas: "input",
          includeInternal: true,
          includeGenerated: true,
        })) as { actions?: Array<{ name?: string; effect?: string; input?: InputSchema }> };
        const entry = desc.actions?.find((action) => action.name === command);
        if (entry?.input !== undefined) {
          const filled = withWorkingDirectory(entry.input, rawInput, undefined, {
            fillCwd: entry.effect !== "read",
          });
          if (filled !== rawInput) retryInput = filled;
        }
      } catch {
        // Ignore fallback lookup errors; rethrow the original call error below.
      }
      if (retryInput === undefined) throw callError;
      result = await api.call(command, retryInput);
    }
    console.log(JSON.stringify(result ?? null));
    await api.close().catch(() => undefined);
    process.exit(0);
  } catch (error) {
    await api.close().catch(() => undefined);
    failWithError(error);
  }
}

const argv = process.argv.slice(2);
const { flags, rest } = splitFlags(argv);
const command = rest[0];
const cmdArgs = rest.slice(1);
const json = flags.includes("--json");
const globalAgent = flags.includes("--agent");
const globalHuman = flags.includes("--human");
if (globalAgent && globalHuman) {
  console.error("cannot combine --agent and --human");
  process.exit(2);
}

if (command === undefined) {
  const home = homeOfLite(flags, process.env);
  const { usageAt } = await import("@niwa-labs/cli");
  console.error(await usageAt(home, tokenOfLite(home)));
  process.exit(2);
}

if (command === "--version" || command === "-V" || command === "-v") {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const manifestPath = fileURLToPath(new URL("../package.json", import.meta.url));
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { version?: string };
  const version = typeof manifest.version === "string" ? manifest.version : "0.0.0";
  console.log(json ? JSON.stringify({ version }) : version);
  process.exit(0);
}

if (command === "--help" || command === "-h") {
  const home = homeOfLite(flags, process.env);
  const { helpAt } = await import("@niwa-labs/cli");
  const result = await helpAt(home, [], tokenOfLite(home));
  (result.code === 0 ? console.log : console.error)(result.output);
  process.exit(result.code);
}

if (command === "help") {
  const home = homeOfLite(flags, process.env);
  const { helpAt } = await import("@niwa-labs/cli");
  const result = await helpAt(home, cmdArgs, tokenOfLite(home));
  (result.code === 0 ? console.log : console.error)(result.output);
  process.exit(result.code);
}

// `niwa skill` prints, lists, and installs the skills niwa ships. Printing and explicit `--skill`
// installs work offline; `list` and `install` without `--skill` probe the running host to detect
// enabled plugin skills.
//
// `niwa serve` starts a host instead of talking to one: it has no host to connect to yet.
// `niwa mcp` and `niwa web` are the other two programs of a home: the MCP server over stdio, and
// the cockpit. Like serve they run until they are stopped.
if (command === "skill") {
  const { builtinHelp, runSkill, wantsHelp } = await import("@niwa-labs/cli");
  if (wantsHelp(cmdArgs)) {
    console.log(builtinHelp("skill") ?? "");
    process.exit(0);
  }
  const { KINDS_WITH_SKILLS } = await import("../src/skills.ts");
  const sub = cmdArgs[0];
  const needsHostProbe = sub === "list" || (sub === "install" && !hasExplicitSkillFlag(cmdArgs.slice(1)));
  const runtime = needsHostProbe ? await resolveEnabledSkills(homeOfLite(flags, process.env)) : undefined;
  const result = runSkill(cmdArgs, { home: homedir(), cwd: process.cwd() }, KINDS_WITH_SKILLS, runtime);
  (result.code === 0 ? console.log : console.error)(result.output);
  process.exit(result.code);
} else if (command === "update") {
  if (hasHelpFlag(cmdArgs)) {
    const { builtinHelp } = await import("@niwa-labs/cli");
    console.log(builtinHelp("update") ?? "");
    process.exit(0);
  }
  const { runUpdateCommand } = await import("@niwa-labs/cli");
  const code = await runUpdateCommand(cmdArgs, {
    home: homeOfLite(flags, process.env),
    globalJson: json,
    globalAgent,
    globalHuman,
    entryFile: import.meta.path,
  });
  process.exit(code);
} else if (command === "insert") {
  await runFastInsert(homeOfLite(flags, process.env), cmdArgs);
} else if (command === "glance") {
  await runFastGlance(homeOfLite(flags, process.env), json, cmdArgs, { globalAgent, globalHuman });
} else if (command === "progress") {
  await runFastGlance(homeOfLite(flags, process.env), json, cmdArgs, {
    fixedView: "progress",
    globalAgent,
    globalHuman,
  });
} else if (command === "statusline") {
  await runFastStatusline(homeOfLite(flags, process.env), cmdArgs);
} else if (command === "open") {
  await runFastOpen(homeOfLite(flags, process.env), cmdArgs);
} else if (command === "hook") {
  await runFastHook(homeOfLite(flags, process.env), cmdArgs);
} else if (command === "tui") {
  if (hasHelpFlag(cmdArgs)) {
    const { builtinHelp } = await import("@niwa-labs/cli");
    console.log(builtinHelp("tui") ?? "");
    process.exit(0);
  }
  const home = homeOfLite(flags, process.env);
  const token = tokenOfLite(home);
  const { runTui } = await import("@niwa-labs/tui");
  const code = await runTui(cmdArgs, { home, ...(token === undefined ? {} : { token }) });
  process.exit(code);
} else if (command === "integrate") {
  if (hasHelpFlag(cmdArgs)) {
    const { builtinHelp } = await import("@niwa-labs/cli");
    console.log(builtinHelp("integrate") ?? "");
    process.exit(0);
  }
  const { runIntegrate } = await import("@niwa-labs/cli");
  const result = runIntegrate(cmdArgs, {
    home: homedir(),
    cwd: process.cwd(),
    niwaHome: flags.some((f) => f === "--home" || f.startsWith("--home=")) ? homeOfLite(flags, process.env) : undefined,
  });
  (result.code === 0 ? console.log : console.error)(result.output);
  process.exit(result.code);
} else if (command === "mcp") {
  if (hasHelpFlag(cmdArgs)) {
    const { builtinHelp } = await import("@niwa-labs/cli");
    console.log(builtinHelp("mcp") ?? "");
    process.exit(0);
  }
  const { MCP_USAGE, parseMcpFlags, runMcp } = await import("../src/mcp.ts");
  const parsed = parseMcpFlags(cmdArgs, process.env);
  if (parsed === undefined) {
    console.error(MCP_USAGE);
    process.exit(2);
  }
  await runMcp(homeOfLite(flags, process.env), process.env, parsed.catalog, parsed.profile, parsed.allowBlocking);
} else if (command === "web") {
  if (hasHelpFlag(cmdArgs)) {
    const { builtinHelp } = await import("@niwa-labs/cli");
    console.log(builtinHelp("web") ?? "");
    process.exit(0);
  }
  const { portOf, runWeb } = await import("../src/web.ts");
  const port = portOf(cmdArgs);
  if (port === undefined) {
    console.error("usage: niwa web [--port N]  (N between 0 and 65535)");
    process.exit(2);
  }
  await runWeb(homeOfLite(flags, process.env), port, process.env);
} else if (command === "serve") {
  if (hasHelpFlag(cmdArgs)) {
    const { builtinHelp } = await import("@niwa-labs/cli");
    console.log(builtinHelp("serve") ?? "");
    process.exit(0);
  }
  const detach = rest[1] === "-d";
  const file = rest[detach ? 2 : 1];
  if (file === undefined) {
    console.error("usage: niwa serve [-d] <composition.ts>");
    process.exit(2);
  }
  const { serveComposition, serveDetached } = await import("../src/serve.ts");
  if (detach) {
    const started = await serveDetached({ file, home: homeOfLite(flags, process.env), entry: import.meta.path });
    (started.code === 0 ? console.log : console.error)(started.output);
    process.exit(started.code);
  }
  try {
    await serveComposition({ file, home: homeOfLite(flags, process.env) });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
} else {
  const home = homeOfLite(flags, process.env);
  // Zero-Zod fast paths for status, stop, and direct machine JSON action calls.
  if (
    (command === "status" || command === STATUS_ACTION) &&
    !hasHelpFlag(cmdArgs) &&
    (parseFastStatusArgs(cmdArgs, json) !== undefined || (json && cmdArgs.length === 2 && cmdArgs[0] === "--json"))
  ) {
    await runFastStatus(home, json, cmdArgs, { agent: globalAgent, human: globalHuman });
  }
  if (
    (command === "stop" || command === STOP_ACTION) &&
    (cmdArgs.length === 0 || (json && cmdArgs.length === 2 && cmdArgs[0] === "--json"))
  ) {
    await runFastStop(home, json, cmdArgs);
  }
  if (
    json &&
    command !== "log" &&
    command !== "agent" &&
    command !== "wait" &&
    command !== "status" &&
    command !== STATUS_ACTION &&
    command !== "stop" &&
    command !== STOP_ACTION &&
    (cmdArgs.length === 0 || (cmdArgs.length === 2 && cmdArgs[0] === "--json"))
  ) {
    await runFastJsonAction(home, command, cmdArgs);
  }

  const token = tokenOfLite(home);
  const { run } = await import("@niwa-labs/cli");
  const result = await run(
    {
      home,
      ...(token === undefined ? {} : { token }),
      command,
      args: cmdArgs,
      json,
    },
    (text) => console.log(text),
  );
  if (result.code !== 0) {
    console.error(result.output);
    if (result.errorCode !== undefined) console.error(`(${result.errorCode})`);
  } else if (result.output !== "") {
    console.log(result.output);
  }
  process.exit(result.code);
}
