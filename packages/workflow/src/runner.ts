/**
 * The runner of a workflow script.
 *
 * The script runs in a disposable process (`child.ts`). The parent owns all state: the child asks
 * it to make every call, and the answers come back by the number of the call, so the order of the
 * results does not depend on which branch finishes first.
 *
 * Supports Hybrid Parking (`parkAfterMs`): when every active branch of the child is waiting on a
 * durable wait (`sleep`, `wait`, `ask`, `flow.<id>`, `session_turn`, `manualPause`), the child
 * stays warm in memory for up to `parkAfterMs`. If woken sooner, answers flow directly over stdio
 * (0 respawns, 0 replays). After `parkAfterMs` (or on `parkRun`), `{ ordinal, parked: true }` is
 * sent so the child exits cleanly (`0 MB RAM`).
 */

import type { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";

import { z } from "zod";

import { StepCancelled, TOKEN_ENV } from "@niwa-labs/core";
import { spawnAgent } from "@niwa-labs/sandbox";
import type { AgentProcess, BoxSandboxName, Sandbox } from "@niwa-labs/sandbox";

import { isPausing } from "./bridge.ts";
import { readableRoots } from "./installation.ts";
import { PROTOCOL_PREFIX, ScriptRequest } from "./language.ts";

const CHILD = fileURLToPath(new URL("./child.ts", import.meta.url));

/** The run a script process belongs to: its id, so a process can be told from the host's own. */
export const RUN_ENV = "NIWA_WORKFLOW_RUN";

/** Whether the script process runs in a box: `boxed` or `plain`. */
export const BOX_ENV = "NIWA_WORKFLOW_BOX";

/** Default warm-parking duration before a waiting child exits cleanly. */
export const DEFAULT_PARK_AFTER_MS = 15_000;

/**
 * The box a script process runs in: the sandbox that holds it. The box is empty: nothing to write
 * outside the process, no network, and an environment of only what the bridge needs.
 */
export interface ScriptBox {
  readonly sandbox: BoxSandboxName | Sandbox;
  /** The host's keys: a box never reads them, whatever else it may read. */
  readonly closed: readonly string[];
  /** What the box may read besides the script and the packages niwa runs with. */
  readonly read?: readonly string[];
}

/** What the script asks the parent to do: one call, wait, sleep or read. */
export interface CallRequest {
  /** The key the request is recorded under: its label, lowered siteId, or call-<n>. */
  key: string;
  /** The branch path in the script, when inside a branch/scope. */
  branch?: string;
  /** The declared phase the branch of the call is in, when it is in one. */
  phase?: string;
  /** A call before it in its branch ran instead of being taken from an earlier start. */
  after?: boolean;
  /** What is asked. */
  request: ScriptRequest;
  /** Signal to the runner that this call is now durably waiting (eligible for hybrid parking). */
  markWaiting(): void;
}

/** What the parent does for the child. */
export interface RunnerDeps {
  /** Do what the script asked and answer it. */
  call(request: CallRequest): Promise<unknown>;
  /** Whether the call under the key ran instead of being taken from an earlier start of the run. */
  fresh?(key: string): boolean;
  /** A branch of the script entered a phase (`""` is the script itself). */
  phase(entered: { branch: string; ordinal: number; phase: string }): void;
  /** A branch that was in a phase ended. */
  left(branch: string): void;
  /** A branch joined a group of branches, before its first step. */
  branched?(joined: { scope: string; key: string }): void;
  /** The script wrote a line to the log. */
  log(text: string): void;
  /** Called as soon as every active branch is durably waiting (0 active non-wait calls, >= 1 waiting). */
  onAllWaiting?(): void;
  /** Called right when the runner sends `{ parked: true }` so in-memory warm waiters detach cleanly. */
  onParking?(): void;
  /** The run is being stopped: the calls of the script that are in flight are no longer wanted. */
  stopped?(): void;
  /** The script process is gone: clock/deadline listeners must release now. */
  gone?(): void;
  /** Warm parking window in milliseconds before sending `{ parked: true }`. Default `15_000`. */
  parkAfterMs?: number;
}

/** What a run of a script ended with. */
export interface RunnerResult {
  ok: boolean;
  /** What the script returned: any JSON, until the host checks it against the `output` of the script. */
  result?: unknown;
  error?: string;
  /** The name of the error the script ended with (`AskCancelled`, `TypeError`, ...), when it threw one. */
  errorName?: string;
  /** The run was stopped while it was going: its child was killed. */
  cancelled?: boolean;
  /** The child exited cleanly after hybrid parking while waiting on durable waits. */
  parked?: boolean;
  /** The script requested a loop reset via `continueAsNew(nextInput, opts?)`. */
  continued?: { nextInput: unknown; label?: string };
}

interface Running {
  readonly child: AgentProcess;
  readonly deps: RunnerDeps;
  readonly exited: Promise<number | null>;
  stopped: boolean;
  parkNow(): void;
}

const children = new Map<string, Running>();

/** Fallback kill timeout if a parked child has user timers keeping its event loop alive. */
const QUIET_MS = 5_000;

/** Stop the child process of a run immediately. */
export function stopRun(run: string): boolean {
  const running = children.get(run);
  if (running === undefined) return false;
  running.stopped = true;
  running.deps.stopped?.();
  running.child.kill();
  return true;
}

/** Stop the child process of a run and wait for it to exit cleanly. */
export async function stopRunAndWait(run: string): Promise<boolean> {
  const running = children.get(run);
  if (running === undefined) return false;
  running.stopped = true;
  running.deps.stopped?.();
  running.child.kill();
  await running.exited.catch(() => undefined);
  return true;
}

/** Trigger immediate cold parking on a warm waiting child process, if any. */
export function parkRun(run: string): boolean {
  const running = children.get(run);
  if (running === undefined) return false;
  running.parkNow();
  return true;
}

/** Whether a child process is currently alive for `run`. */
export function hasLiveChild(run: string): boolean {
  return children.has(run);
}

/** What a stream says, read to its end. */
async function textOf(stream: Readable): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) text += decoder.decode(chunk as Uint8Array, { stream: true });
  return text + decoder.decode();
}

