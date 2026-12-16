/**
 * wait.ts — `niwa wait`: unified wait command for sessions, swarm missions, workflow runs, and requests.
 *
 * Routes each target id by prefix:
 *   - `s-...`   -> `session.turn-wait` (full timeout, wakes early on open `session.reverse` requests)
 *   - `m_...`   -> `swarm.status` (if `--cursor` omitted) + bounded `swarm.wait` loop
 *   - `run-...` -> `workflow.wait`
 *   - `req-...` -> `request.get` watched via journal records (with abortable poll fallback)
 *
 * When multiple ids are given, waits concurrently and returns as soon as the first target wakes,
 * cancelling the remaining waiters via a shared AbortController.
 */

import { actionName } from "@niwa-labs/core";
import { RECORDS_READ_ACTION, RECORDS_SEARCH_ACTION } from "@niwa-labs/client";
import type { NiwaApi } from "@niwa-labs/client";

/** Default wait timeout: 10 minutes (600 seconds). */
export const DEFAULT_WAIT_TIMEOUT_MS = 600_000;

/** Maximum timeout accepted (signed 32-bit int milliseconds). */
const MAX_WAIT_TIMEOUT_MS = 2_147_483_647;

/** Maximum single `swarm.wait` RPC slice enforced by the swarm plugin (1 hour). */
const SWARM_WAIT_SLICE_MS = 3_600_000;

/** Maximum single `niwa.records.search` wait slice when watching a request. */
const REQUEST_WATCH_SLICE_MS = 10_000;

/** Fallback poll interval for `req-...` when journal record search is unavailable. */
const REQUEST_POLL_INTERVAL_MS = 250;

/** Terminal Swarm mission states reported by `swarm.status`. */
const TERMINAL_MISSION_STATES = new Set(["completed", "cancelled", "failed"]);

const DURATION_UNITS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** Usage summary shown in help and CLI errors. */
export const WAIT_USAGE =
  "niwa wait <id...> [--timeout <duration>] [--cursor <n>] [--channel <name>] [--ignore-requests] [--json]";

/** Thrown when `niwa wait` receives invalid CLI arguments. */
export class WaitUsage extends Error {
  override name = "WaitUsage";
}

/** Supported target entity kinds inferred from ID prefix. */
export type WaitTargetKind = "session" | "mission" | "run" | "request";

/** Parsed target with inferred entity kind. */
export interface ParsedWaitTarget {
  readonly id: string;
  readonly kind: WaitTargetKind;
}

/** Parsed options for `niwa wait`. */
export interface WaitOptions {
  readonly targets: readonly ParsedWaitTarget[];
  readonly timeoutMs: number;
  readonly cursor?: number;
  readonly channel?: string;
  readonly ignoreRequests: boolean;
  readonly json: boolean;
}

/** Structured wakeup object returned by `niwa wait`. */
export interface WaitResult {
  readonly target: string;
  readonly kind: WaitTargetKind;
  readonly status: string;
  readonly summary: string;
  readonly data: unknown;
  readonly elapsedMs: number;
}

/** Infer wait target kind from its canonical Niwa ID prefix. */
export function targetKindOf(id: string): WaitTargetKind | undefined {
  if (id.startsWith("s-")) return "session";
  if (id.startsWith("m_")) return "mission";
  if (id.startsWith("run-")) return "run";
  if (id.startsWith("req-")) return "request";
  return undefined;
}

/**
 * Parse a wait duration into milliseconds.
 *
 * Accepts suffixed durations (`500ms`, `30s`, `5m`, `1h`, `1d`) or plain numbers interpreted as
 * seconds (`0`, `30`, `600`, `1.5`).
 */
export function parseDurationMs(raw: string): number {
  const trimmed = raw.trim();
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/i.exec(trimmed);
  if (match === null) {
    throw new WaitUsage(
      `invalid --timeout "${raw}": expected seconds (e.g. 30, 0) or a duration with unit ms, s, m, h, or d (e.g. 500ms, 30s, 5m, 1h)`,
    );
  }
  const amount = Number(match[1]);
  const unit = (match[2] ?? "s").toLowerCase();
  const factor = DURATION_UNITS[unit];
  if (!Number.isFinite(amount) || factor === undefined) {
    throw new WaitUsage(`invalid --timeout "${raw}"`);
  }
  const ms = Math.round(amount * factor);
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_WAIT_TIMEOUT_MS) {
    throw new WaitUsage(`--timeout "${raw}" is out of range (0ms .. ${String(MAX_WAIT_TIMEOUT_MS)}ms)`);
  }
  return ms;
}

