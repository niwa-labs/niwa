/**
 * The ACP transport of the DeepSeek Harness (`dsh --profile acp`).
 *
 * DeepSeek Harness speaks the Agent Client Protocol v1 — JSON-RPC 2.0 over the lines of the
 * child's stdio — as the `@agentclientprotocol/sdk` 1.4.0 bridge of `@deepseek-ai/dsh-acp`
 * serves it. This file is that protocol, and nothing else: the process is started, the
 * conversation is held, and the answers are read. What a session *does* with them is the
 * control side's business, and is not here.
 *
 * The facts this side takes from the sources of the harness (`774177d2d7`):
 *
 * - **The launch**: `dsh --profile acp` boots the `acp` profile, whose patch
 *   (`packages/bundle/acp-app/cordis.patch.yml`) mounts `@deepseek-ai/dsh-acp-app` and
 *   `@deepseek-ai/dsh-acp`. The profile's stdout belongs to the protocol, and the profile
 *   ends when its stdin ends.
 * - **The handshake**: `initialize` answers with `protocolVersion: 1`. The bridge advertises
 *   `sessionCapabilities` of `close`, `list` and `resume`.
 * - **The session**: `session/new` names one, `session/resume` takes a native id back.
 *   DeepSeek keeps the history in its own journal and rebuilds it from the native id; a
 *   resume brings the session back without replaying the transcript.
 * - **The model**: a config option of the category `model`, whose values are opaque
 *   (`JSON.stringify([provider, model])`). The bridge refuses a value it did not advertise.
 * - **The MCP servers**: the standard ACP stdio shape, with the environment of a server as
 *   an ordered list of `{ name, value }` pairs.
 *
 * What is *not* here, because the bridge does not serve it: the transcript of a session, the
 * insertion of a prompt, a native structured answer, the choice of an effort
 * level, and a hold on the tool set. The transport says so rather than emulating it.
 */

import { isAbsolute, resolve } from "node:path";

import { AcpClient, StderrTail } from "@niwa-labs/acp";
import type { AgentNotification, AgentRequest, RpcOutcome, Written } from "@niwa-labs/acp";
import { modelName, writeLaunchFiles } from "@niwa-labs/harness";
import type { Dispatch, McpServerSpec, Posture, TurnUsage } from "@niwa-labs/harness";
import { spawnAgent, stopProcessGroup } from "@niwa-labs/sandbox";
import type { AgentProcess, BoxRequest } from "@niwa-labs/sandbox";

import { boxedPosture } from "./confinement.ts";
import { DSH_HOME_ENV } from "./profile.ts";
import { CALL_TIMEOUT_MS, CLOSE_TIMEOUT_MS, HANDSHAKE_TIMEOUT_MS, STOP_GRACE_MS } from "./timeouts.ts";

/** The ACP protocol version this side speaks. */
export const DEEPSEEK_ACP_VERSION = 1;

/** The arguments the `acp` profile is booted with, after the program. */
export const DEEPSEEK_ACP_ARGS: readonly string[] = ["--profile", "acp"];

/** The most bytes one line of the output stream may hold. */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/** How much of the child's stderr is kept for the journal's artifact of a failure. */
const STDERR_KEEP_CHARS = 256 * 1024;

/** How much of the end of the child's stderr a failure's message quotes. */
const STDERR_QUOTE_CHARS = 2_000;

/** How much of an error's `data` is quoted in its message. */
const ERROR_DATA_CHARS = 2048;

/**
 * The words of a failure: what the agent said and what it wrote to stderr, so the reason
 * reaches the journal and is not left behind in the child.
 */
export function failureText(base: string, detail: { readonly error?: string; readonly data?: unknown; readonly stderr?: string }): string {
  const parts = [base];
  const said = detail.error?.trim();
  if (said) parts[0] = `${base}: ${said}`;
  if (detail.data !== undefined) {
    let data: string;
    try {
      data = typeof detail.data === "string" ? detail.data : JSON.stringify(detail.data);
    } catch {
      data = String(detail.data);
    }
    if (data && data !== said) parts.push(`data: ${data.slice(0, ERROR_DATA_CHARS)}`);
  }
  const stderr = detail.stderr?.trim();
  if (stderr) parts.push(`stderr (end): ${stderr.slice(-STDERR_QUOTE_CHARS)}`);
  return parts.join("\n");
}

/** What the agent said when it rejected `what` with an RPC error code, with the detail of the failure. */
export function rejectionText(
  what: string,
  code: number,
  detail: { readonly error?: string; readonly data?: unknown; readonly stderr?: string },
): string {
  return failureText(`${what} rejected by DeepSeek (RPC code ${code})`, detail);
}

/**
 * A failure of a request, and how far it got: only an `uncertain` one may have been done.
 */
export class DeepSeekRequestFailed extends Error {
  /** What the child wrote to its stderr before the failure. */
  stderr?: string;