const Message = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("call"),
    ordinal: z.number(),
    key: z.string(),
    branch: z.string().optional(),
    phase: z.string().optional(),
    after: z.boolean().optional(),
    request: ScriptRequest,
  }),
  z.object({ kind: z.literal("phase"), branch: z.string(), ordinal: z.number().int().nonnegative(), phase: z.string() }),
  z.object({ kind: z.literal("left"), branch: z.string() }),
  z.object({ kind: z.literal("branched"), scope: z.string(), key: z.string() }),
  z.object({ kind: z.literal("log"), text: z.string() }),
  z.object({ kind: z.literal("done"), result: z.unknown() }),
  z.object({ kind: z.literal("continue-as-new"), nextInput: z.unknown(), label: z.string().optional() }),
  z.object({ kind: z.literal("failed"), error: z.string(), name: z.string().optional() }),
]);

/** Start the disposable process of a script, in a mode of the child (`run` or `describe`). */
export async function spawnScriptChild(mode: "run" | "describe", file: string, extra: readonly string[], run: string, box?: ScriptBox): Promise<AgentProcess> {
  const path = resolve(file);
  return spawnAgent({
    harness: "workflow",
    program: process.execPath,
    args: [CHILD, mode, pathToFileURL(path).href, ...extra],
    unset: [TOKEN_ENV],
    env: { [RUN_ENV]: run, [BOX_ENV]: box === undefined ? "plain" : "boxed" },
    ...(box === undefined
      ? {}
      : {
          cwd: dirname(path),
          box: {
            sandbox: box.sandbox,
            spec: {
              cwd: dirname(path),
              read: [...readableRoots(), ...(box.read ?? [])],
              closed: [...box.closed],
              env: { PATH: "/usr/bin:/bin" },
            },
            mark: run,
          },
        }),
  });
}

/**
 * Run a script in a disposable process and wait for it to finish, fail, cancel, or cold-park.
 * The process never outlives this call.
 */
