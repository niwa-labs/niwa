/**
 * index.ts — the commands of the CLI, generated from the list of actions.
 *
 * The list of actions is the single source for three things: the MCP tools an agent sees, the
 * commands of the CLI, and niwa's self-description. This module
 * keeps no list of its own: the commands are built from what `describe()` says, every time the
 * CLI runs.
 *
 * So a plugin that declares a new action has a command at once, with no change here.
 *
 * The command of an action is its own name:
 *
 *     niwa telegram.send --chat 42 --text "hello"
 *     niwa telegram.send --json '{"chat": 42, "text": "hello"}'
 *
 * The fields and their types come from the action's input schema.
 *
 * The caller is bound by the transport, never by an argument: the CLI connects with its own id,
 * and the host names the caller from the connection.
 */

import { homedir } from "node:os";
import { join } from "node:path";

import { z } from "zod";
import {
  CAUSES_ACTION,
  CausesOutput,
  connect,
  livingHolderPid,
  DescriptionOutput,
  RecordList,
  RecordsOutput,
  STATUS_ACTION,
  STOP_ACTION,
  TRACE_ACTION,
  TracedRecordSummaryOutput,
  TracedRecordsOutput,
  withWorkingDirectory,
} from "@niwa-labs/client";
import type {
  DescribeOptions,
  Description,
  PartialActionDescription,
  PartialDescription,
  Token,
} from "@niwa-labs/core";
import type { NiwaApi } from "@niwa-labs/client";
import { runAgentCommand } from "./agent.ts";
import {
  builtinHelp,
  publicCliActions,
  renderActionHelp,
  renderHelpTopic,
  renderOverview,
  wantsHelp,
} from "./help.ts";
import { LogUsage, log } from "./log.ts";
import { WaitUsage, renderWaitResult, wait } from "./wait.ts";
import {
  isStatusView,
  renderCauses,
  renderDescription,
  renderRecords,
  renderStatus,
  renderTrace,
  renderValue,
  type Format,
} from "./render.ts";

export { AGENT_USAGE, callerSession, runAgentCommand } from "./agent.ts";
export type { AgentCommandContext, AgentCommandResult, CallerSession } from "./agent.ts";
export {
  INLINE_ACTIONS_LIMIT,
  builtinHelp,
  publicCliActions,
  renderActionHelp,
  renderAllActions,
  renderHelpTopic,
  renderOverview,
  wantsHelp,
} from "./help.ts";
export { INSERT_REPORT, INSERT_USAGE, runInsert } from "./insert.ts";
export {
  INTEGRATE_USAGE,
  buildMcpbManifest,
  claudeStatuslineCommand,
  runIntegrate,
  type IntegrateAction,
  type IntegrateContext,
  type IntegrateTarget,
  type ShellKind,
} from "./integrate.ts";
export { log } from "./log.ts";
export {
  DEFAULT_WAIT_TIMEOUT_MS,
  WAIT_USAGE,
  WaitUsage,
  parseDurationMs,
  parseWaitArgs,
  renderWaitResult,
  targetKindOf,
  wait,
} from "./wait.ts";
export type { ParsedWaitTarget, WaitOptions, WaitResult, WaitTargetKind } from "./wait.ts";
export { isStatusView, logLine, renderStatus, renderStatusAgent } from "./render.ts";
export type { StatusPluginView, StatusView } from "./render.ts";
export { SKILL_NAME, installedText, listShippedSkills, skillFile, skillText } from "./skill/install.ts";
export { SKILL_USAGE, runSkill } from "./skill/command.ts";
export type { RunSkillOptions, SkillContext, SkillKind, SkillRoots } from "./skill/command.ts";
export * from "./update/index.ts";

/** What one run of the CLI did. */
export interface CliResult {
  /** The text to print: what a person reads, or what a machine reads under `--json`. */
  readonly output: string;
  /** The exit code: zero when the command did what it was asked. */
  readonly code: number;
  /** The code of the error the host refused with, when it refused. */
  readonly errorCode?: string;
}

