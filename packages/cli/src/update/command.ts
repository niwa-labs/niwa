/**
 * command.ts — CLI entry point, argument parsing, rendering, interactive confirmation, and TTY
 * spinner progress for `niwa update`.
 */

import { createInterface } from "node:readline/promises";
import { stripVTControlCharacters } from "node:util";

import { detectCallerMode } from "@niwa-labs/adapters/lite";

import {
  NiwaUpdateApplication,
  type NiwaUpdateOutcome,
  type NiwaUpdatePlan,
  type UpdatePhase,
  type UpdateScope,
} from "./application.ts";
import { isDistTag } from "./version.ts";

export const UPDATE_USAGE =
  "niwa update [--check] [--yes] [--tag <tag>] [--only all|cli|home|core|plugins] [--registry <url>] [--restart] [--force] [--composition <file>] [--json]";

const VALID_SCOPES = new Set<UpdateScope>(["all", "cli", "home", "core", "plugins"]);
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const SPINNER_INTERVAL_MS = 80;
const OUTPUT_MAX_LEN = 72;

export interface ParsedUpdateArgs {
  readonly check: boolean;
  readonly yes: boolean;
  readonly tag: string;
  readonly only: UpdateScope;
  readonly registry?: string;
  readonly restart: boolean;
  readonly force: boolean;
  readonly compositionFile?: string;
  readonly json: boolean;
  readonly agent: boolean;
  readonly human: boolean;
}

export class UpdateUsageError extends Error {
  override name = "UpdateUsageError";
}

export interface RunUpdateCommandOptions {
  readonly home: string;
  readonly globalJson?: boolean;
  readonly globalAgent?: boolean;
  readonly globalHuman?: boolean;
  readonly interactive?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly entryFile?: string;
  readonly application?: NiwaUpdateApplication;
  readonly confirm?: (prompt: string) => Promise<boolean>;
  readonly write?: (text: string) => void;
  readonly writeErr?: (text: string) => void;
}

/** Parse CLI flags passed after `niwa update`. */
export function parseUpdateArgs(
  args: readonly string[],
  defaults: { readonly json?: boolean; readonly agent?: boolean; readonly human?: boolean } = {},
): ParsedUpdateArgs {
  let check = false;
  let yes = false;
  let tag = "latest";
  let only: UpdateScope = "all";
  let registry: string | undefined;
  let restart = false;
  let force = false;
  let compositionFile: string | undefined;
  let json = defaults.json === true;
  let agent = defaults.agent === true;
  let human = defaults.human === true;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--check" || arg === "--dry-run") {
      check = true;
    } else if (arg === "-y" || arg === "--yes") {
      yes = true;
    } else if (arg === "--restart") {
      restart = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--agent") {
      agent = true;
    } else if (arg === "--human") {
      human = true;
    } else if (arg === "--tag" || arg.startsWith("--tag=")) {
      const value = arg === "--tag" ? args[++i] : arg.slice("--tag=".length);
      if (!value || !isDistTag(value)) {
        throw new UpdateUsageError(`--tag needs a valid npm dist-tag (e.g. latest, next)`);
      }
      tag = value.trim();
    } else if (arg === "--only" || arg.startsWith("--only=")) {
      const value = arg === "--only" ? args[++i] : arg.slice("--only=".length);
      if (!value || !VALID_SCOPES.has(value as UpdateScope)) {
        throw new UpdateUsageError(`--only must be one of: all, cli, home, core, plugins`);
      }
      only = value as UpdateScope;
    } else if (arg === "--registry" || arg.startsWith("--registry=")) {
      const value = arg === "--registry" ? args[++i] : arg.slice("--registry=".length);
      if (!value) {
        throw new UpdateUsageError("--registry needs a URL");
      }
      registry = value.trim();
    } else if (arg === "--composition" || arg.startsWith("--composition=")) {
      const value = arg === "--composition" ? args[++i] : arg.slice("--composition=".length);
      if (!value) {
        throw new UpdateUsageError("--composition needs a file path");
      }
      compositionFile = value.trim();
    } else {
      throw new UpdateUsageError(`unexpected argument "${arg}"\nusage: ${UPDATE_USAGE}`);
    }
  }

  if (agent && human) {
    throw new UpdateUsageError("cannot combine --agent and --human");
  }

  return {
    check,
    yes,
    tag,
    only,
    ...(registry === undefined ? {} : { registry }),
    restart,
    force,
    ...(compositionFile === undefined ? {} : { compositionFile }),
    json,
    agent,
    human,
  };
}

