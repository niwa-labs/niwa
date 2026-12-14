/**
 * Zero-Zod, zero-heavy-import lightweight Unix socket client for niwa.
 *
 * Uses only Node builtins (`node:fs`, `node:net`, `node:os`, `node:path`) and shared NDJSON
 * framing so fast CLI paths connect, authenticate, and dispatch calls without loading `zod`,
 * `@niwa-labs/core` runtime schemas, or `bun:sqlite`.
 */

import { existsSync, readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

import type {
  CallOptions,
  DescribeOptions,
  Description,
  Fault,
  LiveFrame,
  PartialDescription,
  StoredRecord,
  Token,
} from "@niwa-labs/core";

import { lineDecoder } from "./framing.ts";
import { expandHome } from "./home.ts";

export { livingHolderPid } from "./holder.ts";
export {
  CWD_FIELD,
  DIRECTORY_FIELD,
  takesCwd,
  takesDirectory,
  withWorkingDirectory,
  type WorkingDirectoryOptions,
} from "./working-directory.ts";

const OWNER_TOKEN_FILE = "owner.token";
const TOKEN_ENV = "NIWA_ID";
const TOKEN_PATTERN = /^[A-Za-z0-9]{1,32}$/;
const CLOSED_MESSAGE = "the connection to the niwa host is closed";
const HELLO_ID = 1;

/** A static token or a provider called when opening a socket. */
export type LiteTokenSource = string | (() => string | undefined);

/** Options for opening a lightweight socket connection to a niwa host. */
export interface LiteConnectOptions {
  /** The host home directory (`~` is expanded). */
  readonly home: string;
  /** Client label sent in `hello` (for display only; identity comes from `token`). */
  readonly id?: string;
  /** Optional bearer token (or provider) sent in `hello`. */
  readonly token?: LiteTokenSource;
  /** Optional default timeout in milliseconds for connect, call, describe, and subscribe. */
  readonly timeoutMs?: number;
}

/** Per-call options for `LiteClient.call`. */
export interface LiteCallOptions extends CallOptions {
  /** Override the connection timeout for this single call, in milliseconds. */
  readonly timeoutMs?: number;
}

/** One structured diagnostic hint carried on a failed wire call. */
export interface LiteDiagnosticHint {
  readonly op: string;
  readonly target?: string;
  readonly why: string;
  readonly fix?: string;
}

/** Grant refusal details carried on a failed wire call. */
export interface LiteDenied {
  readonly grant: string;
  readonly missing: string;
  readonly record?: string;
}

/** Record-guard refusal details carried on a failed wire call. */
export interface LiteRefusal {
  readonly code: string;
  readonly reason: string;
  readonly entity: string;
  readonly recordType: string;
  readonly audit: StoredRecord;
}

/** Callback invoked for each live frame received on a subscribed channel. */
export type LiteLiveHandler = (frame: LiveFrame) => void;

/** Error reported by the host (or wire transport) over the lightweight socket client. */
export class LiteHostError extends Error {
  readonly code: string | undefined;
  /** Alias for `code`, matching CLI error formatting (`CliResult.errorCode`). */
  readonly errorCode: string | undefined;
  readonly denied: LiteDenied | undefined;
  readonly hints: readonly LiteDiagnosticHint[] | undefined;
  readonly details: Fault | undefined;
  readonly refusal: LiteRefusal | undefined;

  constructor(
    message: string,
    opts?: {
      readonly code?: string;
      readonly denied?: LiteDenied;
      readonly hints?: readonly LiteDiagnosticHint[];
      readonly details?: Fault;
      readonly refusal?: LiteRefusal;
    },
  ) {
    super(message);
    this.name = "LiteHostError";
    const resolvedCode = opts?.refusal?.code ?? opts?.details?.code ?? opts?.code;
    this.code = resolvedCode;
    this.errorCode = resolvedCode;
    this.denied = opts?.denied;
    this.hints = opts?.hints;
    this.details = opts?.details;
    this.refusal = opts?.refusal;
  }
}

/** Lightweight socket client surface. */
export interface LiteClient {
  /** Call a host action by name. */
  call<O = unknown>(action: string, input?: unknown, opts?: LiteCallOptions): Promise<O>;
  /** Fetch the full or targeted host description over wire `op: "describe"`. */
  describe(): Promise<Description>;
  describe(opts: DescribeOptions & { readonly parts?: undefined }): Promise<Description>;
  describe(opts?: DescribeOptions): Promise<PartialDescription>;
  /**
   * Subscribe to live frames on `channel`. Resolves once the host has registered the listener.
   * Returns an unsubscribe function that closes the subscription socket.
   */
  subscribe(channel: string, fn: LiteLiveHandler): Promise<() => void>;
  /** Close the socket and all active subscriptions. Pending calls reject. */
  close(): Promise<void>;
}

/** Expand leading `~` in a niwa home path using the current user's home directory. */
export function expandHomeLite(home: string): string {
  return expandHome(home);
}

/** The path of the Unix socket a host listens on for `home` (`~` expanded). */
export function socketPathLite(home: string): string {
  if (typeof home !== "string" || home.length === 0) {
    throw new TypeError("a home must be a non-empty path");
  }
  return `${expandHome(home)}/niwa.sock`;
}

/**
 * Resolve the niwa home directory from CLI flags and environment:
 * `--home <dir>` / `--home=<dir>`, else `NIWA_HOME`, else `~/.niwa`.
 */
export function homeOfLite(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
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

/** Validate a niwa token (1 to 32 ASCII letters or digits) without pulling `zod`. */
export function tokenLite(text: string): Token {
  if (typeof text !== "string" || !TOKEN_PATTERN.test(text)) {
    throw new TypeError("a token is 1 to 32 letters or digits");
  }
  return text as Token;
}

/** Read the owner's token from `<home>/owner.token`, if present. */
export function readOwnerTokenLite(home: string): Token | undefined {
  const path = `${expandHome(home)}/${OWNER_TOKEN_FILE}`;
  if (!existsSync(path)) return undefined;
  return tokenLite(readFileSync(path, "utf8").trim());
}

/** Resolve the token for a surface: `NIWA_ID` from `env`, else `<home>/owner.token`. */
export function tokenOfLite(
  home: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Token | undefined {
  const given = env[TOKEN_ENV]?.trim();
  if (given !== undefined && given !== "") return tokenLite(given);
  return readOwnerTokenLite(home);
}

/** True when a connect error means no host is listening on the socket (`ENOENT` / `ECONNREFUSED`). */
export function isHostDownError(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? (error as { code?: unknown }).code : undefined;
  return code === "ENOENT" || code === "ECONNREFUSED";
}

function validateName(what: string, value: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${what} must not be empty`);
  }
  if (/\s/.test(value)) {
    throw new TypeError(`${what} must not contain whitespace: ${JSON.stringify(value)}`);
  }
  return value;
}

function resolveToken(source: LiteTokenSource | undefined): Token | undefined {
  const raw = typeof source === "function" ? source() : source;
  if (raw === undefined) return undefined;
  return tokenLite(raw);
}

function cancelledOf(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("the call was cancelled");
  error.name = "AbortError";
  return error;
}

function encodeFrame(msg: Record<string, unknown>): string {
  const text = JSON.stringify(msg);
  if (text === undefined) throw new TypeError("a wire message must be a JSON value");
  return `${text}\n`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseDenied(value: unknown): LiteDenied | undefined {
  if (!isPlainObject(value)) return undefined;
  if (typeof value["grant"] !== "string" || typeof value["missing"] !== "string") return undefined;
  const record = typeof value["record"] === "string" ? value["record"] : undefined;
  return {
    grant: value["grant"],
    missing: value["missing"],
    ...(record === undefined ? {} : { record }),
  };
}

function parseHints(value: unknown): readonly LiteDiagnosticHint[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: LiteDiagnosticHint[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) continue;
    if (typeof item["op"] !== "string" || typeof item["why"] !== "string") continue;
    out.push({
      op: item["op"],
      why: item["why"],
      ...(typeof item["target"] === "string" ? { target: item["target"] } : {}),
      ...(typeof item["fix"] === "string" ? { fix: item["fix"] } : {}),
    });
  }
  return out;
}

function parseFault(value: unknown): Fault | undefined {
  if (!isPlainObject(value)) return undefined;
  if (
    typeof value["code"] !== "string" ||
    typeof value["retryable"] !== "boolean" ||
    typeof value["message"] !== "string"
  ) {
    return undefined;
  }
  return value as unknown as Fault;
}

function parseRefusal(value: unknown): LiteRefusal | undefined {
  if (!isPlainObject(value)) return undefined;
  if (
    typeof value["code"] !== "string" ||
    typeof value["reason"] !== "string" ||
    typeof value["entity"] !== "string" ||
    typeof value["recordType"] !== "string" ||
    !isPlainObject(value["audit"])
  ) {
    return undefined;
  }
  return {
    code: value["code"],
    reason: value["reason"],
    entity: value["entity"],
    recordType: value["recordType"],
    audit: value["audit"] as unknown as StoredRecord,
  };
}

function hostErrorFromFrame(frame: Record<string, unknown>): LiteHostError {
  const refusal = parseRefusal(frame["refusal"]);
  const details = parseFault(frame["details"]);
  const denied = parseDenied(frame["denied"]);
  const hints = parseHints(frame["hints"]);
  const rawError = typeof frame["error"] === "string" ? frame["error"] : "host error";
  const rawCode = typeof frame["code"] === "string" ? frame["code"] : undefined;
  const message = details !== undefined ? details.message : rawError;
  return new LiteHostError(message, {
    code: rawCode,
    denied,
    hints,
    details,
    refusal,
  });
}

function openUnixSocket(path: string, timeoutMs?: number): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    let settled = false;
    const socket = createConnection(path);
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      socket.off("connect", onConnect);
      socket.off("error", onError);
    };

    const onConnect = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };

    const onError = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };

    socket.once("connect", onConnect);
    socket.once("error", onError);

    if (timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.destroy();
        reject(new LiteHostError(`connect timed out after ${String(timeoutMs)}ms`, { code: "ETIMEDOUT" }));
      }, timeoutMs);
      timer.unref?.();
    }
  });
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

class LiteWireConnection {
  private readonly socket: Socket;
  private readonly decoder: (chunk: Uint8Array | string) => void;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly subscriptionIds = new Set<number>();
  private readonly onFrame: LiteLiveHandler | undefined;
  private nextId = HELLO_ID + 1;
  private isClosed = false;
  private lastError: Error | null = null;

  constructor(
    socket: Socket,
    clientId: string,
    token: Token | undefined,
    onFrame?: LiteLiveHandler,
  ) {
    this.socket = socket;
    this.onFrame = onFrame;
    this.decoder = lineDecoder((message) => this.handleMessage(message), {
      onError: (error) => this.die(error),
    });

    socket.on("data", (chunk: Buffer | string) => {
      this.decoder(chunk);
    });
    socket.on("error", (error: Error) => {
      this.die(error);
    });
    socket.on("end", () => {
      this.die();
    });
    socket.on("close", () => {
      this.die();
    });

    try {
      this.send({
        id: HELLO_ID,
        op: "hello",
        client: clientId,
        ...(token === undefined ? {} : { token }),
      });
    } catch (error) {
      this.die(error instanceof Error ? error : new LiteHostError(String(error)));
      throw error;
    }
  }

  request(
    build: (id: number) => Record<string, unknown>,
    opts?: { readonly signal?: AbortSignal; readonly timeoutMs?: number; readonly isSubscription?: boolean },
  ): Promise<unknown> {
    if (this.isClosed) return Promise.reject(this.closedError());
    const signal = opts?.signal;
    if (signal?.aborted) return Promise.reject(cancelledOf(signal));
    const id = this.nextId++;
    if (opts?.isSubscription) this.subscriptionIds.add(id);

    return new Promise<unknown>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const settle = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener("abort", onAbort);
      };

      const cancelOnHost = (): void => {
        try {
          if (!this.isClosed) this.send({ id, op: "cancel" });
        } catch {
          // Best-effort cancel: the caller already receives its local error.
        }
      };

      const onAbort = (): void => {
        if (!this.pending.delete(id)) return;
        settle();
        cancelOnHost();
        reject(cancelledOf(signal!));
      };

      this.pending.set(id, {
        resolve: (value) => {
          settle();
          resolve(value);
        },
        reject: (error) => {
          settle();
          reject(error);
        },
      });

      signal?.addEventListener("abort", onAbort, { once: true });

      const timeoutMs = opts?.timeoutMs;
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          settle();
          cancelOnHost();
          reject(new LiteHostError(`request timed out after ${String(timeoutMs)}ms`, { code: "ETIMEDOUT" }));
        }, timeoutMs);
        timer.unref?.();
      }

      try {
        this.send(build(id));
      } catch (error) {
        this.pending.delete(id);
        settle();
        reject(error instanceof Error ? error : new LiteHostError(String(error)));
      }
    });
  }

  close(): void {
    this.die();
  }

  private send(msg: Record<string, unknown>): void {
    if (this.isClosed || this.socket.destroyed) throw this.closedError();
    const payload = encodeFrame(msg);
    this.socket.write(payload);
  }

  private handleMessage(raw: unknown): void {
    if (this.isClosed) return;
    if (!isPlainObject(raw)) {
      this.die(new LiteHostError("not a valid host message"));
      return;
    }
    const id = raw["id"];
    if (typeof id !== "number" || !Number.isInteger(id) || id < 0) {
      this.die(new LiteHostError("not a valid host message"));
      return;
    }

    if ("frame" in raw) {
      const frame = raw["frame"];
      if (!isPlainObject(frame) || typeof frame["channel"] !== "string") {
        this.die(new LiteHostError("not a valid live frame"));
        return;
      }
      this.onFrame?.({ channel: frame["channel"], data: frame["data"] });
      return;
    }

    if ("record" in raw) {
      return;
    }

    if (typeof raw["ok"] !== "boolean") {
      this.die(new LiteHostError("not a valid host message"));
      return;
    }

    const pending = this.pending.get(id);
    if (raw["ok"] === true) {
      this.pending.delete(id);
      pending?.resolve(raw["value"]);
      return;
    }

    const error = hostErrorFromFrame(raw);
    if (id === HELLO_ID || this.subscriptionIds.has(id)) {
      this.die(error);
      return;
    }
    this.pending.delete(id);
    pending?.reject(error);
  }

  private die(error?: Error): void {
    if (this.isClosed) return;
    this.isClosed = true;
    if (error !== undefined) this.lastError = error;
    const reason = this.closedError();
    for (const pending of this.pending.values()) pending.reject(reason);
    this.pending.clear();
    try {
      this.socket.destroy();
    } catch {
      // Socket already closed.
    }
  }

  private closedError(): Error {
    return this.lastError ?? new LiteHostError(CLOSED_MESSAGE);
  }
}

/**
 * Connect to a niwa host over its Unix socket without importing `zod` or `@niwa-labs/core` runtime
 * schemas. Rejects with the underlying socket error (`ENOENT` / `ECONNREFUSED`) when no host is up.
 */
export async function connectLite(opts: LiteConnectOptions): Promise<LiteClient> {
  const path = socketPathLite(opts.home);
  const clientId = validateName("client id", opts.id ?? `lite-${String(process.pid)}`);
  const defaultTimeoutMs = opts.timeoutMs;
  const socket = await openUnixSocket(path, defaultTimeoutMs);
  const token = resolveToken(opts.token);
  const main = new LiteWireConnection(socket, clientId, token);
  const subscriptions = new Set<LiteWireConnection>();
  let closed = false;

  const describeImpl = async (filter?: DescribeOptions): Promise<Description | PartialDescription> => {
    const value = await main.request(
      (id) => ({
        id,
        op: "describe",
        ...(filter?.action === undefined ? {} : { action: filter.action }),
        ...(filter?.plugin === undefined ? {} : { plugin: filter.plugin }),
        ...(filter?.parts === undefined ? {} : { parts: [...filter.parts] }),
      }),
      { timeoutMs: defaultTimeoutMs },
    );
    if (!isPlainObject(value) || !Array.isArray(value["actions"]) || !Array.isArray(value["types"])) {
      throw new LiteHostError("the host did not return the description");
    }
    return value as unknown as Description | PartialDescription;
  };

  return {
    async call<O = unknown>(action: string, input?: unknown, callOpts?: LiteCallOptions): Promise<O> {
      const reason = callOpts?.reason;
      const operation = callOpts?.operation;
      return (await main.request(
        (id) => ({
          id,
          op: "call",
          action,
          ...(input === undefined ? {} : { input }),
          ...(reason === undefined ? {} : { reason }),
          ...(operation === undefined ? {} : { operation }),
        }),
        {
          signal: callOpts?.signal,
          timeoutMs: callOpts?.timeoutMs ?? defaultTimeoutMs,
        },
      )) as O;
    },

    describe: describeImpl as LiteClient["describe"],

    async subscribe(channel: string, fn: LiteLiveHandler): Promise<() => void> {
      if (closed) throw new LiteHostError(CLOSED_MESSAGE);
      const validChannel = validateName("channel", channel);
      const subSocket = await openUnixSocket(path, defaultTimeoutMs);
      if (closed) {
        subSocket.destroy();
        throw new LiteHostError(CLOSED_MESSAGE);
      }
      const subConn = new LiteWireConnection(subSocket, clientId, resolveToken(opts.token), fn);
      subscriptions.add(subConn);
      try {
        await subConn.request(
          (id) => ({ id, op: "live.subscribe", channel: validChannel }),
          { timeoutMs: defaultTimeoutMs, isSubscription: true },
        );
      } catch (error) {
        subscriptions.delete(subConn);
        subConn.close();
        throw error;
      }
      return () => {
        subscriptions.delete(subConn);
        subConn.close();
      };
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const sub of [...subscriptions]) sub.close();
      subscriptions.clear();
      main.close();
    },
  };
}
