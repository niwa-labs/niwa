/**
 * Process-group signaling and termination ladder for detached agent children.
 *
 * Agent processes launched through `spawnAgent({ detached: true })` lead their own POSIX process
 * group, so stopping them must reach the whole group (`-pid`), wait for stdio pipes to drain
 * (`close`) even when the leader has already exited, and escalate to `SIGKILL` when a child or
 * descendant refuses to go.
 */

import type { Readable, Writable } from "node:stream";

import type { AgentProcess } from "./launch.ts";

/** Default time to wait after `SIGTERM` (or for stdio drain after exit) before escalating to `SIGKILL`. */
export const DEFAULT_STOP_GRACE_MS = 5_000;

/** Default upper bound to wait for `close` after `SIGKILL`. */
const DEFAULT_KILL_GRACE_MS = 1_000;

/** Short drain window for untracked processes that exited with already-closed stdio streams. */
const UNTRACKED_EXITED_DRAIN_MS = 50;

/** Minimal process handle needed to deliver a signal to a child or its process group. */
export type SignalableProcess = Pick<AgentProcess, "pid" | "kill">;

/** Minimal process handle needed to run the graceful-to-forced stop ladder. */
export type StoppableProcess = Pick<AgentProcess, "pid" | "exitCode" | "signalCode" | "kill" | "once" | "off"> & {
  readonly stdin?: Writable | null;
  readonly stdout?: Readable | null;
  readonly stderr?: Readable | null;
};

/** Options for {@link stopProcessGroup}. */
export interface StopProcessGroupOptions {
  /** Time in ms to wait for `close` after `SIGTERM` (or for stdio drain) before escalating to `SIGKILL`. Default: `5_000`. */
  readonly graceMs?: number;
  /** Time in ms to wait for `close` after `SIGKILL` before returning anyway. Default: `Math.min(graceMs, 1_000)`. */
  readonly killGraceMs?: number;
  /** Close `child.stdin` before sending `SIGTERM`. Default: `false`. */
  readonly closeStdin?: boolean;
  /** Explicit hint when the caller already knows whether `child`'s `close` event has fired. */
  readonly closed?: boolean;
}

const trackedProcesses = new WeakSet<object>();
const closedProcesses = new WeakSet<object>();
const liveDetachedPids = new Set<number>();
let exitHookInstalled = false;

function reapLiveDetachedGroups(): void {
  if (process.platform === "win32") return;
  for (const pid of liveDetachedPids) {
    if (pid <= 0) continue;
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // Group already gone.
    }
  }
  liveDetachedPids.clear();
}

/**
 * Register a detached child process group leader so that if this parent exits unexpectedly
 * without disposing its control sides, every still-live detached group receives `SIGTERM`.
 * Returns an idempotent release function to call once the child closes or exits.
 */
export function trackDetachedPid(pid: number | undefined): () => void {
  if (pid === undefined || pid <= 0 || process.platform === "win32") return () => {};
  liveDetachedPids.add(pid);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", reapLiveDetachedGroups);
  }
  return () => {
    liveDetachedPids.delete(pid);
  };
}

/** Record that a process's `close` lifecycle is tracked by `@niwa-labs/sandbox`. */
export function markProcessTracked(child: object): void {
  trackedProcesses.add(child);
}

/** Record that a process has emitted `close` and drained its stdio. */
export function markProcessClosed(child: object): void {
  trackedProcesses.add(child);
  closedProcesses.add(child);
}

/** Attach a passive `close` tracker to a plain spawned child process. */
export function trackProcessClose(child: Pick<AgentProcess, "once">): void {
  markProcessTracked(child);
  child.once("close", () => markProcessClosed(child));
}

function hasExited(child: Pick<StoppableProcess, "exitCode" | "signalCode">): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function streamClosed(stream: Readable | null | undefined): boolean {
  if (stream === undefined || stream === null) return true;
  return stream.destroyed || stream.readableEnded || stream.closed;
}