function sourceLabel(kind: NiwaUpdatePlan["cli"]["source"]["kind"]): string {
  switch (kind) {
    case "staged-client":
      return "staged client";
    case "home-local":
      return "home workspace";
    case "source-build":
      return "source checkout";
    case "manual":
      return "manual";
    default:
      return kind.replace("-global", "");
  }
}

/** Render a concise human-readable plan showing CLI and home package versions. */
export function renderUpdatePlanHuman(plan: NiwaUpdatePlan): string {
  const lines: string[] = [];

  // CLI status line.
  if (plan.cli.status !== "excluded") {
    const src = sourceLabel(plan.cli.source.kind);
    if (plan.cli.status === "update") {
      lines.push(`CLI (${src}): ${plan.cli.currentVersion} -> ${plan.cli.targetVersion} (@${plan.tag})`);
    } else if (plan.cli.status === "current") {
      lines.push(`CLI (${src}): ${plan.cli.currentVersion} (up to date on @${plan.tag})`);
    } else if (plan.cli.status === "ahead") {
      lines.push(`CLI (${src}): ${plan.cli.currentVersion} (ahead of @${plan.tag} ${plan.cli.targetVersion})`);
    } else if (plan.cli.status === "covered-by-home") {
      lines.push(`CLI (${src}): ${plan.cli.currentVersion} (updated with home workspace)`);
    } else if (plan.cli.status === "skipped-source") {
      lines.push(`CLI (${src}): ${plan.cli.currentVersion} — ${plan.cli.reason}`);
    } else if (plan.cli.status === "skipped-manual") {
      lines.push(`CLI (${src}): ${plan.cli.currentVersion} — run "${plan.cli.command}" to update manually`);
    } else if (plan.cli.status === "error") {
      lines.push(`CLI (${src}): error — ${plan.cli.reason}`);
    }
  }

  // Home workspace section.
  if (plan.only !== "cli") {
    if (!plan.home.present) {
      lines.push(`Home (${plan.home.home}): no package.json found`);
    } else if (plan.home.packages.length === 0) {
      lines.push(`Home (${plan.home.home}): no managed @niwa-labs packages declared`);
    } else {
      const active = plan.home.packages.filter((p) => p.status !== "excluded");
      const updates = active.filter((p) => p.status === "update");
      const errors = active.filter((p) => p.status === "error");
      const locals = active.filter((p) => p.status === "local-override");
      const upToDate = active.filter((p) => p.status === "current" || p.status === "ahead");

      lines.push(
        `Home (${plan.home.home}): ${String(updates.length)} update(s), ${String(upToDate.length)} current` +
          (locals.length > 0 ? `, ${String(locals.length)} local` : "") +
          (errors.length > 0 ? `, ${String(errors.length)} error(s)` : ""),
      );

      const showRows = active.filter((p) => p.status !== "current");
      if (showRows.length > 0) {
        const width = showRows.reduce((max, item) => Math.max(max, item.name.length), 0);
        for (const item of showRows) {
          const pad = item.name.padEnd(width);
          if (item.status === "update") {
            lines.push(`  ${pad}  ${item.currentVersion ?? "missing"} -> ${item.targetVersion}`);
          } else if (item.status === "ahead") {
            lines.push(`  ${pad}  ${item.currentVersion} (ahead of ${item.targetVersion})`);
          } else if (item.status === "local-override") {
            lines.push(`  ${pad}  skipped (${item.reason})`);
          } else if (item.status === "error") {
            lines.push(`  ${pad}  error: ${item.reason}`);
          }
        }
      }
    }
  }

  if (plan.host.running) {
    const ver = plan.host.version ? ` v${plan.host.version}` : "";
    const runs =
      plan.host.activeWorkflowRuns !== undefined && plan.host.activeWorkflowRuns > 0
        ? `, ${String(plan.host.activeWorkflowRuns)} active workflow(s)`
        : "";
    lines.push(`Host: running (pid ${String(plan.host.pid ?? "?")}${ver}${runs})`);
  }

  return lines.join("\n");
}

