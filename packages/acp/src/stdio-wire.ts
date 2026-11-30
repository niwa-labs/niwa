/**
 * Stdio wiring for an ACP child process: UTF-8 stdout framing into `AcpClient`, safe stdin writes
 * with closed-stream `"unsent"` detection and backpressure visibility, bounded stderr tail capture,
 * overflow handling, and clean detach.
 */

import type { Readable, Writable } from "node:stream";

import { AcpClient } from "./client.ts";
import type { AgentNotification, AgentRequest, Written } from "./client.ts";
import { StderrTail } from "./stderr-tail.ts";

const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;

/** Minimal process-like shape accepted by {@link attachStdioAcp}. Both Node `ChildProcess` and sandbox `AgentProcess` fit. */
export interface StdioProcess {
  readonly stdin?: Writable | null;
  readonly stdout?: Readable | null;
  readonly stderr?: Readable | null;
}

/** Handlers and limits for {@link attachStdioAcp}. */
export interface StdioAcpHandlers {
  readonly onRequest: (request: AgentRequest) => void;
  readonly onNotification: (notification: AgentNotification) => void;
  /** A stdout line that could not be parsed as JSON-RPC 2.0. Optional; defaults to no-op. */
  readonly onUnreadable?: (line: string, error: unknown) => void;
  /** Called when a stdout line exceeds `maxLineBytes`. When omitted, closes the wire with an overflow reason. */
  readonly onOverflow?: () => void;
  /** Called on each decoded UTF-8 stderr chunk, in addition to capturing it in `stderr`. */
  readonly onStderr?: (chunk: string) => void;
  /** Called once when `child.stdout` emits `"end"`. */
  readonly onStdoutEnd?: () => void;
  /** Called when a stdin write fails asynchronously (e.g. `EPIPE`) or throws synchronously. */
  readonly onWriteError?: (error: Error) => void;
  /** Default RPC call timeout in ms. Default: `60_000`. */
  readonly callTimeoutMs?: number;
  /** Maximum bytes permitted for one stdout JSON-RPC line. Default: 16 MiB. */
  readonly maxLineBytes?: number;
  /** Maximum bytes retained in the stderr tail buffer (ignored when `stderr` is supplied). */
  readonly maxStderrBytes?: number;
  /** External `StderrTail` instance to populate instead of creating a new one. */
  readonly stderr?: StderrTail;
  /** Optional guard; returning `false` causes writes to immediately report `"unsent"`. */
  readonly canWrite?: () => boolean;
}

/** Active stdio ACP wire returned by {@link attachStdioAcp}. */
export interface StdioAcpWire {
  /** The wired `AcpClient`. */
  readonly client: AcpClient;
  /** Bounded UTF-8 ring-buffer of the child's stderr output. */
  readonly stderr: StderrTail;
  /** Promise that settles when the most recent stdin write callback succeeds or fails. */
  readonly lastWrite: Promise<void>;
  /** Whether `child.stdin` is currently backpressured (`write()` returned `false` before `"drain"`). */
  readonly backpressured: boolean;
  /** Resolves immediately when not backpressured, or waits until `"drain"`, stream end/error, or detach. */
  drain(): Promise<void>;
  /** Detach all stdio listeners and close `client` with `reason`, failing any in-flight calls. */
  close(reason: string): void;
  /** Detach all listeners attached to `child`'s streams without closing `client`. */
  detach(): void;
}

/** Whether a writable stream can still accept a line. */
export function isStdioWritable(stream: Writable | null | undefined): stream is Writable {
  return (
    stream !== undefined &&
    stream !== null &&
    stream.writable &&
    !stream.destroyed &&
    !stream.writableEnded
  );
}

/**
 * Attach an {@link AcpClient} and {@link StderrTail} to a child process's stdio streams.
 *
 * - Decodes `child.stdout` as UTF-8 and feeds chunks directly into `AcpClient.feed`.
 * - Writes lines to `child.stdin` with closed-stream `"unsent"` detection, backpressure tracking,
 *   and error swallowing on `stdin` so broken pipes never surface as unhandled `"error"` events.
 * - Captures `child.stderr` as UTF-8 in a bounded {@link StderrTail}.
 * - Provides `detach()` and `close(reason)` to remove every registered stream listener cleanly.
 */