/**
 * The commands the CLI answers itself: the ones that are about the CLI, not about the host.
 *
 * Every other command is an action the host declares, and the observation actions of the core
 * are actions like any other: `niwa records.read`, `niwa trace` and `niwa causes` are commands
 * because the host declares them, not because the CLI knows them.
 *
 * `log` is the one that is about the CLI: it is `niwa.records.search` shown the way a person reads a log,
 * and followed by reading again. `agent attach` reads the session it runs in from its environment, which
 * no action can see.
 */
const BUILTIN = ["serve", "help", "log", "agent", "wait"] as const;

/** One builtin command. */
export type Builtin = (typeof BUILTIN)[number];

/** The arguments of one run of the CLI. */
export interface CliArgs {
  /** The home of the host: from `--home`, from `NIWA_HOME`, or `~/.niwa`. */
  readonly home: string;
  /** The command: an action name, or a builtin. */
  readonly command: string;
  /** The rest of the command line: the fields of the action, or the options of the builtin. */
  readonly args: string[];
  /** True when the machine form was asked for. */
  readonly json: boolean;
  /** Who the CLI is: `NIWA_ID` when the command runs in a session, else the owner's own token. */
  readonly token?: Token;
  /** The environment the command runs in: the process's own when absent. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The directory the command runs in: the process's own when absent. */
  readonly cwd?: string;
}

/**
 * The home of the host: `--home`, else `NIWA_HOME`, else `~/.niwa`.
 *
 * The order is the one a person expects: what was said, then the environment, then the place
 * niwa keeps its home by default.
 */
export function homeOf(argv: string[], env: Record<string, string | undefined>): string {
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--home") {
      const value = argv[index + 1];
      if (value !== undefined) return value;
    }
    if (argument?.startsWith("--home=")) {
      return argument.slice("--home=".length);
    }
  }
  const fromEnv = env["NIWA_HOME"];
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  return join(homedir(), ".niwa");
}

/**
 * The input of an action, from the command line.
 *
 * `--field value` is read in the type the schema gives the field (number, integer, boolean,
 * array, object; a string otherwise), and every flag names the field of the same name, so an action
 * with a field called `input` takes `--input`. `--json '{...}'` gives the whole input at once;
 * fields named after it win over it. (`--json -` reads the JSON from stdin: see `withStdinJson`.)
 *
 * An action that takes a `box` takes `--allow <item>` and `--only <item>` for it, each as often as
 * there are items: `--allow bun --allow write:../artifacts` adds to the host's default, `--only read:.`
 * puts these instead. An item is a profile's name, `project`, `toolchains`, or `read:`, `write:` or
 * `net:` and a place.
 */