function parseCursor(raw: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new WaitUsage(`--cursor needs a non-negative integer, got "${raw}"`);
  }
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new WaitUsage(`--cursor needs a non-negative integer, got "${raw}"`);
  }
  return parsed;
}

/** Parse CLI arguments for `niwa wait`. */
export function parseWaitArgs(args: readonly string[], globalJson: boolean): WaitOptions {
  const targets: ParsedWaitTarget[] = [];
  let timeoutMs = DEFAULT_WAIT_TIMEOUT_MS;
  let cursor: number | undefined;
  let channel: string | undefined;
  let ignoreRequests = false;
  let json = globalJson;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const takes = (flag: string): string => {
      const value = args[index + 1];
      if (value === undefined) throw new WaitUsage(`${flag} needs a value`);
      index += 1;
      return value;
    };

    if (arg === "--json") {
      json = true;
    } else if (arg === "--ignore-requests") {
      ignoreRequests = true;
    } else if (arg === "--timeout" || arg === "-t") {
      timeoutMs = parseDurationMs(takes(arg));
    } else if (arg.startsWith("--timeout=")) {
      timeoutMs = parseDurationMs(arg.slice("--timeout=".length));
    } else if (arg === "--cursor") {
      cursor = parseCursor(takes(arg));
    } else if (arg.startsWith("--cursor=")) {
      cursor = parseCursor(arg.slice("--cursor=".length));
    } else if (arg === "--channel") {
      const value = takes(arg).trim();
      if (value === "") throw new WaitUsage("--channel needs a non-empty channel name");
      channel = value;
    } else if (arg.startsWith("--channel=")) {
      const value = arg.slice("--channel=".length).trim();
      if (value === "") throw new WaitUsage("--channel needs a non-empty channel name");
      channel = value;
    } else if (arg.startsWith("-")) {
      throw new WaitUsage(`unknown option "${arg}"; usage: ${WAIT_USAGE}`);
    } else {
      const kind = targetKindOf(arg);
      if (kind === undefined) {
        throw new WaitUsage(
          `unsupported target id "${arg}": expected s-... (session), m_... (mission), run-... (workflow), or req-... (request)`,
        );
      }
      targets.push({ id: arg, kind });
    }
  }

  if (targets.length === 0) {
    throw new WaitUsage(`usage: ${WAIT_USAGE}`);
  }

  return {
    targets,
    timeoutMs,
    ...(cursor === undefined ? {} : { cursor }),
    ...(channel === undefined ? {} : { channel }),
    ignoreRequests,
    json,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const err = new Error("wait cancelled");
  err.name = "AbortError";
  return err;
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw abortError(signal);
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function summarizeSessionAnswer(id: string, value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= 240) {
    return singleLine.length === 0 ? `session ${id} completed` : `session ${id} completed: ${singleLine}`;
  }
  const preview = singleLine.slice(0, 240);
  return `session ${id} completed (${String(text.length)} chars; run \`niwa session.read --session ${id} --mode full\` for full output): ${preview}`;
}

async function waitForSession(
  api: NiwaApi,
  id: string,
  opts: WaitOptions,
  signal: AbortSignal,
): Promise<WaitResult> {
  const start = performance.now();
  const data = await api.call(
    actionName("session.turn-wait"),
    {
      session: id,
      timeoutMs: opts.timeoutMs,
      ...(opts.ignoreRequests ? { ignoreRequests: true } : {}),
    },
    { signal },
  );
  const elapsedMs = Math.round(performance.now() - start);
  const obj = isObject(data) ? data : {};
  const rawStatus = typeof obj["status"] === "string" ? obj["status"] : "unknown";

  if (rawStatus === "still-running" || rawStatus === "timed-out") {
    return {
      target: id,
      kind: "session",
      status: "timeout",
      summary: `session ${id} still running (timed out after ${String(elapsedMs)}ms)`,
      data,
      elapsedMs,
    };
  }
  if (rawStatus === "waiting-input") {
    const reqs = Array.isArray(obj["requests"]) ? obj["requests"].filter(isObject) : [];
    const ids = reqs.map((r) => String(r["id"] ?? "")).filter((s) => s !== "");
    const firstTitle = typeof reqs[0]?.["title"] === "string" ? reqs[0]["title"] : undefined;
    const detail = [ids.join(", "), firstTitle].filter((part) => part && part.length > 0).join(" — ");
    return {
      target: id,
      kind: "session",
      status: "waiting-input",
      summary: detail.length > 0 ? `session ${id} waiting for input: ${detail}` : `session ${id} waiting for input`,
      data,
      elapsedMs,
    };
  }
  if (rawStatus === "idle") {
    const state = typeof obj["state"] === "string" ? obj["state"] : "idle";
    return {
      target: id,
      kind: "session",
      status: state === "ended" ? "ended" : "idle",
      summary: state === "ended" ? `session ${id} has ended` : `session ${id} is idle`,
      data,
      elapsedMs,
    };
  }
  if (rawStatus === "completed") {
    return {
      target: id,
      kind: "session",
      status: "completed",
      summary: summarizeSessionAnswer(id, obj["value"]),
      data,
      elapsedMs,
    };
  }
  if (rawStatus === "ended") {
    const how = typeof obj["how"] === "string" ? obj["how"] : "unknown";
    const diag = typeof obj["diagnostic"] === "string" && obj["diagnostic"].length > 0 ? `: ${obj["diagnostic"]}` : "";
    return {
      target: id,
      kind: "session",
      status: "ended",
      summary: `session ${id} turn ended (${how})${diag}`,
      data,
      elapsedMs,
    };
  }
  return {
    target: id,
    kind: "session",
    status: rawStatus,
    summary: `session ${id} ${rawStatus}`,
    data,
    elapsedMs,
  };
}