export function attachStdioAcp(child: StdioProcess, handlers: StdioAcpHandlers): StdioAcpWire {
  const stderr = handlers.stderr ?? new StderrTail(handlers.maxStderrBytes);
  const stdin = child.stdin ?? undefined;
  const stdout = child.stdout ?? undefined;
  const stderrStream = child.stderr ?? undefined;

  let detached = false;
  let stdinClosed = stdin === undefined || stdin.closed === true;
  let backpressured = false;
  let lastWrite: Promise<void> = Promise.resolve();
  const drainWaiters: Array<() => void> = [];

  const releaseDrainWaiters = (): void => {
    backpressured = false;
    for (const wake of drainWaiters.splice(0)) wake();
  };

  const onStdinDrain = (): void => {
    releaseDrainWaiters();
  };

  const onStdinError = (): void => {
    // Broken pipe errors are surfaced via write callbacks / `onWriteError` and process exit.
    releaseDrainWaiters();
  };

  const onStdinClose = (): void => {
    stdinClosed = true;
    releaseDrainWaiters();
    if (detached && stdin !== undefined) {
      stdin.off("error", onStdinError);
    }
  };

  const write = (line: string): Written => {
    if (detached || handlers.canWrite?.() === false || !isStdioWritable(stdin)) {
      return "unsent";
    }
    let resolveWrite!: () => void;
    let rejectWrite!: (error: Error) => void;
    const pending = new Promise<void>((resolve, reject) => {
      resolveWrite = resolve;
      rejectWrite = reject;
    });
    // Avoid unhandledRejection when a caller does not await `wire.lastWrite`.
    pending.catch(() => undefined);
    lastWrite = pending;

    try {
      const flushed = stdin.write(`${line}\n`, (error) => {
        if (error !== null && error !== undefined) {
          const failure = error instanceof Error ? error : new Error(String(error));
          rejectWrite(failure);
          handlers.onWriteError?.(failure);
        } else {
          resolveWrite();
        }
      });
      if (!flushed) backpressured = true;
      return "accepted";
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      rejectWrite(failure);
      handlers.onWriteError?.(failure);
      // Rethrow so `AcpClient.send` settles immediately as `uncertain` and `notify/reply/refuse` report `"unknown"`.
      throw failure;
    }
  };

  const client = new AcpClient({
    write,
    onRequest: handlers.onRequest,
    onNotification: handlers.onNotification,
    onUnreadable: (line, error) => handlers.onUnreadable?.(line, error),
    onOverflow: () => {
      if (handlers.onOverflow !== undefined) {
        handlers.onOverflow();
      } else {
        close("a line of the agent's output was longer than the frame budget");
      }
    },
    callTimeoutMs: handlers.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
    maxLineBytes: handlers.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
  });

  const onStdoutData = (chunk: string | Buffer): void => {
    client.feed(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
  };

  const onStdoutEnd = (): void => {
    handlers.onStdoutEnd?.();
  };

  const onStderrData = (chunk: string | Buffer): void => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    stderr.push(text);
    handlers.onStderr?.(text);
  };

  if (stdin !== undefined) {
    stdin.on("error", onStdinError);
    stdin.on("drain", onStdinDrain);
    stdin.on("close", onStdinClose);
  }
  if (stdout !== undefined) {
    stdout.setEncoding?.("utf8");
    stdout.on("data", onStdoutData);
    stdout.once("end", onStdoutEnd);
  }
  if (stderrStream !== undefined) {
    stderrStream.setEncoding?.("utf8");
    stderrStream.on("data", onStderrData);
  }

  const detach = (): void => {
    if (detached) return;
    detached = true;
    releaseDrainWaiters();
    if (stdin !== undefined) {
      stdin.off("drain", onStdinDrain);
      stdin.off("close", onStdinClose);
      if (stdinClosed || stdin.closed) {
        stdin.off("error", onStdinError);
      } else {
        // Keep the passive error listener attached until `stdin` closes so late async `EPIPE`
        // errors from in-flight writes never become uncaught exceptions.
        stdin.once("close", onStdinClose);
      }
    }
    if (stdout !== undefined) {
      stdout.off("data", onStdoutData);
      stdout.off("end", onStdoutEnd);
    }
    if (stderrStream !== undefined) {
      stderrStream.off("data", onStderrData);
    }
  };

  const close = (reason: string): void => {
    detach();
    client.close(reason);
  };

  const drain = (): Promise<void> => {
    if (!backpressured || detached || !isStdioWritable(stdin)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      drainWaiters.push(resolve);
    });
  };

  return {
    client,
    stderr,
    get lastWrite() {
      return lastWrite;
    },
    get backpressured() {
      return backpressured;
    },
    drain,
    close,
    detach,
  };
}
