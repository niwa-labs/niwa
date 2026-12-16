/**
 * daemon.ts — inspect a running Niwa host on `<home>` and safely restart it after an update.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { connectLite, isHostDownError, livingHolderPid, tokenOfLite } from "@niwa-labs/client/lite";

const STATUS_ACTION = "niwa.host.status";
const STOP_ACTION = "niwa.host.stop";
const WORKFLOW_RUNS_ACTION = "workflow.runs";
const STOP_WAIT_MS = 30_000;

export interface RunningHostStatus {
  readonly running: boolean;
  readonly pid?: number;
  readonly version?: string;
  readonly pluginCount?: number;
  readonly activeWorkflowRuns?: number;
}

export interface RestartHostOptions {
  readonly home: string;
  readonly compositionFile: string;
  readonly launcherCommand: readonly string[];
  readonly force?: boolean;
  readonly stopTimeoutMs?: number;
}

export interface RestartHostResult {
  readonly restarted: boolean;
  readonly skippedReason?: string;
  readonly pid?: number;
  readonly version?: string;
}

/** Probe whether a host is currently serving `home`, along with its version and active workflow count. */
export async function inspectRunningHost(home: string): Promise<RunningHostStatus> {
  const holder = livingHolderPid(home);
  if (holder === undefined) return { running: false };

  const token = tokenOfLite(home);
  let api: Awaited<ReturnType<typeof connectLite>> | undefined;
  try {
    api = await connectLite({ home, id: "cli-update", ...(token === undefined ? {} : { token }) });
    const raw = (await api.call(STATUS_ACTION, {})) as {
      pid?: number;
      version?: string;
      pluginCount?: number;
      plugins?: unknown[];
    };

    let activeWorkflowRuns: number | undefined;
    try {
      const runs = (await api.call(WORKFLOW_RUNS_ACTION, { state: "running", limit: 25 })) as {
        items?: unknown[];
        runs?: unknown[];
      };
      const list = Array.isArray(runs?.items) ? runs.items : Array.isArray(runs?.runs) ? runs.runs : undefined;
      if (list !== undefined) activeWorkflowRuns = list.length;
    } catch {
      // Host may not load the workflow plugin; omit active run count.
    }

    return {
      running: true,
      pid: typeof raw?.pid === "number" ? raw.pid : holder,
      ...(typeof raw?.version === "string" ? { version: raw.version } : {}),
      ...(typeof raw?.pluginCount === "number"
        ? { pluginCount: raw.pluginCount }
        : Array.isArray(raw?.plugins)
          ? { pluginCount: raw.plugins.length }
          : {}),
      ...(activeWorkflowRuns === undefined ? {} : { activeWorkflowRuns }),
    };
  } catch (error) {
    if (isHostDownError(error)) return { running: false };
    return { running: true, pid: holder };
  } finally {
    await api?.close().catch(() => undefined);
  }
}

async function waitUntilDown(home: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (livingHolderPid(home) !== undefined) {
    if (Date.now() >= deadline) return false;
    await Bun.sleep(100);
  }
  return true;
}

/**
 * Gracefully stop the running host on `home` and start a fresh detached host using the updated
 * `launcherCommand` and `compositionFile`. Refuses to interrupt running workflows unless `force` is set.
 */
export async function restartHostAfterUpdate(options: RestartHostOptions): Promise<RestartHostResult> {
  const home = resolve(options.home);
  const compositionFile = resolve(options.compositionFile);
  if (!existsSync(compositionFile)) {
    return {
      restarted: false,
      skippedReason: `Composition file not found at ${compositionFile}; restart the host manually`,
    };
  }

  const current = await inspectRunningHost(home);
  if (!current.running) {
    return { restarted: false, skippedReason: "No host was running on this home" };
  }

  if (!options.force && (current.activeWorkflowRuns ?? 0) > 0) {
    return {
      restarted: false,
      skippedReason: `${String(current.activeWorkflowRuns)} active workflow run(s) are in flight (pass --force to restart anyway)`,
    };
  }

  const token = tokenOfLite(home);
  const api = await connectLite({ home, id: "cli-update", ...(token === undefined ? {} : { token }) });
  try {
    await api.call(STOP_ACTION, {});
  } finally {
    await api.close().catch(() => undefined);
  }

  if (!(await waitUntilDown(home, options.stopTimeoutMs ?? STOP_WAIT_MS))) {
    throw new Error(`Host on ${home} did not stop within ${String((options.stopTimeoutMs ?? STOP_WAIT_MS) / 1000)}s`);
  }

  const proc = Bun.spawnSync(
    [...options.launcherCommand, "--home", home, "serve", "-d", compositionFile],
    {
      cwd: home,
      env: process.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 45_000,
    },
  );
  if (!proc.success) {
    const details = (proc.stderr.toString() || proc.stdout.toString()).trim();
    throw new Error(`Failed to start updated host${details ? `:\n${details}` : ""}`);
  }

  const restarted = await inspectRunningHost(home);
  return {
    restarted: true,
    ...(restarted.pid === undefined ? {} : { pid: restarted.pid }),
    ...(restarted.version === undefined ? {} : { version: restarted.version }),
  };
}