async function waitForMission(
  api: NiwaApi,
  id: string,
  opts: WaitOptions,
  signal: AbortSignal,
): Promise<WaitResult> {
  const start = performance.now();
  const deadline = start + opts.timeoutMs;
  let since = opts.cursor;

  if (since === undefined) {
    const status = await api.call(actionName("swarm.status"), { mission: id }, { signal });
    const obj = isObject(status) ? status : {};
    const state = typeof obj["state"] === "string" ? obj["state"] : undefined;
    const boardSeq = typeof obj["boardSeq"] === "number" ? obj["boardSeq"] : 0;
    const attention = obj["attention"] === true || (typeof obj["attentionCount"] === "number" && obj["attentionCount"] > 0);

    if (state !== undefined && TERMINAL_MISSION_STATES.has(state)) {
      return {
        target: id,
        kind: "mission",
        status: state,
        summary: `mission ${id} is ${state} (head #${String(boardSeq)})`,
        data: status,
        elapsedMs: Math.round(performance.now() - start),
      };
    }
    if (attention && !opts.ignoreRequests) {
      const count = typeof obj["attentionCount"] === "number" ? obj["attentionCount"] : 1;
      return {
        target: id,
        kind: "mission",
        status: "attention",
        summary: `mission ${id} needs attention (${String(count)} item(s), head #${String(boardSeq)})`,
        data: status,
        elapsedMs: Math.round(performance.now() - start),
      };
    }
    since = boardSeq;
  }

  let currentSince = since;
  for (;;) {
    if (signal.aborted) throw abortError(signal);
    const remaining = Math.max(0, Math.ceil(deadline - performance.now()));
    const sliceMs = Math.min(remaining, SWARM_WAIT_SLICE_MS);
    const out = await api.call(
      actionName("swarm.wait"),
      {
        mission: id,
        since: currentSince,
        ...(opts.channel === undefined ? {} : { channel: opts.channel }),
        ...(opts.ignoreRequests ? { ignoreAttention: true } : {}),
        timeoutMs: sliceMs,
      },
      { signal },
    );
    const obj = isObject(out) ? out : {};
    const state = typeof obj["state"] === "string" ? obj["state"] : "timeout";
    const items = Array.isArray(obj["items"]) ? obj["items"] : [];
    const through = typeof obj["through"] === "number" ? obj["through"] : currentSince;
    const head = typeof obj["head"] === "number" ? obj["head"] : through;

    if (state === "messages" || items.length > 0) {
      const latest = items.at(-1);
      const author = isObject(latest) && typeof latest["author"] === "string" ? ` (latest by ${latest["author"]})` : "";
      return {
        target: id,
        kind: "mission",
        status: "messages",
        summary: `mission ${id}: ${String(items.length)} new message(s) through #${String(through)}${author}`,
        data: out,
        elapsedMs: Math.round(performance.now() - start),
      };
    }
    if (state === "closed") {
      return {
        target: id,
        kind: "mission",
        status: "closed",
        summary: `mission ${id} closed (head #${String(head)})`,
        data: out,
        elapsedMs: Math.round(performance.now() - start),
      };
    }
    if (state === "attention") {
      const reqs = Array.isArray(obj["openRequests"]) ? obj["openRequests"].filter(isObject) : [];
      const events = Array.isArray(obj["events"]) ? obj["events"].filter(isObject) : [];
      const reqSummary = reqs
        .map((r) => [r["id"], r["title"]].filter((v) => typeof v === "string" && v.length > 0).join(": "))
        .filter((s) => s.length > 0);
      const eventSummary = events
        .map((e) => (typeof e["summary"] === "string" ? e["summary"] : typeof e["kind"] === "string" ? e["kind"] : ""))
        .filter((s) => s.length > 0);
      const detail = [...reqSummary, ...eventSummary].slice(0, 3).join("; ");
      return {
        target: id,
        kind: "mission",
        status: "attention",
        summary: detail.length > 0 ? `mission ${id} needs attention: ${detail}` : `mission ${id} needs attention (head #${String(head)})`,
        data: out,
        elapsedMs: Math.round(performance.now() - start),
      };
    }
    if (state === "event") {
      const events = Array.isArray(obj["events"]) ? obj["events"].filter(isObject) : [];
      const detail = events
        .map((e) => (typeof e["summary"] === "string" ? e["summary"] : typeof e["kind"] === "string" ? e["kind"] : ""))
        .filter((s) => s.length > 0)
        .slice(0, 3)
        .join("; ");
      return {
        target: id,
        kind: "mission",
        status: "event",
        summary: detail.length > 0 ? `mission ${id} event: ${detail}` : `mission ${id} event (head #${String(head)})`,
        data: out,
        elapsedMs: Math.round(performance.now() - start),
      };
    }
    if (through > currentSince) currentSince = through;
    if (opts.timeoutMs === 0 || performance.now() >= deadline) {
      return {
        target: id,
        kind: "mission",
        status: "timeout",
        summary: `mission ${id} timed out with no new events (cursor #${String(currentSince)})`,
        data: out,
        elapsedMs: Math.round(performance.now() - start),
      };
    }
  }
}