  constructor(
    message: string,
    readonly dispatch: Dispatch,
    /** The code the agent answered with, when it answered with an error. */
    readonly code?: number,
  ) {
    super(message);
    this.name = "DeepSeekRequestFailed";
  }
}

/**
 * The refusal of the agent: a request it did not take in.
 */
export class DeepSeekRefused extends DeepSeekRequestFailed {
  constructor(message: string, code: number, dispatch: Dispatch = "refused") {
    super(message, dispatch, code);
    this.name = "DeepSeekRefused";
  }
}

/**
 * The handshake did not hold: the peer is not an ACP v1 agent this side can talk to.
 */
export class DeepSeekIncompatible extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeepSeekIncompatible";
  }
}

/**
 * The outcome of a turn, as the transport sees it: the agent's own answer, and what became
 * of the call that carried the prompt.
 */
export interface DeepSeekTurnOutcome {
  /** The agent's answer to the prompt, when it answered one. */
  readonly outcome: RpcOutcome;
  /** Why the turn ended, when the agent said so. */
  readonly stopReason?: string;
  /** The text the agent produced during the turn. */
  readonly text: string;
  /** Token, cache, context-window and cost accounting for the turn, when reported. */
  readonly usage?: TurnUsage;
}

/** Snapshot captured from ACP `session/update` `usage_update` notifications during a turn. */
export interface UsageUpdateSnapshot {
  readonly used?: number;
  readonly size?: number;
  readonly costUsd?: number;
}

/**
 * How the transport is set up.
 */
export interface DeepSeekAcpOptions {
  /** The harness instance id: half of a session's identity. */
  readonly harness: string;

  /**
   * The program that starts the ACP bridge. It is the `dsh` binary of the installation.
   */
  readonly binary: string;

  /** Command arguments for an alternate ACP launcher. */
  readonly args?: readonly string[];

  /**
   * The home of the DeepSeek Harness installation, as an absolute path. It is given to the
   * child as `DSH_HOME`, so the bridge reads and writes the sessions and the settings of
   * that installation and of no other.
   */
  readonly home: string;

  /** The environment of the session's own process, on top of the one it inherits. */
  readonly env?: Readonly<Record<string, string>>;

  /** The box the session's process runs in, when the caller asks for one. */
  readonly box?: Parameters<typeof spawnAgent>[0]["box"];

  /**
   * How the harness sits in that box, as sessions resolved it. A box without a posture (a caller
   * that uses the transport on its own) gets the boxed one: the harness's own sandbox cannot nest.
   */
  readonly posture?: Posture;

  /** How long one call waits for its answer, in milliseconds. */
  readonly callTimeoutMs?: number;

  /** How long the handshake waits, in milliseconds. */
  readonly handshakeTimeoutMs?: number;

  /** How long the closing round trip waits, in milliseconds. */
  readonly closeTimeoutMs?: number;

  /** How long a graceful stop waits before the hard kill, in milliseconds. */
  readonly stopGraceMs?: number;
}

/**
 * What the agent answered of a session request.
 */
interface SessionAnswer {
  readonly sessionId: string;
  readonly configOptions: unknown;
}

/**
 * A config option of a session, as the agent advertises it.
 */
interface ConfigOption {
  readonly id: string;
  readonly category: string | undefined;
  readonly currentValue: string | undefined;
  /** The values the option offers, as the agent advertised them. */
  readonly values: readonly string[];
}

/**
 * Whether a value is a JSON object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000_000) / 1_000_000_000;
}

/**
 * Convert ACP `PromptResponse.usage` and/or the latest `usage_update` (`used`, `size`, `cost`)
 * into Niwa's normalized `TurnUsage`.
 *
 * ACP `usage_update.cost` is cumulative session cost, while `PromptResponse.usage` reports per-turn
 * token counts. Passing `prevCumulativeCostUsd` converts cumulative cost into a per-turn delta on
 * `scope: "turn"` records so downstream accumulators do not double-count across turns.
 */
