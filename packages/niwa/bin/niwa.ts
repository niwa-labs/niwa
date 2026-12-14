#!/usr/bin/env bun
// The `niwa` command. Razor-thin lazy dispatcher: top-level imports are strictly `node:*` and
// `@niwa-labs/client/lite` so fast paths (`status`, `stop`, `insert report`, and direct `--json`
// action calls) execute without loading `zod`, `@niwa-labs/cli`, `@niwa-labs/host`,
// `@niwa-labs/web`, `@niwa-labs/mcp`, or any `@niwa-labs/harness-*` package.
//
// Usage: bun bin/niwa.ts [--home <dir>] [--json] <command> [--field value ...]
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

interface StatusPluginView {
  readonly name: string;
  readonly version?: string;
  readonly summary?: Readonly<Record<string, number>>;
}

interface StatusView {
  readonly pid: number;
  readonly home: string;
  readonly seq: number;
  readonly plugins: readonly StatusPluginView[];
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
    if (argument.startsWith("--home=") || argument === "--json") {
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
      index += 1;
      continue;
    }
    if (arg.startsWith("--") && !arg.includes("=")) {
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        index += 1;
      }
    } else if (arg === "-n") {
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
  }
  if (obj["nextCursor"] !== undefined && (typeof obj["nextCursor"] !== "string" || obj["nextCursor"].length === 0)) {
    return false;
  }
  if (obj["hasMore"] !== undefined && obj["hasMore"] !== true) return false;
  return true;
}

function renderStatusLite(status: StatusView): string {
  const counts = (summary: Readonly<Record<string, number>>): string =>
    Object.entries(summary)
      .map(([name, count]) => `${name}=${String(count)}`)
      .join(" ");
  const labels = status.plugins.map((plugin) => {
    const version = plugin.version ?? "1";
    return version === "1" ? plugin.name : `${plugin.name}@${version}`;
  });
  const width = labels.reduce((max, label) => Math.max(max, label.length), 0);
  const lines = [
    `up  pid ${String(status.pid)}  ${status.home}  journal seq ${String(status.seq)}`,
    ...status.plugins.map((plugin, index) => {
      const label = labels[index]!;
      const suffix = plugin.summary === undefined ? "" : counts(plugin.summary);
      return suffix === "" ? label : `${label.padEnd(width)}  ${suffix}`;
    }),
  ];
  if (status.nextCursor !== undefined) lines.push(`nextCursor: ${status.nextCursor}`);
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

async function runFastStatus(home: string, json: boolean, cmdArgs: readonly string[]): Promise<never> {
  const token = tokenOfLite(home);
  let api: Awaited<ReturnType<typeof connectLite>>;
  try {
    api = await connectLite({ home, id: CLI_CLIENT_ID, ...(token === undefined ? {} : { token }) });
  } catch (error) {
    if (isHostDownError(error)) failHostDown(home);
    throw error;
  }
  try {
    if (json) {
      const input = cmdArgs.length === 2 ? await parseDirectJsonInput(cmdArgs[1]!) : {};
      const result = await api.call(STATUS_ACTION, input);
      console.log(JSON.stringify(result ?? null));
      await api.close().catch(() => undefined);
      process.exit(0);
    }
    const first = await api.call(STATUS_ACTION, { limit: 100 });
    if (isStatusView(first)) {
      const plugins = [...first.plugins];
      let cursor = first.nextCursor;
      while (cursor !== undefined) {
        const next = await api.call(STATUS_ACTION, { limit: 100, cursor });
        if (!isStatusView(next)) break;
        plugins.push(...next.plugins);
        cursor = next.nextCursor;
      }
      console.log(
        renderStatusLite({
          ...first,
          plugins,
          nextCursor: undefined,
          hasMore: undefined,
        }),
      );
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

if (command === undefined) {
  const home = homeOfLite(flags, process.env);
  const { usageAt } = await import("@niwa-labs/cli");
  console.error(await usageAt(home, tokenOfLite(home)));
  process.exit(2);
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
} else if (command === "insert") {
  await runFastInsert(homeOfLite(flags, process.env), cmdArgs);
} else if (command === "mcp") {
  if (hasHelpFlag(cmdArgs)) {
    const { builtinHelp } = await import("@niwa-labs/cli");
    console.log(builtinHelp("mcp") ?? "");
    process.exit(0);
  }
  const { MCP_USAGE, catalogModeOf, runMcp } = await import("../src/mcp.ts");
  const catalog = catalogModeOf(cmdArgs, process.env);
  if (catalog === undefined) {
    console.error(MCP_USAGE);
    process.exit(2);
  }
  await runMcp(homeOfLite(flags, process.env), process.env, catalog);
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
    (cmdArgs.length === 0 || (json && cmdArgs.length === 2 && cmdArgs[0] === "--json"))
  ) {
    await runFastStatus(home, json, cmdArgs);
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