async function waitForRun(
  api: NiwaApi,
  id: string,
  opts: WaitOptions,
  signal: AbortSignal,
): Promise<WaitResult> {
  const start = performance.now();
  // `workflow.wait` requires a positive integer timeoutMs (>= 1).
  const timeoutMs = Math.max(1, opts.timeoutMs);
  const data = await api.call(actionName("workflow.wait"), { run: id, timeoutMs }, { signal });
  const elapsedMs = Math.round(performance.now() - start);
  const obj = isObject(data) ? data : {};
  const state = typeof obj["state"] === "string" ? obj["state"] : "unknown";

  if (state === "running") {
    const waiting = typeof obj["waiting"] === "string" && obj["waiting"].length > 0 ? ` (${obj["waiting"]})` : "";
    return {
      target: id,
      kind: "run",
      status: "timeout",
      summary: `run ${id} still running${waiting} (timed out after ${String(elapsedMs)}ms)`,
      data,
      elapsedMs,
    };
  }
  if (state === "paused") {
    const reason = typeof obj["reason"] === "string" && obj["reason"].length > 0 ? `: ${obj["reason"]}` : "";
    const reqs = Array.isArray(obj["requests"]) && obj["requests"].length > 0
      ? ` [requests: ${obj["requests"].map(String).join(", ")}]`
      : "";
    return {
      target: id,
      kind: "run",
      status: "paused",
      summary: `run ${id} paused${reason}${reqs}`,
      data,
      elapsedMs,
    };
  }
  if (state === "finished") {
    const outcome = isObject(obj["outcome"]) ? obj["outcome"] : undefined;
    const outcomeStatus = typeof outcome?.["status"] === "string" ? outcome["status"] : "done";
    const status = outcomeStatus === "failed" || outcomeStatus === "cancelled" ? outcomeStatus : "finished";
    return {
      target: id,
      kind: "run",
      status,
      summary: `run ${id} finished (${outcomeStatus})`,
      data,
      elapsedMs,
    };
  }
  return {
    target: id,
    kind: "run",
    status: state,
    summary: `run ${id} ${state}`,
    data,
    elapsedMs,
  };
}