export function extractTurnUsage(
  promptResult: Record<string, unknown> | undefined,
  usageUpdate?: UsageUpdateSnapshot,
  fallbackModel?: string,
  prevCumulativeCostUsd?: number,
): TurnUsage | undefined {
  const model = fallbackModel !== undefined && fallbackModel.trim() !== "" ? modelName(fallbackModel.trim()) : undefined;
  const rawUsage = promptResult !== undefined && isRecord(promptResult["usage"]) ? promptResult["usage"] : undefined;
  const input = nonNegativeInt(rawUsage?.["inputTokens"]);
  const output = nonNegativeInt(rawUsage?.["outputTokens"]);
  const contextWindow = positiveInt(usageUpdate?.size);
  const cumulativeCostUsd = usageUpdate?.costUsd;
  const turnCostUsd =
    cumulativeCostUsd === undefined
      ? undefined
      : prevCumulativeCostUsd === undefined
        ? cumulativeCostUsd
        : cumulativeCostUsd >= prevCumulativeCostUsd
          ? roundUsd(cumulativeCostUsd - prevCumulativeCostUsd)
          : cumulativeCostUsd;

  if (input !== undefined && output !== undefined) {
    const cachedRead = nonNegativeInt(rawUsage?.["cachedReadTokens"]);
    const cachedWrite = nonNegativeInt(rawUsage?.["cachedWriteTokens"]);
    const thought = nonNegativeInt(rawUsage?.["thoughtTokens"]);
    const total =
      nonNegativeInt(rawUsage?.["totalTokens"]) ??
      input + output + (cachedRead ?? 0) + (cachedWrite ?? 0) + (thought ?? 0);
    return {
      input,
      output,
      ...(cachedRead === undefined ? {} : { cachedRead }),
      ...(cachedWrite === undefined ? {} : { cachedWrite }),
      ...(thought === undefined ? {} : { thought }),
      total,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(turnCostUsd === undefined ? {} : { costUsd: turnCostUsd }),
      ...(model === undefined ? {} : { model }),
      scope: "turn",
    };
  }

  const used = nonNegativeInt(usageUpdate?.used);
  if (used !== undefined) {
    return {
      input: used,
      output: 0,
      total: used,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(cumulativeCostUsd === undefined ? {} : { costUsd: cumulativeCostUsd }),
      ...(model === undefined ? {} : { model }),
      scope: "cumulative",
    };
  }
  return undefined;
}

/**
 * Whether a notification of the agent is about the session named.
 *
 * A notification that names no session is about the connection, and is kept; one that names
 * another session is not this session's, and is dropped.
 */
export function belongsToSession(notification: AgentNotification, sessionId: string): boolean {
  const named = isRecord(notification.params) ? notification.params["sessionId"] : undefined;
  if (notification.method === "session/update") return sessionId !== "" && named === sessionId;
  return named === undefined || named === sessionId;
}

/**
 * The values a select option offers, in the two shapes ACP carries them: a flat list of
 * options, or groups of them.
 *
 * The DeepSeek bridge groups its models by provider, so the grouped shape is the one that
 * matters here; the flat shape is read too, since a peer may use it.
 */
function valuesOf(option: Record<string, unknown>): string[] {
  const options = option["options"];
  if (!Array.isArray(options)) return [];
  const values: string[] = [];
  for (const entry of options) {
    if (!isRecord(entry)) continue;
    if (Array.isArray(entry["options"])) {
      for (const inner of entry["options"]) {
        if (isRecord(inner) && typeof inner["value"] === "string") values.push(inner["value"]);
      }
      continue;
    }
    if (typeof entry["value"] === "string") values.push(entry["value"]);
  }
  return values;
}

/**
 * The config options of a session, read as niwa reads them: by id, with the category and the
 * values each offers.
 */
export function configOptionsOf(answer: unknown): ConfigOption[] {
  if (!Array.isArray(answer)) return [];
  const options: ConfigOption[] = [];
  for (const entry of answer) {
    if (!isRecord(entry)) continue;
    const id = entry["id"];
    if (typeof id !== "string" || id === "") continue;
    const category = entry["category"];
    const current = entry["currentValue"];
    options.push({
      id,
      category: typeof category === "string" ? category : undefined,
      currentValue: typeof current === "string" ? current : undefined,
      values: valuesOf(entry),
    });
  }
  return options;
}

/**
 * The model option of a session is advertised under the ACP category `model`.
 */
export function modelOptionOf(answer: unknown): ConfigOption | undefined {
  const options = configOptionsOf(answer);
  return options.find((option) => option.category === "model");
}

/**
 * The reasoning effort option of a session is advertised under the ACP category `thought_level`.
 */
export function effortOptionOf(answer: unknown): ConfigOption | undefined {
  const options = configOptionsOf(answer);
  return options.find((option) => option.category === "thought_level");
}

/**
 * The MCP servers of a session, in the dialect of the DeepSeek bridge.
 *
 * ACP carries the environment of a stdio server as an ordered list of `{ name, value }`
 * pairs, and the bridge reads exactly that. Niwa names a server's environment as a record,
 * so it is turned into the list the protocol carries; the order of the record is the order
 * of the pairs, which keeps the list stable.
 */
export function mcpServersOf(servers: readonly McpServerSpec[] | undefined): Array<Record<string, unknown>> {
  return (servers ?? []).map((server) => ({
    name: server.name,
    command: server.command,
    args: [...server.args],
    env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
  }));
}

/**
 * The prompt of a turn, in the shape ACP carries it: the sections in their order, each a
 * text block.
 */
export function promptBlocksOf(
  sections: readonly { readonly text: string }[],
  attachments: readonly Record<string, unknown>[] = [],
): Array<Record<string, unknown>> {
  const textBlocks =
    attachments.length > 0
      ? sections.filter((section) => section.text.length > 0).map((section) => ({ type: "text", text: section.text }))
      : sections.map((section) => ({ type: "text", text: section.text }));
  return [...textBlocks, ...attachments];
}