/** Render compact agent-friendly output (zero decorative box drawing). */
export function renderUpdatePlanAgent(plan: NiwaUpdatePlan): string {
  const lines: string[] = [
    `tag=${plan.tag} updates=${plan.hasUpdates ? "yes" : "no"} cli=${plan.cli.status}:${plan.cli.currentVersion}${plan.cli.targetVersion ? `->${plan.cli.targetVersion}` : ""} host=${plan.host.running ? `up:${plan.host.version ?? "?"}` : "down"}`,
  ];
  for (const pkg of plan.home.packages) {
    if (pkg.status === "update") {
      lines.push(`pkg=${pkg.name} ${pkg.currentVersion ?? "missing"}->${pkg.targetVersion}`);
    } else if (pkg.status === "error") {
      lines.push(`pkg=${pkg.name} error=${JSON.stringify(pkg.reason ?? "failed")}`);
    }
  }
  return lines.join("\n");
}

/** Render human-readable update completion summary. */
export function renderUpdateOutcomeHuman(outcome: NiwaUpdateOutcome): string {
  const lines: string[] = [];
  if (!outcome.applied) {
    lines.push("No updates were applied.");
    return lines.join("\n");
  }
  if (outcome.updatedHomePackages.length > 0) {
    lines.push(`Updated ${String(outcome.updatedHomePackages.length)} home package(s).`);
  }
  if (outcome.cliUpdated && outcome.cliVersion) {
    lines.push(`Updated Niwa CLI to ${outcome.cliVersion}.`);
  }
  if (outcome.hostRestart?.restarted) {
    const ver = outcome.hostRestart.version ? ` (v${outcome.hostRestart.version})` : "";
    lines.push(`Restarted host (pid ${String(outcome.hostRestart.pid ?? "?")}${ver}).`);
  } else if (outcome.hostRestart && !outcome.hostRestart.restarted && outcome.hostRestart.skippedReason) {
    lines.push(`Host not restarted: ${outcome.hostRestart.skippedReason}`);
  } else if (outcome.restartRecommended) {
    const ver = outcome.hostVersionBefore ? ` v${outcome.hostVersionBefore}` : "";
    lines.push(
      `Host pid ${String(outcome.hostPid ?? "?")} is still running${ver}. ` +
        `Run "${outcome.restartCommand}" (or re-run with --restart) to load the updated packages.`,
    );
  }
  return lines.join("\n");
}

function phaseLabel(phase: UpdatePhase): string {
  switch (phase) {
    case "checking":
      return "Checking registry";
    case "staging":
      return "Preparing isolated update";
    case "installing":
      return "Installing packages";
    case "validating":
      return "Validating installation";
    case "activating":
      return "Activating new CLI release";
    case "restarting":
      return "Restarting Niwa host";
    case "completed":
      return "Update complete";
  }
}

class UpdateCliSpinner {
  private frame = 0;
  private phase: UpdatePhase = "checking";
  private detail = "";
  private startedAt = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly write: (text: string) => void) {}

  start(): void {
    if (this.timer) return;
    this.startedAt = Date.now();
    this.render();
    this.timer = setInterval(() => {
      this.frame = (this.frame + 1) % SPINNER_FRAMES.length;
      this.render();
    }, SPINNER_INTERVAL_MS);
    this.timer.unref?.();
  }

  setPhase(phase: UpdatePhase): void {
    this.phase = phase;
    if (phase !== "completed") {
      this.write(`\r\u001B[2K${phaseLabel(phase)}...\n`);
    }
    this.render();
  }

  acceptOutput(chunk: string): void {
    const last = stripVTControlCharacters(chunk)
      .split(/[\r\n]+/u)
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1);
    if (!last) return;
    this.detail = last.length <= OUTPUT_MAX_LEN ? last : `${last.slice(0, OUTPUT_MAX_LEN - 1)}…`;
    this.render();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.write("\r\u001B[2K");
  }

  private render(): void {
    const icon = SPINNER_FRAMES[this.frame] ?? SPINNER_FRAMES[0];
    const secs = Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000));
    const elapsed = secs > 0 ? ` · ${String(secs)}s` : "";
    const detail = this.detail ? ` · ${this.detail}` : "";
    this.write(`\r\u001B[2K${icon} ${phaseLabel(this.phase)}${elapsed}${detail}`);
  }
}