async function waitForRequest(
  api: NiwaApi,
  id: string,
  opts: WaitOptions,
  signal: AbortSignal,
): Promise<WaitResult> {
  const start = performance.now();
  const deadline = start + opts.timeoutMs;

  const readRequest = async (): Promise<{ status: string; data: unknown }> => {
    const data = await api.call(actionName("request.get"), { id }, { signal });
    const obj = isObject(data) ? data : {};
    const status = typeof obj["status"] === "string" ? obj["status"] : "unknown";
    return { status, data };
  };

  let current = await readRequest();
  if (current.status !== "open") {
    return {
      target: id,
      kind: "request",
      status: current.status,
      summary: `request ${id} ${current.status}`,
      data: current.data,
      elapsedMs: Math.round(performance.now() - start),
    };
  }
  if (opts.timeoutMs === 0) {
    return {
      target: id,
      kind: "request",
      status: "timeout",
      summary: `request ${id} still open (timed out after 0ms)`,
      data: current.data,
      elapsedMs: Math.round(performance.now() - start),
    };
  }

  // Prefer journal record watch (`niwa.records.search` with `waitMs`) for zero-latency wakeups,
  // falling back cleanly to bounded abortable polling when journal read access is absent.
  let journalCursor: number | undefined;
  let watchSupported = true;
  try {
    const head = await api.call(RECORDS_READ_ACTION, { tail: 1 }, { signal });
    if (isObject(head) && typeof head["next"] === "number") {
      journalCursor = head["next"];
    } else {
      watchSupported = false;
    }
  } catch (error) {
    if (signal.aborted) throw error;
    watchSupported = false;
  }

  for (;;) {
    if (signal.aborted) throw abortError(signal);
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) {
      return {
        target: id,
        kind: "request",
        status: "timeout",
        summary: `request ${id} still open (timed out after ${String(Math.round(performance.now() - start))}ms)`,
        data: current.data,
        elapsedMs: Math.round(performance.now() - start),
      };
    }

    if (watchSupported && journalCursor !== undefined) {
      try {
        const res = await api.call(
          RECORDS_SEARCH_ACTION,
          {
            from: journalCursor,
            filter: { request: id },
            waitMs: Math.min(remaining, REQUEST_WATCH_SLICE_MS),
            limit: 1,
          },
          { signal },
        );
        if (isObject(res) && typeof res["next"] === "number") {
          journalCursor = res["next"];
        }
      } catch (error) {
        if (signal.aborted) throw error;
        watchSupported = false;
        await sleepAbortable(Math.min(remaining, REQUEST_POLL_INTERVAL_MS), signal);
      }
    } else {
      await sleepAbortable(Math.min(remaining, REQUEST_POLL_INTERVAL_MS), signal);
    }

    current = await readRequest();
    if (current.status !== "open") {
      return {
        target: id,
        kind: "request",
        status: current.status,
        summary: `request ${id} ${current.status}`,
        data: current.data,
        elapsedMs: Math.round(performance.now() - start),
      };
    }
  }
}

async function waitForTarget(
  api: NiwaApi,
  target: ParsedWaitTarget,
  opts: WaitOptions,
  signal: AbortSignal,
): Promise<WaitResult> {
  switch (target.kind) {
    case "session":
      return waitForSession(api, target.id, opts, signal);
    case "mission":
      return waitForMission(api, target.id, opts, signal);
    case "run":
      return waitForRun(api, target.id, opts, signal);
    case "request":
      return waitForRequest(api, target.id, opts, signal);
  }
}

/** Format a `WaitResult` concisely for human-readable CLI output. */
export function renderWaitResult(result: WaitResult): string {
  return `[${result.status}] ${result.summary}`;
}

/**
 * Execute `niwa wait`: wait for one or more targets concurrently, returning on the first wakeup
 * and cancelling all remaining waiters via a shared AbortController.
 */
export async function wait(
  api: NiwaApi,
  args: readonly string[],
  globalJson: boolean,
  externalSignal?: AbortSignal,
): Promise<{ readonly result: WaitResult; readonly json: boolean }> {
  const opts = parseWaitArgs(args, globalJson);
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal?.aborted) {
    controller.abort(externalSignal.reason);
  } else {
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    if (opts.targets.length === 1) {
      const result = await waitForTarget(api, opts.targets[0]!, opts, controller.signal);
      return { result, json: opts.json };
    }

    let settled = false;
    const result = await new Promise<WaitResult>((resolve, reject) => {
      for (const target of opts.targets) {
        waitForTarget(api, target, opts, controller.signal).then(
          (wakeup) => {
            if (settled) return;
            settled = true;
            controller.abort();
            resolve(wakeup);
          },
          (error) => {
            if (settled) return;
            settled = true;
            controller.abort();
            reject(error);
          },
        );
      }
    });
    return { result, json: opts.json };
  } finally {
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}