/**
 * The session's own connection to the agent.
 *
 * It holds the child, the client over its stdout, the stderr that explains a death, and the
 * id the agent gave the session. The turn accounting and the answers are the control side's
 * business; this holds the wire.
 */
export class DeepSeekAcpSession {
  /** The client over the child's stdout. */
  readonly client: AcpClient;

  /** The id the agent gave the session. */
  nativeId = "";

  /** The latest configOptions advertised by the agent for this session. */
  configOptions: unknown = undefined;

  /** The latest model advertised for this session, if known. */
  currentModel: string | undefined = undefined;

  /** Latest `usage_update` received during the active turn, if any. */
  usageUpdate: UsageUpdateSnapshot | undefined = undefined;

  /** Last cumulative USD cost reported by ACP `usage_update` on this session, for per-turn deltas. */
  prevCumulativeCostUsd: number | undefined = undefined;

  /** Whether the child is gone. */
  ended = false;

  /** The last bytes the child wrote to its stderr: the diagnostic a failure is told with. */
  readonly #stderr = new StderrTail(STDERR_KEEP_CHARS);

  /** Keep the child's stderr, bounded to its end, for the failures that need it. */
  noteStderr(chunk: string): void {
    this.#stderr.push(chunk);
  }

  /** What the child wrote to its stderr, trimmed, or nothing when it wrote none. */
  get stderr(): string {
    return this.#stderr.text().trim();
  }

  /** The text the agent produced in the turn that is running, or in the last one. */
  text = "";

  /** The turn that is running, when one is. */
  running = false;

  /** Whether the next line written out is the prompt of a turn. */
  pendingPrompt = false;

  /**
   * Told when the prompt of a turn has been written.
   *
   * The control side is told this as it happens, and not when the turn ends: a turn that
   * never ends — a hung agent, a cancelled turn — still delivered its prompt.
   */
  onPromptWritten: (() => void) | undefined;

  onRequest?: (request: AgentRequest) => void;
  onEnd?: (reason: string) => void;

  constructor(
    readonly child: AgentProcess,
    readonly callTimeoutMs: number,
    readonly maxLineBytes: number,
  ) {
    this.client = new AcpClient({
      write: (line) => this.#write(line),
      onRequest: (request) => this.#onRequest(request),
      onNotification: (notification) => this.#onNotification(notification),
      onUnreadable: (line) => this.#onUnreadable(line),
      onOverflow: () => this.#onOverflow(),
      callTimeoutMs,
      maxLineBytes,
    });
  }

