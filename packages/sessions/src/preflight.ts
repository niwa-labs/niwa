/**
 * Fast deterministic preflight checks for `session.start` and cold `session.resume`,
 * built on `@niwa-labs/signal` (`SessionBeforeStart` / `SessionBeforeResume`).
 */

import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import { SIGNAL_HANDLER, plugin } from "@niwa-labs/plugin";
import type { Plugin } from "@niwa-labs/plugin";
import { bail, continueSignal } from "@niwa-labs/signal";

import { SessionBeforeResume, SessionBeforeStart } from "./signals.ts";

/** Refusal verdict returned by a failing preflight check. */
export interface PreflightFailure {
  readonly code: string;
  readonly reason: string;
}

/** Input passed to custom preflight checks. */
export interface PreflightContext {
  readonly stage: "start" | "resume";
  readonly harness: string;
  readonly cwd?: string;
  readonly worktree?: boolean;
  readonly coldLaunch?: boolean;
}

/** A host-supplied preflight check: return a failure to veto the launch, or undefined to continue. */
export type SessionPreflightCheck = (
  context: PreflightContext,
) => PreflightFailure | undefined | Promise<PreflightFailure | undefined>;

/** Configuration for `sessionPreflight()`. */
export interface SessionPreflightOptions {
  /** Verify `cwd` exists, is a directory, and is accessible before launch. Default: `true`. */
  readonly checkCwd?: boolean;
  /**
   * Expected executable per harness installation id (absolute path or bare command on PATH).
   * Missing or non-executable binaries fail fast before spawning the harness.
   */
  readonly binaries?: Readonly<Record<string, string>>;
  /** Additional fast deterministic checks run in order. */
  readonly checks?: readonly SessionPreflightCheck[];
}

function checkWorkingDirectory(cwd: string): PreflightFailure | undefined {
  let stat;
  try {
    stat = statSync(cwd);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { code: "preflight-cwd-missing", reason: `working directory does not exist: ${cwd}` };
    }
    return { code: "preflight-cwd-unreadable", reason: `working directory is not accessible: ${cwd}` };
  }
  if (!stat.isDirectory()) {
    return { code: "preflight-cwd-not-directory", reason: `working directory is not a directory: ${cwd}` };
  }
  try {
    accessSync(cwd, constants.R_OK | constants.X_OK);
  } catch {
    return { code: "preflight-cwd-unreadable", reason: `working directory is not accessible: ${cwd}` };
  }
  return undefined;
}

function checkBinary(harness: string, binary: string): PreflightFailure | undefined {
  if (isAbsolute(binary) || binary.includes("/")) {
    try {
      const stat = statSync(binary);
      if (!stat.isFile()) {
        return { code: "preflight-binary-missing", reason: `harness "${harness}" binary is not a file: ${binary}` };
      }
      accessSync(binary, constants.X_OK);
      return undefined;
    } catch {
      return { code: "preflight-binary-missing", reason: `harness "${harness}" binary not found or not executable: ${binary}` };
    }
  }
  const found = Bun.which(binary);
  if (found === null) {
    return { code: "preflight-binary-missing", reason: `harness "${harness}" binary not found on PATH: ${binary}` };
  }
  return undefined;
}

/**
 * Plugin that runs fast, deterministic preflight checks on `SessionBeforeStart` and cold
 * `SessionBeforeResume`, bailing immediately with a clear refusal code when prerequisites are broken.
 */
export function sessionPreflight(options: SessionPreflightOptions = {}): Plugin {
  const verifyCwd = options.checkCwd ?? true;
  const binaries = options.binaries ?? {};
  const customChecks = options.checks ?? [];

  async function runChecks(context: PreflightContext) {
    if (verifyCwd && context.cwd !== undefined) {
      const failure = checkWorkingDirectory(context.cwd);
      if (failure !== undefined) return bail(failure);
    }
    const binary = binaries[context.harness];
    if (binary !== undefined) {
      const failure = checkBinary(context.harness, binary);
      if (failure !== undefined) return bail(failure);
    }
    for (const check of customChecks) {
      const failure = await check(context);
      if (failure !== undefined) return bail(failure);
    }
    return continueSignal();
  }

  return plugin("session-preflight", (api) => {
    api.offer(SIGNAL_HANDLER, {
      signal: SessionBeforeStart,
      id: "session-preflight:start",
      priority: -100,
      run: (payload) =>
        runChecks({
          stage: "start",
          harness: payload.harness,
          ...(payload.cwd === undefined ? {} : { cwd: payload.cwd }),
          worktree: payload.worktree,
        }),
    });
    api.offer(SIGNAL_HANDLER, {
      signal: SessionBeforeResume,
      id: "session-preflight:resume",
      priority: -100,
      run: (payload) => {
        if (!payload.coldLaunch) return continueSignal();
        return runChecks({
          stage: "resume",
          harness: payload.harness,
          ...(payload.cwd === undefined ? {} : { cwd: payload.cwd }),
          coldLaunch: payload.coldLaunch,
        });
      },
    });
  });
}