export async function runScript(
  deps: RunnerDeps,
  file: string,
  args: unknown,
  run: string,
  box?: ScriptBox,
): Promise<RunnerResult> {
  const child = await spawnScriptChild("run", file, [JSON.stringify(args ?? null)], run, box);
  child.stdin.on("error", () => undefined);
  const exited = new Promise<number | null>((done) => child.once("close", (code) => done(code)));

  let ended: RunnerResult | undefined;
  let stopped = false;
  let parking = false;
  const calls: Promise<void>[] = [];
  // Active non-clock, non-waiting calls currently executing.
  const executing = new Set<number>();
  // Calls durably parked/waiting on host events (warm in memory until `parkAfterMs`).
  const waiting = new Set<number>();
  let parkTimer: ReturnType<typeof setTimeout> | undefined;
  let allWaitingTimer: ReturnType<typeof setTimeout> | undefined;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let notifiedWaiting = false;
  const parkAfterMs = deps.parkAfterMs ?? DEFAULT_PARK_AFTER_MS;

  const clearParkTimer = (): void => {
    if (parkTimer !== undefined) {
      clearTimeout(parkTimer);
      parkTimer = undefined;
    }
    if (allWaitingTimer !== undefined) {
      clearTimeout(allWaitingTimer);
      allWaitingTimer = undefined;
    }
  };

  const answer = (
    ordinal: number,
    reply: { ok?: boolean; parked?: boolean; value?: unknown; error?: string; name?: string; pauses?: boolean; fresh?: boolean },
  ): void => {
    if (stopped) return;
    if (parking && reply.parked !== true) return;
    child.stdin.write(`${JSON.stringify({ ordinal, ...reply })}\n`);
  };

  const triggerColdPark = (): void => {
    clearParkTimer();
    if (stopped || parking) return;
    if (executing.size > 0 || waiting.size === 0) return;
    parking = true;
    deps.onParking?.();
    for (const ordinal of waiting) {
      answer(ordinal, { parked: true });
    }
    deps.gone?.();
    if (quietTimer !== undefined) clearTimeout(quietTimer);
    quietTimer = setTimeout(() => {
      child.kill();
    }, QUIET_MS);
    quietTimer.unref?.();
  };

  const scheduleParkCheck = (): void => {
    if (stopped || parking) return;
    if (executing.size > 0 || waiting.size === 0) {
      clearParkTimer();
      notifiedWaiting = false;
      return;
    }
    if (!notifiedWaiting && allWaitingTimer === undefined) {
      // Wait a short turn so concurrent sibling calls (`Promise.all`, `scope`, `parallel`) finish arriving over stdout.
      const settleMs = Math.min(25, Math.max(10, parkAfterMs));
      allWaitingTimer = setTimeout(() => {
        allWaitingTimer = undefined;
        if (!stopped && !parking && !notifiedWaiting && executing.size === 0 && waiting.size > 0) {
          notifiedWaiting = true;
          deps.onAllWaiting?.();
        }
      }, settleMs);
      allWaitingTimer.unref?.();
    }
    if (parkTimer === undefined) {
      const delay = Math.max(0, parkAfterMs);
      parkTimer = setTimeout(() => {
        parkTimer = undefined;
        triggerColdPark();
      }, delay);
      parkTimer.unref?.();
    }
  };

  const running: Running = {
    child,
    deps,
    exited,
    stopped: false,
    parkNow: () => {
      if (waiting.size > 0 && executing.size === 0) {
        triggerColdPark();
      }
    },
  };
  children.set(run, running);

  const handle = (line: string): void => {
    if (!line.startsWith(PROTOCOL_PREFIX)) {
      deps.log(line);
      return;
    }
    const message = Message.parse(JSON.parse(line.slice(PROTOCOL_PREFIX.length)));
    switch (message.kind) {
      case "call": {
        const counted = message.request.op !== "scope-deadline";
        if (counted) {
          executing.add(message.ordinal);
          clearParkTimer();
          notifiedWaiting = false;
        }
        const markWaiting = (): void => {
          if (!counted || stopped) return;
          executing.delete(message.ordinal);
          waiting.add(message.ordinal);
          if (parking) {
            answer(message.ordinal, { parked: true });
          } else {
            scheduleParkCheck();
          }
        };
        calls.push(
          deps
            .call({
              key: message.key,
              ...(message.branch === undefined ? {} : { branch: message.branch }),
              ...(message.phase === undefined ? {} : { phase: message.phase }),
              ...(message.after === true ? { after: true } : {}),
              request: message.request,
              markWaiting,
            })
            .then(
              (value) => {
                if (counted) {
                  executing.delete(message.ordinal);
                  waiting.delete(message.ordinal);
                }
                if (parking) return;
                clearParkTimer();
                notifiedWaiting = false;
                answer(message.ordinal, {
                  ok: true,
                  value: value ?? null,
                  ...(deps.fresh?.(message.key) === true ? { fresh: true } : {}),
                });
              },
              (error: unknown) => {
                if (counted) {
                  executing.delete(message.ordinal);
                  waiting.delete(message.ordinal);
                }
                if (parking) return;
                clearParkTimer();
                notifiedWaiting = false;
                answer(message.ordinal, {
                  ok: false,
                  error: error instanceof StepCancelled ? error.reason : error instanceof Error ? error.message : String(error),
                  ...(error instanceof Error ? { name: error.name } : {}),
                  ...(isPausing(error) ? { pauses: true } : {}),
                  ...(deps.fresh?.(message.key) === true ? { fresh: true } : {}),
                });
              },
            )
            .finally(() => {
              if (counted) {
                executing.delete(message.ordinal);
                scheduleParkCheck();
              }
            }),
        );
        return;
      }
      case "phase":
        deps.phase({ branch: message.branch, ordinal: message.ordinal, phase: message.phase });
        return;
      case "left":
        deps.left(message.branch);
        return;
      case "branched":
        deps.branched?.({ scope: message.scope, key: message.key });
        return;
      case "log":
        deps.log(message.text);
        return;
      case "done":
        ended = { ok: true, result: message.result };
        return;
      case "continue-as-new":
        ended = {
          ok: true,
          continued: { nextInput: message.nextInput, ...(message.label === undefined ? {} : { label: message.label }) },
        };
        return;
      case "failed":
        ended = { ok: false, error: message.error, ...(message.name === undefined ? {} : { errorName: message.name }) };
        return;
    }
  };

  const stderr = textOf(child.stderr);
  try {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (line !== "") handle(line);
      }
    }
    const code = await exited;
    if (parking) {
      deps.gone?.();
      await Promise.allSettled([...calls]);
      return { ok: false, parked: true };
    }
    if (ended !== undefined) return ended;
    if (running.stopped) return { ok: false, cancelled: true, error: "the run was cancelled" };
    const reason = (await stderr).trim();
    return { ok: false, error: reason !== "" ? reason : `the script exited with ${String(code)} without a result` };
  } finally {
    stopped = true;
    clearParkTimer();
    if (quietTimer !== undefined) clearTimeout(quietTimer);
    deps.gone?.();
    child.kill();
    if (children.get(run) === running) children.delete(run);
    for (const call of calls) void call.catch(() => undefined);
  }
}