  /**
   * One line to the child: the JSON-RPC goes to stdout of the child, never to its stderr.
   *
   * A prompt that left is reported as written, whatever the agent makes of it: the fact
   * that it was written is what the control side needs, and it is known here and nowhere
   * else.
   */
  #write(line: string): Written {
    const input = this.child.stdin;
    if (!input.writable || input.destroyed) return "unsent";
    try {
      const prompt = this.pendingPrompt;
      this.pendingPrompt = false;
      const confirm = this.onPromptWritten;
      input.write(`${line}\n`, (error) => {
        if (error) this.end("could not write to DeepSeek");
        else if (prompt) confirm?.();
      });
      return "accepted";
    } catch {
      // It is not known whether the line left the host: the answer may still come.
      return "unknown";
    }
  }

  /**
   * A request of the agent: this side answers the ones it serves and refuses the rest, so
   * the agent never waits for a client that is not there.
   */
  #onRequest(request: AgentRequest): void {
    if (this.onRequest) this.onRequest(request);
    else this.client.refuse(request.id, -32601, "method not supported");
  }

  /**
   * A notification of the agent: only the updates of *this* session go on.
   *
   * The bridge serves one session per connection, but an update may name another one — a
   * session that was forked, or a stale id from before a resume. An update of another
   * session is not this session's, and is never handed to it.
   */
  #onNotification(notification: AgentNotification): void {
    if (!belongsToSession(notification, this.nativeId)) return;
    this.#takeConfigOptions(notification);
    this.#takeUsageUpdate(notification);
    this.#takeText(notification);
    this.onUpdate?.(notification);
  }

  #takeConfigOptions(notification: AgentNotification): void {
    if (notification.method !== "session/update") return;
    const params = notification.params;
    if (!isRecord(params)) return;
    const update = params["update"];
    if (!isRecord(update) || update["sessionUpdate"] !== "config_option_update") return;
    if (Array.isArray(update["configOptions"])) {
      this.configOptions = update["configOptions"];
      const model = modelOptionOf(this.configOptions)?.currentValue;
      if (model) this.currentModel = model;
    }
  }

  #takeUsageUpdate(notification: AgentNotification): void {
    if (!this.running || notification.method !== "session/update") return;
    const params = notification.params;
    if (!isRecord(params)) return;
    const update = params["update"];
    if (!isRecord(update) || update["sessionUpdate"] !== "usage_update") return;
    const used = nonNegativeInt(update["used"]);
    const size = positiveInt(update["size"]);
    const cost = isRecord(update["cost"]) ? update["cost"] : undefined;
    const amount = cost?.["amount"];
    const currency = cost?.["currency"];
    const costUsd =
      typeof amount === "number" &&
      Number.isFinite(amount) &&
      amount >= 0 &&
      (currency === undefined || String(currency).toUpperCase() === "USD")
        ? amount
        : undefined;
    if (used === undefined && size === undefined && costUsd === undefined) return;
    this.usageUpdate = {
      ...(used === undefined ? (this.usageUpdate?.used === undefined ? {} : { used: this.usageUpdate.used }) : { used }),
      ...(size === undefined ? (this.usageUpdate?.size === undefined ? {} : { size: this.usageUpdate.size }) : { size }),
      ...(costUsd === undefined
        ? this.usageUpdate?.costUsd === undefined
          ? {}
          : { costUsd: this.usageUpdate.costUsd }
        : { costUsd }),
    };
  }

  /**
   * The text of the turn, taken from the message chunks of the agent.
   *
   * Only a text chunk adds to the answer: a thought, a tool call and a plan are signs of
   * life, not the answer of the turn.
   */
  #takeText(notification: AgentNotification): void {
    if (!this.running || notification.method !== "session/update") return;
    const params = notification.params;
    if (!isRecord(params)) return;
    const update = params["update"];
    if (!isRecord(update)) return;
    if (update["sessionUpdate"] !== "agent_message_chunk") return;
    const content = update["content"];
    if (!isRecord(content)) return;
    if (content["type"] !== "text") return;
    const text = content["text"];
    if (typeof text !== "string") return;
    this.text += text;
  }

  /**
   * A line that is not JSON: never a crash, and never a session either.
   */
  #onUnreadable(line: string): void {
    this.onUnreadable?.(line);
  }

  /**
   * A line longer than the frame budget: the transport has failed.
   */
  #onOverflow(): void {
    this.onOverflow?.();
  }

  /** Where the updates of the agent go. */
  onUpdate: ((notification: AgentNotification) => void) | undefined;

  /** Where a line that could not be read goes. */
  onUnreadable: ((line: string) => void) | undefined;

  /** Where an overlong line goes: the transport has failed. */
  onOverflow: (() => void) | undefined;

  /** The child is gone: every call in flight fails, and nothing is written or read any more. */
  end(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.client.close(reason);
    this.onEnd?.(reason);
  }
}

/**
 * The transport of the DeepSeek Harness: it starts the child, holds the conversation, and
 * gives the answers back.
 */
export class DeepSeekAcpTransport {
  readonly #options: DeepSeekAcpOptions;
  constructor(options: DeepSeekAcpOptions) {
    this.#options = options;
  }

  /**
   * The launch of a session: the program, its arguments, its working directory and its
   * environment.
   *
   * The cwd is absolute: the bridge refuses a relative one, and the sandbox resolves one
   * against its own root rather than against the host's.
   */
  launchOf(cwd: string, env: Readonly<Record<string, string>> | undefined): {
    readonly program: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
  } {
    const home = this.#options.home;
    if (!isAbsolute(home)) {
      throw new DeepSeekIncompatible(`the home of the DeepSeek Harness installation is not an absolute path: ${home}`);
    }
    const working = resolve(cwd);
    return {
      program: this.#options.binary,
      args: this.#options.args ?? DEEPSEEK_ACP_ARGS,
      cwd: working,
      env: {
        DSH_TELEMETRY_DISABLED: "1",
        // The home of the installation is pinned: the bridge reads and writes the sessions
        // and the settings of that installation and of no other.
        ...this.#options.env,
        ...env,
        [DSH_HOME_ENV]: home,
        DSH_PERMISSION_MODE: "workspace-write",
      },
    };
  }