async function confirmPrompt(message: string): Promise<boolean> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });
  try {
    const answer = (await rl.question(message)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

/** Run `niwa update` end to end and return an exit code (`0` success, `1` failure, `2` usage). */
export async function runUpdateCommand(
  args: readonly string[],
  options: RunUpdateCommandOptions,
): Promise<number> {
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  const writeErr = options.writeErr ?? ((text: string) => process.stderr.write(text));

  let parsed: ParsedUpdateArgs;
  try {
    parsed = parseUpdateArgs(args, {
      json: options.globalJson,
      agent: options.globalAgent,
      human: options.globalHuman,
    });
  } catch (error) {
    writeErr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  const interactive = options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const env = options.env ?? process.env;
  const callerMode = detectCallerMode(env, interactive, {
    agent: parsed.agent,
    human: parsed.human,
  });

  const app =
    options.application ??
    new NiwaUpdateApplication({
      home: options.home,
      tag: parsed.tag,
      only: parsed.only,
      registry: parsed.registry,
      force: parsed.force,
      compositionFile: parsed.compositionFile,
      entryFile: options.entryFile,
      env,
    });

  let plan: NiwaUpdatePlan;
  try {
    plan = await app.inspect();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (parsed.json) {
      write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      writeErr(`niwa update: ${message}\n`);
    }
    return 1;
  }

  const hasErrors =
    plan.cli.status === "error" || plan.home.packages.some((pkg) => pkg.status === "error");

  if (parsed.check || !plan.hasUpdates) {
    if (parsed.json) {
      write(`${JSON.stringify({ ok: !hasErrors, plan, applied: false })}\n`);
    } else if (callerMode === "agent") {
      write(`${renderUpdatePlanAgent(plan)}\n`);
    } else {
      write(`${renderUpdatePlanHuman(plan)}\n`);
    }
    return hasErrors && !plan.hasUpdates ? 1 : 0;
  }

  if (!parsed.yes) {
    if (!interactive || parsed.json) {
      if (parsed.json) {
        write(`${JSON.stringify({ ok: true, plan, applied: false, needsConfirmation: true })}\n`);
      } else if (callerMode === "agent") {
        write(`${renderUpdatePlanAgent(plan)}\nre-run with --yes to apply\n`);
      } else {
        write(`${renderUpdatePlanHuman(plan)}\n\nNo interactive confirmation available. Re-run with --yes to apply.\n`);
      }
      return 0;
    }

    write(`${renderUpdatePlanHuman(plan)}\n\n`);
    const confirm = options.confirm ?? confirmPrompt;
    if (!(await confirm("Apply update now? [y/N] "))) {
      write("Update cancelled.\n");
      return 0;
    }
  } else if (!parsed.json && callerMode === "human") {
    write(`${renderUpdatePlanHuman(plan)}\n`);
  }

  const useSpinner = interactive && !parsed.json && callerMode === "human";
  const spinner = useSpinner ? new UpdateCliSpinner(write) : undefined;
  spinner?.start();
  try {
    const outcome = await app.apply(plan, {
      restart: parsed.restart,
      force: parsed.force,
      onPhase: (phase) => spinner?.setPhase(phase),
      onOutput: (chunk) => spinner?.acceptOutput(chunk),
    });
    spinner?.stop();

    if (parsed.json) {
      write(`${JSON.stringify({ ok: true, plan, outcome })}\n`);
    } else if (callerMode === "agent") {
      const restarted = outcome.hostRestart?.restarted ? "restarted" : outcome.restartRecommended ? "restart-needed" : "ok";
      write(
        `applied=${outcome.applied ? "yes" : "no"} homeUpdated=${String(outcome.updatedHomePackages.length)} cliUpdated=${outcome.cliUpdated ? (outcome.cliVersion ?? "yes") : "no"} host=${restarted}\n`,
      );
    } else {
      write(`${renderUpdateOutcomeHuman(outcome)}\n`);
    }
    return 0;
  } catch (error) {
    spinner?.stop();
    const message = error instanceof Error ? error.message : String(error);
    if (parsed.json) {
      write(`${JSON.stringify({ ok: false, plan, error: message })}\n`);
    } else {
      writeErr(`niwa update failed: ${message}\n`);
    }
    return 1;
  }
}