export function inputOf(action: PartialActionDescription, args: string[]): Record<string, unknown> {
  const properties = (action.input as { properties?: Record<string, unknown> } | undefined)?.properties;
  // An input that takes keys besides its fields (the options block of a harness's kind) says what they hold.
  const additional = (action.input as { additionalProperties?: unknown } | undefined)?.additionalProperties;
  const others = typeof additional === "object" && additional !== null ? additional : undefined;
  const input: Record<string, unknown> = {};

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--json") {
      const text = args[index + 1];
      if (text === undefined) throw new CliError("--json needs the JSON as its next argument");
      const parsed = parseJson(text);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new CliError("--json must hold an object");
      }
      Object.assign(input, parsed);
      index += 1;
      continue;
    }
    if (argument === undefined || !argument.startsWith("--")) {
      throw new CliError(`unexpected argument "${String(argument)}"`);
    }
    if ((argument === "--allow" || argument === "--only") && properties !== undefined && Object.hasOwn(properties, "box")) {
      const text = args[index + 1];
      if (text === undefined || text.startsWith("--")) throw new CliError(`${argument} needs an item: a profile, project, toolchains, read:<path>, write:<path> or net:<host>`);
      boxItem(input, argument.slice(2) as "allow" | "only", text);
      index += 1;
      continue;
    }
    const written = argument.slice(2);
    // `--timeout-ms` is the field `timeoutMs`: the dashed form is the one a command line reads in.
    // A key that is no field, in an input that takes such keys, is taken as it is written.
    const name =
      properties !== undefined && !Object.hasOwn(properties, written) && (others === undefined || Object.hasOwn(properties, camelCase(written)))
        ? camelCase(written)
        : written;
    if (properties !== undefined && !Object.hasOwn(properties, name) && others === undefined) {
      const hint = written === "input" ? " (the whole input as JSON is --json)" : "";
      throw new CliError(
        `${action.name} has no field "${written}"${hint}; its fields are: ${Object.keys(properties).join(", ")}`,
      );
    }
    const value = args[index + 1];
    // A flag (a boolean field) with no value after it is true: `--wait`.
    const field = properties !== undefined && Object.hasOwn(properties, name) ? properties[name] : others;
    if (typesOf(field).includes("boolean") && (value === undefined || value.startsWith("--"))) {
      Object.defineProperty(input, name, { value: true, enumerable: true, writable: true, configurable: true });
      continue;
    }
    if (value === undefined) throw new CliError(`--${name} needs a value`);
    index += 1;
    if (name === "box" && input["box"] !== undefined) {
      throw new CliError("cannot combine --box with --allow or --only");
    }
    Object.defineProperty(input, name, {
      value: typedValue(field, value),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return input;
}

/** One item of `--allow` or `--only`, added to the `box` of an input. */
function boxItem(input: Record<string, unknown>, mode: "allow" | "only", text: string): void {
  if (input["box"] !== undefined && (typeof input["box"] !== "object" || input["box"] === null)) {
    throw new CliError("cannot combine --box with --allow or --only");
  }
  const box = (input["box"] ?? {}) as { allow?: unknown[]; only?: unknown[] };
  const other = mode === "allow" ? "only" : "allow";
  if (box[other] !== undefined) throw new CliError("a box takes --allow or --only, not both");
  const kind = /^(read|write|net):(.+)$/.exec(text);
  const item = kind === null ? text : { [kind[1] as string]: kind[2] };
  input["box"] = { [mode]: [...(box[mode] ?? []), item] };
}

/** The arguments with `--json -` replaced by the JSON read from stdin. */
export async function withStdinJson(args: string[], readStdin: () => Promise<string>): Promise<string[]> {
  const at = args.findIndex((argument, index) => argument === "--json" && args[index + 1] === "-");
  if (at < 0) return args;
  const copy = [...args];
  copy[at + 1] = await readStdin();
  return copy;
}

/** `timeout-ms` as `timeoutMs`. */
function camelCase(name: string): string {
  return name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

/** The JSON of the command line, or a CliError that says what was wrong. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new CliError(`"${text}" is not valid JSON`);
  }
}

/** The types a field may have, from its schema: `type`, or the branches of `anyOf`/`oneOf`. */
function typesOf(schema: unknown): string[] {
  if (schema === null || typeof schema !== "object") return [];
  const holder = schema as { type?: unknown; const?: unknown; anyOf?: unknown; oneOf?: unknown };
  if (typeof holder.type === "string") return [holder.type];
  if (Array.isArray(holder.type)) return holder.type.filter((t): t is string => typeof t === "string");
  if (holder.const !== undefined) return [holder.const === null ? "null" : typeof holder.const];
  const branches = [holder.anyOf, holder.oneOf].flatMap((b) => (Array.isArray(b) ? b : []));
  return branches.flatMap(typesOf);
}

/** A value read from the command line, in the type the schema says. */
function typedValue(schema: unknown, text: string): unknown {
  const types = typesOf(schema);
  if (types.includes("string")) {
    const trimmed = text.trim();
    if ((types.includes("object") && trimmed.startsWith("{")) || (types.includes("array") && trimmed.startsWith("["))) {
      return parseJson(text);
    }
    if (types.includes("boolean") && (trimmed === "true" || trimmed === "false")) {
      return trimmed === "true";
    }
    return text;
  }
  // A field of any type takes JSON when the text is JSON (an object, a list, a number), else the text.
  if (types.length === 0) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  if (types.includes("integer") || types.includes("number")) {
    const parsed = Number(text);
    const whole = types.includes("integer") && !types.includes("number");
    if (text.trim() === "" || !Number.isFinite(parsed) || (whole && !Number.isInteger(parsed))) {
      throw new CliError(`"${text}" is not ${whole ? "an integer" : "a number"}`);
    }
    return parsed;
  }
  if (types.includes("boolean")) {
    if (text === "true") return true;
    if (text === "false") return false;
    throw new CliError(`"${text}" is not a boolean (true or false)`);
  }
  if (types.includes("null") && text === "null") return null;
  return parseJson(text);
}

/** The name the CLI gives itself. Who it is comes from its token, not from this. */
const CLI_CLIENT_ID = "cli";

/** A failure of the CLI itself: the command line was wrong, or the host was not there. */
export class CliError extends Error {
  override name = "CliError";
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

/** Levenshtein edit distance between two short strings for command suggestions. */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  const curr = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j]!;
  }
  return prev[b.length]!;
}