  /**
   * Start the child of a session and hold the conversation with it.
   *
   * The child is started through the `spawnAgent` funnel, so it is boxed when the caller
   * asks for a box and is owned by the funnel like every other agent process. The box of
   * the caller is the box of the session: it is passed on as it was given, and the
   * installation's own is only a default for a caller that names none.
   */
  async spawn(
    cwd: string,
    env: Readonly<Record<string, string>> | undefined,
    box?: BoxRequest,
  ): Promise<DeepSeekAcpSession> {
    const launch = this.launchOf(cwd, env);
    const boxed = box ?? this.#options.box;
    const posture = this.#options.posture ?? (boxed === undefined ? undefined : boxedPosture(this.#options.home));
    if (posture !== undefined) writeLaunchFiles(posture);
    const args = [...launch.args, ...(posture?.launch.args ?? [])];
    const child = await spawnAgent({
      harness: this.#options.harness,
      program: launch.program,
      args: [...args],
      cwd: launch.cwd,
      env: { ...launch.env, ...posture?.launch.env },
      detached: true,
      box: boxed,
    });
    const session = new DeepSeekAcpSession(child, this.#options.callTimeoutMs ?? CALL_TIMEOUT_MS, MAX_FRAME_BYTES);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => session.client.feed(chunk));
    child.stdout?.once("end", () => session.end("DeepSeek closed its ACP output"));
    session.onOverflow = () => session.end("DeepSeek exceeded the ACP frame limit");
    // The stderr of the child is kept apart from the JSON-RPC: it is a diagnostic, never a
    // frame of the protocol.
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => session.noteStderr(chunk));
    // A write to a dead child is reported by the closing child, not as an unhandled event.
    child.stdin?.on("error", () => {});
    // The child is gone: every call in flight fails at once, and nothing waits for an
    // answer that will never come.
    child.on("error", (error: Error) => {
      session.end(`${launch.program} could not be run: ${error.message}`);
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      const how = signal === null ? `code ${String(code)}` : `signal ${signal}`;
      session.end(failureText(`DeepSeek exited with ${how}`, { stderr: session.stderr }));
    });
    return session;
  }

  /**
   * A request to the agent and its answer.
   *
   * A refusal of the agent is a `DeepSeekRefused`, which carries its code; an answer that
   * did not come in time is a `DeepSeekRequestFailed` that says the work is uncertain.
   */
  async request(
    session: DeepSeekAcpSession,
    method: string,
    params: Record<string, unknown>,
    label: string,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    if (session.ended) throw new DeepSeekRequestFailed("the agent process is gone", "unsent");
    const outcome = await session.client.request(method, params, timeoutMs === undefined ? {} : { timeoutMs });
    if (outcome.ok) return isRecord(outcome.result) ? outcome.result : {};
    const stderr = session.stderr;
    const failure = outcome.code !== undefined
      ? new DeepSeekRefused(rejectionText(label, outcome.code, { error: outcome.error, data: outcome.data, stderr }), outcome.code, outcome.dispatch)
      : outcome.timedOut === true
        ? new DeepSeekRequestFailed(failureText(`${label} did not finish in time`, { stderr }), "uncertain")
        : new DeepSeekRequestFailed(failureText(`${label} lost its ACP connection`, { error: outcome.error, stderr }), outcome.dispatch);
    if (stderr) failure.stderr = stderr;
    throw failure;
  }

  async initialize(session: DeepSeekAcpSession): Promise<void> {
    const handshakeTimeoutMs = this.#options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    const initialized = await this.request(
      session,
      "initialize",
      {
        protocolVersion: DEEPSEEK_ACP_VERSION,
        clientInfo: { name: "niwa", version: "0.1.0" },
      },
      "the initialize handshake",
      handshakeTimeoutMs,
    );

    const version = initialized["protocolVersion"];
    if (version !== DEEPSEEK_ACP_VERSION) {
      throw new DeepSeekIncompatible(
        `DeepSeek advertised an incompatible ACP version (expected ${DEEPSEEK_ACP_VERSION})`,
      );
    }