function allStdioClosed(child: Pick<StoppableProcess, "stdout" | "stderr">): boolean {
  return streamClosed(child.stdout) && streamClosed(child.stderr);
}

function endStdin(stdin: Writable | null | undefined): void {
  if (stdin === undefined || stdin === null) return;
  if (!stdin.writable || stdin.destroyed || stdin.writableEnded) return;
  try {
    stdin.end();
  } catch {
    // A closed input is nothing to report when stopping the child.
  }
}

/** Send a signal strictly to the POSIX process group (`-pid`), without falling back to `child.kill`. */
function signalGroupOnly(child: SignalableProcess, signal: NodeJS.Signals): boolean {
  const pid = child.pid;
  if (pid === undefined || pid <= 0 || process.platform === "win32") return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Send `signal` to the child's process group (`-child.pid`) on POSIX, falling back to
 * `child.kill(signal)` on Windows, when `child.pid` is absent, or when the process group does not
 * exist (`ESRCH`). Never throws.
 */
export function signalProcessGroup(child: SignalableProcess, signal: NodeJS.Signals = "SIGTERM"): boolean {
  if (signalGroupOnly(child, signal)) return true;
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
}

function waitForClose(child: StoppableProcess, timeoutMs: number, beforeWait?: () => void): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onClose = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      markProcessClosed(child);
      resolve(true);
    };
    child.once("close", onClose);
    beforeWait?.();
    if (settled) return;
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.off("close", onClose);
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
  });
}

/**
 * Stop a child and its process group cleanly:
 *
 * 1. If the leader is still running, optionally closes `stdin`, signals the process group with
 *    `SIGTERM` (falling back to `child.kill`), waits up to `graceMs` for `close`, and escalates to
 *    `SIGKILL` on the process group if it does not close in time.
 * 2. If the leader already exited (`exitCode !== null` or `signalCode !== null`) but its stdio
 *    pipes have not finished draining (`close` has not fired yet), waits for `close` up to the
 *    drain window without skipping stdio flush, signaling any surviving descendants in `-pid`.
 * 3. Performs a final `SIGKILL` on `-pid` on POSIX to reap any orphaned descendants that may have
 *    outlived the group leader without holding stdio open.
 */
export async function stopProcessGroup(child: StoppableProcess, options: StopProcessGroupOptions = {}): Promise<void> {
  const graceMs = Math.max(0, options.graceMs ?? DEFAULT_STOP_GRACE_MS);
  const killGraceMs = Math.max(0, options.killGraceMs ?? Math.min(graceMs, DEFAULT_KILL_GRACE_MS));

  if (options.closed === true || closedProcesses.has(child)) {
    return;
  }

  if (!hasExited(child)) {
    if (options.closeStdin === true) endStdin(child.stdin);
    const closed = await waitForClose(child, graceMs, () => {
      signalProcessGroup(child, "SIGTERM");
    });
    if (closed) {
      // Leader closed right after SIGTERM; reap any stdio-detached descendants still lingering in `-pid`.
      signalGroupOnly(child, "SIGKILL");
      return;
    }
    await waitForClose(child, killGraceMs, () => {
      signalProcessGroup(child, "SIGKILL");
    });
    if (!closedProcesses.has(child)) {
      signalGroupOnly(child, "SIGKILL");
    }
    return;
  }

  // The leader already exited, so do not skip stdio drain while `close` is still pending.
  const definitelyOpen = trackedProcesses.has(child) || options.closed === false || !allStdioClosed(child);
  if (definitelyOpen) {
    const closed = await waitForClose(child, graceMs, () => {
      signalGroupOnly(child, "SIGTERM");
    });
    if (!closed) {
      await waitForClose(child, killGraceMs, () => {
        signalGroupOnly(child, "SIGKILL");
      });
    }
  } else {
    await waitForClose(child, Math.min(graceMs, UNTRACKED_EXITED_DRAIN_MS));
  }
  if (!closedProcesses.has(child)) {
    signalGroupOnly(child, "SIGKILL");
  }
}