/** Suggest the closest public command/action for a typo, or undefined when nothing is close. */
function suggestCommand(command: string, description: PartialDescription): string | undefined {
  const target = command.toLowerCase();
  const candidates = [
    ...BUILTIN,
    ...Object.keys(COMMAND_ALIASES),
    "glance",
    "tui",
    "statusline",
    "open",
    "hook",
    "integrate",
    "web",
    "mcp",
    "skill",
    "insert",
    "update",
    ...publicCliActions(description).map((entry) => String(entry.name)),
  ];
  const maxDistance = Math.max(2, Math.floor(target.length / 4));
  let best: string | undefined;
  let bestDist = maxDistance + 1;
  for (const candidate of candidates) {
    const dist = editDistance(target, candidate.toLowerCase());
    if (dist > 0 && dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

/**
 * Run one command against an already-connected `NiwaApi`.
 *
 * Uses targeted `describe({ action, parts: ["input"] })` for action commands so general flag
 * dispatch never compiles or transfers the full catalog; falls back to full `describe()` only
 * when the action is absent (to compute suggestions) or when running `help` / `usage`.
 */
export async function runWithApi(
  api: NiwaApi,
  args: CliArgs,
  out: (text: string) => void,
): Promise<CliResult> {
  const format: Format = args.json ? "json" : "text";
  try {
    let cachedDescription: Promise<Description> | undefined;
    const describeWithCache = ((opts?: DescribeOptions): Promise<Description | PartialDescription> => {
      if (opts === undefined) {
        cachedDescription ??= api.describe();
        return cachedDescription;
      }
      return api.describe(opts);
    }) as NiwaApi["describe"];
    const cachedApi: NiwaApi = new Proxy(api, {
      get(target, prop) {
        if (prop === "describe") return describeWithCache;
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    if (isBuiltin(args.command)) {
      return await runBuiltin(cachedApi, args, out);
    }
    const wanted = COMMAND_ALIASES[args.command] ?? args.command;
    let action: PartialActionDescription | undefined;
    try {
      const targeted = await api.describe({ action: wanted, parts: ["input"] });
      action = targeted.actions.find((entry) => entry.name === wanted);
    } catch {
      const full = await describeWithCache();
      action = full.actions.find((entry) => entry.name === wanted);
    }
    if (action === undefined) {
      const full = await describeWithCache();
      action = full.actions.find((entry) => entry.name === wanted);
    }
    if (action === undefined) {
      const full = await describeWithCache();
      const suggestion = suggestCommand(args.command, full);
      const hint = suggestion === undefined ? "" : ` Did you mean "${suggestion}"?`;
      throw new CliError(
        `there is no action "${args.command}" and no such command.${hint} ` +
          `Run "niwa help" to see what there is.`,
      );
    }
    if (wantsHelp(args.args, action)) {
      return {
        output: renderActionHelp(action, COMMAND_ALIASES[args.command] === undefined ? undefined : args.command),
        code: 0,
      };
    }
    const result = await runAction(cachedApi, action, args, format);
    if (action.name !== STOP_ACTION) return result;
    // The host answers before it closes: the command ends when the journal is free again.
    if (!(await untilDown(args))) {
      return { output: `the host did not stop within ${String(STOP_WAIT_MS / 1000)} s`, code: STOP_TIMEOUT };
    }
    return format === "json" ? result : { output: "stopped", code: 0 };
  } catch (error) {
    if (error instanceof CliError) {
      return { output: error.message, code: 1, errorCode: error.code };
    }
    const message = error instanceof Error ? error.message : String(error);
    const rawCode = error instanceof Error && "code" in error ? (error as { code?: unknown }).code : undefined;
    const code = typeof rawCode === "string" && rawCode.length > 0 ? rawCode : undefined;
    return { output: message, code: 1, errorCode: code };
  }
}

/**
 * Run one command of the CLI.
 *
 * The host is asked what it is, and the command is chosen from that answer: an action name is
 * an action, anything else is a builtin. Nothing here knows the names of the actions.
 *
 * `out` is where the command writes what it prints while it runs: the log prints its records
 * as they come, and the other commands answer at once.
 */
export async function run(args: CliArgs, out: (text: string) => void): Promise<CliResult> {
  if (args.command === "--help" || args.command === "-h") {
    return helpAt(args.home, [], args.token);
  }
  if (args.command === "help") {
    return helpAt(args.home, args.args, args.token);
  }
  if (wantsHelp(args.args)) {
    if (args.command === "log" || args.command === "agent" || args.command === "stop" || args.command === "wait") {
      return { output: builtinHelp(args.command) ?? "", code: 0 };
    }
    if (args.command === "status") {
      return helpAt(args.home, ["status"], args.token);
    }
  }
  let api: NiwaApi;
  try {
    api = await connect({ home: args.home, id: CLI_CLIENT_ID, ...(args.token === undefined ? {} : { token: args.token }) });
  } catch (error) {
    if (!isHostDown(error)) throw error;
    return { output: `no host is serving ${args.home} (start it with "niwa serve <composition>")`, code: HOST_DOWN };
  }
  try {
    return await runWithApi(api, args, out);
  } finally {
    await api.close().catch(() => undefined);
  }
}

/** The short commands of the actions a person types most. */
const COMMAND_ALIASES: Record<string, string> = { status: STATUS_ACTION, stop: STOP_ACTION };

/** How long `niwa stop` waits for the host to give the journal back. */
const STOP_WAIT_MS = 30_000;

/** The exit code of a `niwa stop` whose host did not stop in time. */
export const STOP_TIMEOUT = 4;

/** Wait until the host that was asked to stop has let go of the journal; false when it did not in time. */
async function untilDown(args: CliArgs): Promise<boolean> {
  const deadline = Date.now() + STOP_WAIT_MS;
  while (livingHolderPid(args.home) !== undefined) {
    if (Date.now() >= deadline) return false;
    await Bun.sleep(100);
  }
  return true;
}

/** The exit code of a command that found no host: apart from 1, a command the host refused. */
export const HOST_DOWN = 3;

/** Did the connection fail because nothing listens at the home: no socket, or one nobody holds? */
function isHostDown(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return code === "ENOENT" || code === "ECONNREFUSED";
}

/** True for the names the CLI itself answers. */
function isBuiltin(command: string): command is Builtin {
  return (BUILTIN as readonly string[]).includes(command);
}

/**
 * Run one action of the host as a command.
 *
 * The fields come from the action's schema, so the CLI knows nothing about the action. What the
 * action answers with is printed as it is, unless the answer is a list of records: those are
 * printed the way a person reads records.
 */
async function runAction(
  api: NiwaApi,
  action: PartialActionDescription,
  args: CliArgs,
  format: Format,
): Promise<CliResult> {
  const input = withWorkingDirectory(
    action.input,
    inputOf(action, await withStdinJson(args.args, () => Bun.stdin.text())),
    undefined,
    { fillCwd: action.effect !== "read" },
  );
  if (
    action.name === STATUS_ACTION &&
    format === "text" &&
    input["limit"] === undefined &&
    input["cursor"] === undefined
  ) {
    const first = await api.call(action.name, { ...input, limit: 100 });
    if (isStatusView(first)) {
      if (first.plugins !== undefined) {
        const plugins = [...first.plugins];
        let cursor = first.nextCursor;
        while (cursor !== undefined) {
          const next = await api.call(action.name, { ...input, limit: 100, cursor });
          if (!isStatusView(next) || next.plugins === undefined) break;
          plugins.push(...next.plugins);
          cursor = next.nextCursor;
        }
        return {
          output: renderStatus({
            ...first,
            plugins,
            nextCursor: undefined,
            hasMore: undefined,
          }),
          code: 0,
        };
      }
      return { output: renderStatus(first), code: 0 };
    }
  }
  const result = await api.call(action.name, input);
  return { output: renderAnswer(result, format, action.name), code: 0 };
}

/**
 * What an action answered with, as it is printed.
 *
 * A list of records is printed the way a person reads records; a list of traced records is
 * printed with the depth each was found at. A description is printed as the list of actions and
 * record types it is. Anything else is printed as the value it is, so the machine form is the
 * value itself.
 */
const TracedRecordArray = z.array(TracedRecordSummaryOutput);

export function renderAnswer(value: unknown, format: Format, action?: string): string {
  if (format === "json") return JSON.stringify(value ?? null);
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if ("actions" in obj || "types" in obj) {
      const description = DescriptionOutput.safeParse(value);
      if (description.success) return renderDescription(description.data);
    }
  }
  if (isStatusView(value)) return renderStatus(value);
  const read = RecordsOutput.safeParse(value);
  if (read.success) {
    const lines = [renderRecords(read.data.records), `next: ${String(read.data.next)}`];
    if (read.data.nextCursor !== undefined) lines.push(`nextCursor: ${read.data.nextCursor}`);
    if (read.data.chunk !== undefined) lines.push(read.data.chunk.text);
    return lines.join("\n");
  }
  if (action === CAUSES_ACTION) {
    const pagedCauses = CausesOutput.safeParse(value);
    if (pagedCauses.success) return renderCauses(pagedCauses.data);
    const causes = RecordList.safeParse(value);
    if (causes.success) return renderCauses(causes.data);
  }
  const pagedTrace = TracedRecordsOutput.safeParse(value);
  if (pagedTrace.success && (pagedTrace.data.nodes.length > 0 || action === TRACE_ACTION)) {
    return renderTrace(pagedTrace.data);
  }
  const tracedArray = TracedRecordArray.safeParse(value);
  if (tracedArray.success && (tracedArray.data.length > 0 || action === TRACE_ACTION)) {
    return renderTrace(tracedArray.data);
  }
  const records = RecordList.safeParse(value);
  if (records.success) return renderRecords(records.data);
  return renderValue(value, format);
}

/** Run one of the built-in commands. */
async function runBuiltin(
  api: NiwaApi,
  args: CliArgs,
  out: (text: string) => void,
): Promise<CliResult> {
  switch (args.command) {
    case "help": {
      const description = await api.describe();
      const shown = renderHelpTopic(description, args.args, COMMAND_ALIASES);
      return { output: shown.output, code: shown.ok ? 0 : 1 };
    }
    case "log": {
      try {
        await log(api, args.args, args.json, process.stdout.columns ?? 160, out);
      } catch (error) {
        if (error instanceof LogUsage) throw new CliError(error.message);
        throw error;
      }
      return { output: "", code: 0 };
    }
    case "agent": {
      const done = await runAgentCommand(api, args.args, { env: args.env ?? process.env, cwd: args.cwd ?? process.cwd() });
      if (!done.ok) throw new CliError(done.reason);
      return { output: args.json ? JSON.stringify(done.answer ?? null) : done.answer.briefing, code: 0 };
    }
    case "wait": {
      try {
        const done = await wait(api, args.args, args.json);
        return { output: done.json ? JSON.stringify(done.result) : renderWaitResult(done.result), code: 0 };
      } catch (error) {
        if (error instanceof WaitUsage) throw new CliError(error.message);
        throw error;
      }
    }
    default:
      throw new CliError(`there is no command "${args.command}"`);
  }
}

/**
 * What the CLI says when it is asked what it can do.
 *
 * The commands are derived from the host's live description (excluding internal and generated
 * action families). Without a host, the built-in commands are still shown with an offline note.
 */
export async function usage(api?: NiwaApi): Promise<string> {
  const description = api === undefined ? undefined : await api.describe();
  return renderOverview(description);
}

/** The usage for a run with no command: the host's own overview when a host answers, else offline commands. */
export async function usageAt(home: string, token?: Token): Promise<string> {
  try {
    const api = await connect({ home, id: CLI_CLIENT_ID, ...(token === undefined ? {} : { token }) });
    try {
      return await usage(api);
    } finally {
      await api.close().catch(() => undefined);
    }
  } catch {
    return usage();
  }
}

/**
 * Resolve `niwa help [args...]` (and `--help` / `-h`), falling back to offline help when the host
 * is down and the request is either top-level help or a built-in CLI command.
 */
export async function helpAt(home: string, args: readonly string[] = [], token?: Token): Promise<CliResult> {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    return { output: builtinHelp("help") ?? renderOverview(), code: 0 };
  }
  const singleTopic = args.length === 1 ? args[0]! : undefined;
  const offlineBuiltin =
    singleTopic !== undefined && singleTopic.toLowerCase() !== "status" ? builtinHelp(singleTopic) : undefined;
  if (offlineBuiltin !== undefined && singleTopic !== undefined && !singleTopic.includes(".")) {
    return { output: offlineBuiltin, code: 0 };
  }

  let api: NiwaApi | undefined;
  try {
    api = await connect({ home, id: CLI_CLIENT_ID, ...(token === undefined ? {} : { token }) });
  } catch (error) {
    if (!isHostDown(error)) throw error;
    if (args.length === 0) return { output: renderOverview(), code: 0 };
    const fallback = singleTopic === undefined ? undefined : builtinHelp(singleTopic);
    if (fallback !== undefined) return { output: fallback, code: 0 };
    return { output: `no host is serving ${home} (start it with "niwa serve <composition>")`, code: HOST_DOWN };
  }

  try {
    if (
      singleTopic !== undefined &&
      singleTopic !== "--all" &&
      singleTopic !== "-a" &&
      singleTopic !== "--help" &&
      singleTopic !== "-h"
    ) {
      const lower = singleTopic.toLowerCase();
      const aliased = COMMAND_ALIASES[lower];
      const wanted = aliased ?? singleTopic;
      try {
        const targeted = await api.describe({ action: wanted, parts: ["input"] });
        const found = targeted.actions.find((entry) => entry.name === wanted);
        if (found !== undefined) {
          return { output: renderActionHelp(found, aliased === undefined ? undefined : lower), code: 0 };
        }
      } catch {
        // Older host rejected filtered wire `describe`: fall through to full `describe()`.
      }
    }
    const description = await api.describe();
    const shown = renderHelpTopic(description, args, COMMAND_ALIASES);
    return { output: shown.output, code: shown.ok ? 0 : 1 };
  } finally {
    await api.close().catch(() => undefined);
  }
}