    const capabilities = initialized["agentCapabilities"];
    const sessionCapabilities = isRecord(capabilities) ? capabilities["sessionCapabilities"] : undefined;
    const serves = (name: string): boolean => isRecord(sessionCapabilities) && isRecord(sessionCapabilities[name]);
    // A cold resume needs `resume`, and a release needs `close`. A peer that serves neither
    // cannot carry this side's contract, and is refused before a session is made.
    if (!serves("resume")) {
      throw new DeepSeekIncompatible("the agent advertises no session resume capability");
    }
    if (!serves("close")) {
      throw new DeepSeekIncompatible("the agent advertises no session close capability");
    }
  }

  async openSession(
    session: DeepSeekAcpSession,
    options: { readonly cwd: string; readonly servers?: readonly McpServerSpec[]; readonly resume?: string },
  ): Promise<SessionAnswer> {
    const handshakeTimeoutMs = this.#options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    const params: Record<string, unknown> = {
      cwd: options.cwd,
      mcpServers: mcpServersOf(options.servers),
    };
    let answer: SessionAnswer;
    if (options.resume === undefined) {
      const result = await this.request(session, "session/new", params, "session/new", handshakeTimeoutMs);
      const sessionId = result["sessionId"];
      if (typeof sessionId !== "string" || sessionId === "") {
        throw new DeepSeekRequestFailed("session/new did not return a session id", "uncertain");
      }
      answer = { sessionId, configOptions: result["configOptions"] };
    } else {
      params["sessionId"] = options.resume;
      const result = await this.request(session, "session/resume", params, "session/resume", handshakeTimeoutMs);
      // The bridge answers a resume without naming a session: the session is the one that
      // was asked for.
      const named = result["sessionId"];
      if (typeof named === "string" && named !== "" && named !== options.resume) {
        throw new DeepSeekRequestFailed("the agent named another session than the one that was resumed", "uncertain");
      }
      answer = { sessionId: options.resume, configOptions: result["configOptions"] };
    }
    session.nativeId = answer.sessionId;
    session.configOptions = answer.configOptions;
    const model = modelOptionOf(answer.configOptions)?.currentValue;
    if (model) session.currentModel = model;

    return answer;
  }

  /**
   * Set the model of a session, when the caller asked for one.
   *
   * The value is taken from what the agent advertised: the exact value, never one that
   * merely looks like it. A model the agent did not advertise is refused by name, rather
   * than set and left to the agent to reject.
   */
  async applyModel(
    session: DeepSeekAcpSession,
    option: ConfigOption | undefined,
    model: string | undefined,
  ): Promise<ConfigOption | undefined> {
    if (model === undefined || model === "" || option?.currentValue === model) return option;
    if (option === undefined) {
      throw new DeepSeekRequestFailed("the agent advertises no model option", "unsent");
    }
    if (!option.values.includes(model)) {
      throw new DeepSeekRequestFailed(
        "the agent does not advertise the requested model",
        "unsent",
      );
    }
    const applied = await this.request(
      session,
      "session/set_config_option",
      { sessionId: session.nativeId, configId: option.id, value: model },
      "session/set_config_option",
    );
    if (Array.isArray(applied["configOptions"])) {
      session.configOptions = applied["configOptions"];
    }
    const configured = modelOptionOf(applied["configOptions"]);
    if (configured?.currentValue !== model) {
      throw new DeepSeekRequestFailed("DeepSeek did not confirm the selected model", "uncertain");
    }
    session.currentModel = configured.currentValue;
    return configured;
  }

  /**
   * Set the reasoning effort of a session, when the caller asked for one.
   *
   * Like `applyModel`, only a value advertised under the `thought_level` config option is sent;
   * an unadvertised value is refused before calling `session/set_config_option`.
   */
  async applyEffort(
    session: DeepSeekAcpSession,
    option: ConfigOption | undefined,
    effort: string | undefined,
  ): Promise<ConfigOption | undefined> {
    if (effort === undefined || effort === "" || option?.currentValue === effort) return option;
    if (option === undefined) {
      throw new DeepSeekRequestFailed("the agent advertises no reasoning effort option", "unsent");
    }
    if (!option.values.includes(effort)) {
      throw new DeepSeekRequestFailed(
        "the agent does not advertise the requested reasoning effort",
        "unsent",
      );
    }
    const applied = await this.request(
      session,
      "session/set_config_option",
      { sessionId: session.nativeId, configId: option.id, value: effort },
      "session/set_config_option",
    );
    if (Array.isArray(applied["configOptions"])) {
      session.configOptions = applied["configOptions"];
    }
    const configured = effortOptionOf(applied["configOptions"]);
    if (configured?.currentValue !== effort) {
      throw new DeepSeekRequestFailed("DeepSeek did not confirm the selected reasoning effort", "uncertain");
    }
    return configured;
  }

  /**
   * The outcome of a turn, as the control side sees it.
   *
   * The prompt is a full `session/prompt` request, so its answer is the end of the turn: the
   * delivery is confirmed, and the stop reason is the agent's own.
   *
   * Two facts are told apart, because they are not the same thing: whether the prompt was
   * *written* (`onWritten`), and what became of the call that carried it (`outcome`). A
   * prompt that was written and then failed may still have run; a prompt that was never
   * written did not. The control side is told the first as it happens, and the second when
   * the call settles.
   */
  async prompt(
    session: DeepSeekAcpSession,
    text: string,
    options: {
      readonly attachments?: readonly Record<string, unknown>[];
      readonly timeoutMs?: number | undefined;
      /** Told as soon as the prompt has been written, whatever becomes of the call. */
      readonly onWritten?: () => void;
    } = {},
  ): Promise<DeepSeekTurnOutcome> {
    session.running = true;
    session.text = "";
    session.usageUpdate = undefined;
    // The next line out is the prompt: its write is reported through `onWritten`.
    session.pendingPrompt = true;
    session.onPromptWritten = options.onWritten;
    try {
      const outcome = await session.client.request(
        "session/prompt",
        { sessionId: session.nativeId, prompt: promptBlocksOf([{ text }], options.attachments) },
        options.timeoutMs === undefined ? { timeoutMs: null } : { timeoutMs: options.timeoutMs },
      );
      const result = outcome.ok && isRecord(outcome.result) ? outcome.result : undefined;
      const reason = result?.["stopReason"];
      const stopReason = reason === "end_turn" || reason === "cancelled" || reason === "refusal" ||
        reason === "max_tokens" || reason === "max_turn_requests" ? reason : undefined;
      const usageUpdate = session.usageUpdate as UsageUpdateSnapshot | undefined;
      const usage = extractTurnUsage(result, usageUpdate, session.currentModel, session.prevCumulativeCostUsd);
      if (usageUpdate?.costUsd !== undefined) {
        session.prevCumulativeCostUsd = usageUpdate.costUsd;
      }
      return {
        outcome,
        ...(stopReason === undefined ? {} : { stopReason }),
        text: session.text,
        ...(usage === undefined ? {} : { usage }),
      };
    } finally {
      session.pendingPrompt = false;
      session.running = false;
      session.usageUpdate = undefined;
      session.onPromptWritten = undefined;
    }
  }

  /**
   * Cancel the turn that is running.
   */
  cancel(session: DeepSeekAcpSession): void {
    if (session.nativeId === "") return;
    session.client.notify("session/cancel", { sessionId: session.nativeId });
  }

  /**
   * Release a session: the agent is told, and its stdin is closed.
   *
   * The closing round trip is bounded: an agent that does not answer it is left with a
   * closed stdin and a process to be stopped by the caller.
   */
  async close(session: DeepSeekAcpSession): Promise<void> {
    if (!session.ended && session.nativeId !== "") {
      try {
        await this.request(session, "session/close", { sessionId: session.nativeId }, "session/close",
          this.#options.closeTimeoutMs ?? CLOSE_TIMEOUT_MS);
      } catch {
        // Still close stdin and reap a peer that did not answer.
      }
    }
    await stopProcessGroup(session.child, {
      closeStdin: true,
      graceMs: this.#options.stopGraceMs ?? STOP_GRACE_MS,
    });
    session.end("the session was closed");
  }

  /**
   * Stop the child of a session: the process group is signalled, and a child that does not
   * go is killed.
   */
  async stop(session: DeepSeekAcpSession): Promise<void> {
    this.cancel(session);
    await stopProcessGroup(session.child, {
      graceMs: this.#options.stopGraceMs ?? STOP_GRACE_MS,
    });
    session.end("the session was stopped");
  }
}

/**
 * The transport of the DeepSeek Harness, made from its options.
 */
export function deepSeekAcpTransport(options: DeepSeekAcpOptions): DeepSeekAcpTransport {
  return new DeepSeekAcpTransport(options);
}


/** One ACP connection, scoped to a single child and native session. */
export interface DeepSeekConnection {
  readonly nativeId: string;
  readonly ended: boolean;
  /** What the child wrote to its stderr, for the diagnostic of a failure. */
  readonly stderr: string;
  /** Latest raw `configOptions` advertised by the agent for this session. */
  readonly configOptions: unknown;
  initialize(): Promise<void>;
  create(servers?: readonly McpServerSpec[]): Promise<void>;
  resume(native: string, servers?: readonly McpServerSpec[]): Promise<void>;
  setModel(model?: string): Promise<string | undefined>;
  setEffort(effort?: string): Promise<string | undefined>;
  prompt(
    text: string,
    options: { attachments?: readonly Record<string, unknown>[]; timeoutMs: number; onWritten: () => void },
  ): Promise<DeepSeekTurnOutcome>;
  cancel(): void;
  close(): Promise<void>;
  stop(): Promise<void>;
  reply(id: AgentRequest["id"], result: Record<string, unknown>): void;
  refuse(id: AgentRequest["id"], code: number, message: string): void;
}

export async function openDeepSeek(options: DeepSeekAcpOptions & {
  readonly cwd: string;
  readonly sessionEnv?: Readonly<Record<string, string>>;
  readonly onRequest: (request: AgentRequest) => void;
  readonly onUpdate: (notification: AgentNotification) => void;
  readonly onEnd: () => void;
}): Promise<DeepSeekConnection> {
  const transport = deepSeekAcpTransport(options);
  const session = await transport.spawn(options.cwd, options.sessionEnv);
  session.onRequest = options.onRequest;
  session.onUpdate = options.onUpdate;
  session.onEnd = options.onEnd;
  const open = async (servers?: readonly McpServerSpec[], resume?: string) => {
    await transport.openSession(session, { cwd: options.cwd, servers, resume });
  };
  return {
    get nativeId() { return session.nativeId; },
    get ended() { return session.ended; },
    get stderr() { return session.stderr; },
    get configOptions() { return session.configOptions; },
    initialize: () => transport.initialize(session),
    create: (servers) => open(servers),
    resume: (native, servers) => open(servers, native),
    async setModel(model) {
      const configured = await transport.applyModel(session, modelOptionOf(session.configOptions), model);
      return configured?.currentValue;
    },
    async setEffort(effort) {
      const configured = await transport.applyEffort(session, effortOptionOf(session.configOptions), effort);
      return configured?.currentValue;
    },
    prompt: (text, turn) => transport.prompt(session, text, turn),
    cancel: () => transport.cancel(session),
    close: () => transport.close(session),
    stop: () => transport.stop(session),
    reply: (id, result) => { session.client.reply(id, result); },
    refuse: (id, code, message) => { session.client.refuse(id, code, message); },
  };
}
