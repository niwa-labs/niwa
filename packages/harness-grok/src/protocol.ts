/**
 * The native ACP transport of Grok Build (`grok agent --no-leader stdio`).
 *
 * Grok Build speaks Agent Client Protocol v1 over JSON-RPC 2.0 lines on stdio:
 *
 * - **Launch**: `grok agent --no-leader stdio` starts an isolated in-process `MvpAgent` without
 *   attaching to or mutating `~/.grok/leader.sock`.
 * - **Handshake**: `initialize` returns `protocolVersion: 1`, `agentCapabilities.loadSession: true`,
 *   `agentCapabilities.sessionCapabilities.{close, list, resume}`, and `_meta.modelState` with
 *   per-model `totalContextTokens` and supported `reasoningEfforts`.
 * - **Session**: `session/new` accepts `cwd`, `mcpServers`, and `_meta` (`yoloMode`, `autoMode`,
 *   `modelId`, `reasoningEffort`, `rules`); `session/resume` restores a persisted session cleanly
 *   without transcript replay and accepts updated `mcpServers`, `yoloMode`, `autoMode`, and
 *   `reasoningEffort`.
 * - **Configuration**: `session/set_config_option` updates `model` (category `model`) and
 *   `reasoning_effort` (category `thought_level`) against the values advertised for the session.
 * - **Prompt & Structured Output**: `session/prompt` accepts optional `_meta.outputSchema` (JSON
 *   Schema object) and returns `stopReason` alongside `_meta` carrying `structuredOutput`,
 *   `structuredOutputError`, `modelId`, and per-turn `usage` (`inputTokens`, `outputTokens`,
 *   `cachedReadTokens`, `cacheCreationTokens`, `reasoningTokens`, `totalTokens`, `costUsdTicks`
 *   in 10^-10 USD).
 * - **Compaction & Extensions**: Grok emits xAI extension notifications on
 *   `_x.ai/session_notification` and `_x.ai/session/update` (including `auto_compact_completed`).
 */

import { isAbsolute, resolve } from "node:path";

import { AcpClient, StderrTail } from "@niwa-labs/acp";
import type { AgentNotification, AgentRequest, RpcOutcome, Written } from "@niwa-labs/acp";
import { modelName, writeLaunchFiles } from "@niwa-labs/harness";
import type { Dispatch, McpServerSpec, Posture, SessionMode, TurnUsage } from "@niwa-labs/harness";
import { spawnAgent, stopProcessGroup } from "@niwa-labs/sandbox";
import type { AgentProcess, BoxRequest } from "@niwa-labs/sandbox";

import { boxedPosture } from "./confinement.ts";
import { GROK_HOME_ENV } from "./profile.ts";
import { CALL_TIMEOUT_MS, CLOSE_TIMEOUT_MS, HANDSHAKE_TIMEOUT_MS, STOP_GRACE_MS } from "./timeouts.ts";

/** The ACP protocol version this side speaks. */
export const GROK_ACP_VERSION = 1;

/** The arguments that boot Grok Build's standalone stdio ACP server. */
export const GROK_ACP_ARGS: readonly string[] = ["agent", "--no-leader", "stdio"];

/** Conversion factor from `costUsdTicks` (10^10 ticks per USD) to USD. */
const TICKS_PER_USD = 1e10;

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const STDERR_KEEP_CHARS = 256 * 1024;
const STDERR_QUOTE_CHARS = 2_000;
const ERROR_DATA_CHARS = 2048;

export function failureText(
  base: string,
  detail: { readonly error?: string; readonly data?: unknown; readonly stderr?: string },
): string {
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

export function rejectionText(
  what: string,
  code: number,
  detail: { readonly error?: string; readonly data?: unknown; readonly stderr?: string },
): string {
  return failureText(`${what} rejected by Grok (RPC code ${code})`, detail);
}

export class GrokRequestFailed extends Error {
  stderr?: string;

  constructor(
    message: string,
    readonly dispatch: Dispatch,
    readonly code?: number,
  ) {
    super(message);
    this.name = "GrokRequestFailed";
  }
}

export class GrokRefused extends GrokRequestFailed {
  constructor(message: string, code: number, dispatch: Dispatch = "refused") {
    super(message, dispatch, code);
    this.name = "GrokRefused";
  }
}

export class GrokIncompatible extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GrokIncompatible";
  }
}

export interface GrokTurnOutcome {
  readonly outcome: RpcOutcome;
  readonly stopReason?: string;
  readonly text: string;
  readonly usage?: TurnUsage;
  readonly model?: string;
  readonly structuredOutput?: unknown;
  readonly structuredOutputError?: string;
}

export interface GrokAcpOptions {
  readonly harness: string;
  readonly binary: string;
  readonly args?: readonly string[];
  readonly home: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly box?: Parameters<typeof spawnAgent>[0]["box"];
  readonly posture?: Posture;
  readonly callTimeoutMs?: number;
  readonly handshakeTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
  readonly stopGraceMs?: number;
}

interface SessionAnswer {
  readonly sessionId: string;
  readonly configOptions: unknown;
  readonly currentModel?: string;
}

export interface ConfigOption {
  readonly id: string;
  readonly category: string | undefined;
  readonly currentValue: string | undefined;
  readonly values: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : undefined;
}

/** Extract inner notification params, unwrapping nested `{ params: { sessionId, update } }` if present. */
export function unwrapNotificationParams(params: unknown): Record<string, unknown> | undefined {
  if (!isRecord(params)) return undefined;
  if (typeof params["sessionId"] === "string" || isRecord(params["update"])) return params;
  const nested = params["params"];
  return isRecord(nested) ? nested : params;
}

/** Whether a notification from Grok belongs to the active session. */
export function belongsToSession(notification: AgentNotification, sessionId: string): boolean {
  const params = unwrapNotificationParams(notification.params);
  const named = params?.["sessionId"];
  if (
    notification.method === "session/update" ||
    notification.method === "_x.ai/session/update" ||
    notification.method === "_x.ai/session_notification"
  ) {
    return sessionId !== "" && named === sessionId;
  }
  return named === undefined || named === sessionId;
}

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

export function modelOptionOf(answer: unknown): ConfigOption | undefined {
  const options = configOptionsOf(answer);
  return options.find((option) => option.category === "model" || option.id === "model");
}

export function effortOptionOf(answer: unknown): ConfigOption | undefined {
  const options = configOptionsOf(answer);
  return options.find((option) => option.category === "thought_level" || option.id === "reasoning_effort");
}

export interface GrokAdvertisedModel {
  readonly id: string;
  readonly name?: string;
  readonly contextWindow?: number;
  readonly reasoning?: boolean;
}

/** Populate `modelId -> totalContextTokens` and optional model catalog from Grok's `modelState` / `models` payload. */
export function recordModelContextWindows(
  modelState: unknown,
  target: Map<string, number>,
  catalog?: Map<string, GrokAdvertisedModel>,
): string | undefined {
  if (!isRecord(modelState)) return undefined;
  const available = modelState["availableModels"];
  if (Array.isArray(available)) {
    for (const entry of available) {
      if (!isRecord(entry)) continue;
      const id = entry["modelId"];
      if (typeof id !== "string" || id === "") continue;
      const meta = entry["_meta"];
      const tokens = isRecord(meta) ? positiveInt(meta["totalContextTokens"]) : undefined;
      if (tokens !== undefined) {
        target.set(id, tokens);
      }
      if (catalog !== undefined) {
        const name = typeof entry["name"] === "string" && entry["name"].trim() !== "" ? entry["name"].trim() : undefined;
        const efforts = isRecord(meta) && Array.isArray(meta["reasoningEfforts"]) ? meta["reasoningEfforts"] : undefined;
        const reasoning = efforts !== undefined ? efforts.length > 0 : undefined;
        const prev = catalog.get(id);
        catalog.set(id, {
          id,
          ...(name !== undefined ? { name } : prev?.name !== undefined ? { name: prev.name } : {}),
          ...(tokens !== undefined
            ? { contextWindow: tokens }
            : prev?.contextWindow !== undefined
              ? { contextWindow: prev.contextWindow }
              : {}),
          ...(reasoning !== undefined
            ? { reasoning }
            : prev?.reasoning !== undefined
              ? { reasoning: prev.reasoning }
              : {}),
        });
      }
    }
  }
  const current = modelState["currentModelId"];
  return typeof current === "string" && current !== "" ? current : undefined;
}

/** Convert Grok `PromptResponse._meta` into Niwa's normalized `TurnUsage`. */
export function extractTurnUsage(
  meta: unknown,
  contextWindows: ReadonlyMap<string, number>,
  fallbackModel?: string,
): TurnUsage | undefined {
  if (!isRecord(meta)) return undefined;

  const modelId =
    (typeof meta["modelId"] === "string" && meta["modelId"].trim() !== ""
      ? meta["modelId"].trim()
      : fallbackModel);

  const promptUsage = isRecord(meta["usage"]) ? meta["usage"] : undefined;
  const input = nonNegativeInt(promptUsage?.["inputTokens"]) ?? nonNegativeInt(meta["inputTokens"]);
  const output = nonNegativeInt(promptUsage?.["outputTokens"]) ?? nonNegativeInt(meta["outputTokens"]);
  if (input === undefined || output === undefined) return undefined;

  const cachedRead =
    nonNegativeInt(promptUsage?.["cachedReadTokens"]) ?? nonNegativeInt(meta["cachedReadTokens"]);
  const cachedWrite = nonNegativeInt(promptUsage?.["cacheCreationTokens"]);
  const thought =
    nonNegativeInt(promptUsage?.["reasoningTokens"]) ?? nonNegativeInt(meta["reasoningTokens"]);
  const total = nonNegativeInt(promptUsage?.["totalTokens"]) ?? input + output;
  const ticks = promptUsage?.["costUsdTicks"];
  const costUsd =
    typeof ticks === "number" && Number.isFinite(ticks) && ticks >= 0
      ? ticks / TICKS_PER_USD
      : undefined;
  const contextWindow = modelId !== undefined ? contextWindows.get(modelId) : undefined;

  return {
    input,
    output,
    ...(cachedRead === undefined ? {} : { cachedRead }),
    ...(cachedWrite === undefined ? {} : { cachedWrite }),
    ...(thought === undefined ? {} : { thought }),
    total,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(costUsd === undefined ? {} : { costUsd }),
    ...(modelId === undefined ? {} : { model: modelName(modelId) }),
    scope: "turn",
  };
}

/** Format Niwa `McpServerSpec[]` into ACP `mcpServers` stdio entries. */
export function mcpServersOf(
  servers: readonly McpServerSpec[] | undefined,
): Array<Record<string, unknown>> {
  return (servers ?? []).map((server) => ({
    name: server.name,
    command: server.command,
    args: [...server.args],
    env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
  }));
}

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

export class GrokAcpSession {
  readonly client: AcpClient;
  readonly modelContextWindows = new Map<string, number>();
  readonly availableModels = new Map<string, GrokAdvertisedModel>();

  nativeId = "";
  configOptions: unknown = undefined;
  currentModel: string | undefined = undefined;
  ended = false;
  readonly #stderr = new StderrTail(STDERR_KEEP_CHARS);

  noteStderr(chunk: string): void {
    this.#stderr.push(chunk);
  }

  get stderr(): string {
    return this.#stderr.text().trim();
  }

  text = "";
  running = false;
  pendingPrompt = false;
  onPromptWritten: (() => void) | undefined;
  onRequest?: (request: AgentRequest) => void;
  onEnd?: (reason: string) => void;
  onUpdate: ((notification: AgentNotification) => void) | undefined;
  onUnreadable: ((line: string) => void) | undefined;
  onOverflow: (() => void) | undefined;

  constructor(
    readonly child: AgentProcess,
    readonly callTimeoutMs: number,
    readonly maxLineBytes: number,
  ) {
    this.client = new AcpClient({
      write: (line) => this.#write(line),
      onRequest: (request) => this.#onRequest(request),
      onNotification: (notification) => this.#onNotification(notification),
      onUnreadable: (line) => this.onUnreadable?.(line),
      onOverflow: () => this.onOverflow?.(),
      callTimeoutMs,
      maxLineBytes,
    });
  }

  #write(line: string): Written {
    const input = this.child.stdin;
    if (!input.writable || input.destroyed) return "unsent";
    try {
      const prompt = this.pendingPrompt;
      this.pendingPrompt = false;
      const confirm = this.onPromptWritten;
      input.write(`${line}\n`, (error) => {
        if (error) this.end("could not write to Grok");
        else if (prompt) confirm?.();
      });
      return "accepted";
    } catch {
      return "unknown";
    }
  }

  #onRequest(request: AgentRequest): void {
    if (this.onRequest) this.onRequest(request);
    else this.client.refuse(request.id, -32601, "method not supported");
  }

  #onNotification(notification: AgentNotification): void {
    if (!belongsToSession(notification, this.nativeId)) return;
    this.#takeConfigOptions(notification);
    this.#takeText(notification);
    this.onUpdate?.(notification);
  }

  #takeConfigOptions(notification: AgentNotification): void {
    if (notification.method !== "session/update") return;
    const params = unwrapNotificationParams(notification.params);
    if (!params) return;
    const update = params["update"];
    if (!isRecord(update) || update["sessionUpdate"] !== "config_option_update") return;
    if (Array.isArray(update["configOptions"])) {
      this.configOptions = update["configOptions"];
      const model = modelOptionOf(this.configOptions)?.currentValue;
      if (model) this.currentModel = model;
    }
  }

  #takeText(notification: AgentNotification): void {
    if (!this.running || notification.method !== "session/update") return;
    const params = unwrapNotificationParams(notification.params);
    if (!params) return;
    const update = params["update"];
    if (!isRecord(update) || update["sessionUpdate"] !== "agent_message_chunk") return;
    const content = update["content"];
    if (!isRecord(content) || content["type"] !== "text") return;
    const text = content["text"];
    if (typeof text !== "string") return;
    this.text += text;
  }

  end(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.client.close(reason);
    this.onEnd?.(reason);
  }
}

export class GrokAcpTransport {
  readonly #options: GrokAcpOptions;

  constructor(options: GrokAcpOptions) {
    this.#options = options;
  }

  launchOf(
    cwd: string,
    env: Readonly<Record<string, string>> | undefined,
  ): {
    readonly program: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
  } {
    const home = this.#options.home;
    if (!isAbsolute(home)) {
      throw new GrokIncompatible(`the home of the Grok Build installation is not an absolute path: ${home}`);
    }
    return {
      program: this.#options.binary,
      args: this.#options.args ?? GROK_ACP_ARGS,
      cwd: resolve(cwd),
      env: {
        ...this.#options.env,
        ...env,
        [GROK_HOME_ENV]: home,
      },
    };
  }

  async spawn(
    cwd: string,
    env: Readonly<Record<string, string>> | undefined,
    box?: BoxRequest,
  ): Promise<GrokAcpSession> {
    const launch = this.launchOf(cwd, env);
    const boxed = box ?? this.#options.box;
    const posture = this.#options.posture ?? (boxed === undefined ? undefined : boxedPosture());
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
    const session = new GrokAcpSession(
      child,
      this.#options.callTimeoutMs ?? CALL_TIMEOUT_MS,
      MAX_FRAME_BYTES,
    );
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => session.client.feed(chunk));
    child.stdout?.once("end", () => session.end("Grok closed its ACP output"));
    session.onOverflow = () => session.end("Grok exceeded the ACP frame limit");
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => session.noteStderr(chunk));
    child.stdin?.on("error", () => {});
    child.on("error", (error: Error) => {
      session.end(`${launch.program} could not be run: ${error.message}`);
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      const how = signal === null ? `code ${String(code)}` : `signal ${signal}`;
      session.end(failureText(`Grok exited with ${how}`, { stderr: session.stderr }));
    });
    return session;
  }

  async request(
    session: GrokAcpSession,
    method: string,
    params: Record<string, unknown>,
    label: string,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    if (session.ended) throw new GrokRequestFailed("the agent process is gone", "unsent");
    const outcome = await session.client.request(
      method,
      params,
      timeoutMs === undefined ? {} : { timeoutMs },
    );
    if (outcome.ok) return isRecord(outcome.result) ? outcome.result : {};
    const stderr = session.stderr;
    const failure =
      outcome.code !== undefined
        ? new GrokRefused(
            rejectionText(label, outcome.code, { error: outcome.error, data: outcome.data, stderr }),
            outcome.code,
            outcome.dispatch,
          )
        : outcome.timedOut === true
          ? new GrokRequestFailed(failureText(`${label} did not finish in time`, { stderr }), "uncertain")
          : new GrokRequestFailed(
              failureText(`${label} lost its ACP connection`, { error: outcome.error, stderr }),
              outcome.dispatch,
            );
    if (stderr) failure.stderr = stderr;
    throw failure;
  }

  async initialize(session: GrokAcpSession): Promise<void> {
    const handshakeTimeoutMs = this.#options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    const initialized = await this.request(
      session,
      "initialize",
      {
        protocolVersion: GROK_ACP_VERSION,
        clientInfo: { name: "niwa", version: "0.3.0" },
      },
      "the initialize handshake",
      handshakeTimeoutMs,
    );

    const version = initialized["protocolVersion"];
    if (version !== GROK_ACP_VERSION) {
      throw new GrokIncompatible(
        `Grok advertised an incompatible ACP version (expected ${GROK_ACP_VERSION})`,
      );
    }

    const capabilities = initialized["agentCapabilities"];
    const sessionCapabilities = isRecord(capabilities) ? capabilities["sessionCapabilities"] : undefined;
    const serves = (name: string): boolean =>
      isRecord(sessionCapabilities) && isRecord(sessionCapabilities[name]);
    if (!serves("resume")) {
      throw new GrokIncompatible("the agent advertises no session resume capability");
    }
    if (!serves("close")) {
      throw new GrokIncompatible("the agent advertises no session close capability");
    }

    const meta = initialized["_meta"];
    if (isRecord(meta)) {
      const current = recordModelContextWindows(
        meta["modelState"],
        session.modelContextWindows,
        session.availableModels,
      );
      if (current) session.currentModel = current;
    }
  }

  async openSession(
    session: GrokAcpSession,
    options: {
      readonly cwd: string;
      readonly mode: SessionMode;
      readonly model?: string;
      readonly effort?: string;
      readonly systemAppend?: string;
      readonly servers?: readonly McpServerSpec[];
      readonly resume?: string;
    },
  ): Promise<SessionAnswer> {
    const handshakeTimeoutMs = this.#options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    const meta: Record<string, unknown> = {
      yoloMode: options.mode === "full",
      autoMode: options.mode === "auto",
      ...(options.effort ? { reasoningEffort: options.effort } : {}),
    };
    const params: Record<string, unknown> = {
      cwd: options.cwd,
      mcpServers: mcpServersOf(options.servers),
      _meta: meta,
    };

    let answer: SessionAnswer;
    if (options.resume === undefined) {
      if (options.model) meta["modelId"] = options.model;
      if (options.systemAppend && options.systemAppend.trim() !== "") {
        meta["rules"] = options.systemAppend;
      }
      const result = await this.request(session, "session/new", params, "session/new", handshakeTimeoutMs);
      const sessionId = result["sessionId"];
      if (typeof sessionId !== "string" || sessionId === "") {
        throw new GrokRequestFailed("session/new did not return a session id", "uncertain");
      }
      const fromModels = recordModelContextWindows(
        result["models"],
        session.modelContextWindows,
        session.availableModels,
      );
      const fromConfig = modelOptionOf(result["configOptions"])?.currentValue;
      answer = {
        sessionId,
        configOptions: result["configOptions"],
        currentModel: fromConfig ?? fromModels ?? session.currentModel,
      };
    } else {
      params["sessionId"] = options.resume;
      const result = await this.request(
        session,
        "session/resume",
        params,
        "session/resume",
        handshakeTimeoutMs,
      );
      const named = result["sessionId"];
      if (typeof named === "string" && named !== "" && named !== options.resume) {
        throw new GrokRequestFailed(
          "the agent named another session than the one that was resumed",
          "uncertain",
        );
      }
      const fromModels = recordModelContextWindows(
        result["models"],
        session.modelContextWindows,
        session.availableModels,
      );
      const fromConfig = modelOptionOf(result["configOptions"])?.currentValue;
      answer = {
        sessionId: options.resume,
        configOptions: result["configOptions"],
        currentModel: fromConfig ?? fromModels ?? session.currentModel,
      };
    }

    session.nativeId = answer.sessionId;
    session.configOptions = answer.configOptions;
    if (answer.currentModel) session.currentModel = answer.currentModel;
    return answer;
  }

  async applyModel(
    session: GrokAcpSession,
    option: ConfigOption | undefined,
    model: string | undefined,
  ): Promise<ConfigOption | undefined> {
    if (model === undefined || model === "" || option?.currentValue === model) return option;
    if (option === undefined) {
      throw new GrokRequestFailed("the agent advertises no model option", "unsent");
    }
    if (option.values.length > 0 && !option.values.includes(model)) {
      throw new GrokRequestFailed(
        `the agent does not advertise the requested model "${model}"`,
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
      throw new GrokRequestFailed("Grok did not confirm the selected model", "uncertain");
    }
    session.currentModel = configured.currentValue;
    return configured;
  }

  async applyEffort(
    session: GrokAcpSession,
    option: ConfigOption | undefined,
    effort: string | undefined,
  ): Promise<ConfigOption | undefined> {
    if (effort === undefined || effort === "" || option?.currentValue === effort) return option;
    if (option === undefined) {
      throw new GrokRequestFailed("the agent advertises no reasoning effort option", "unsent");
    }
    if (option.values.length > 0 && !option.values.includes(effort)) {
      throw new GrokRequestFailed(
        `the agent does not advertise the requested reasoning effort "${effort}"`,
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
      throw new GrokRequestFailed("Grok did not confirm the selected reasoning effort", "uncertain");
    }
    return configured;
  }

  async prompt(
    session: GrokAcpSession,
    text: string,
    options: {
      readonly attachments?: readonly Record<string, unknown>[];
      readonly timeoutMs?: number | undefined;
      readonly outputSchema?: Record<string, unknown>;
      readonly onWritten?: () => void;
    } = {},
  ): Promise<GrokTurnOutcome> {
    session.running = true;
    session.text = "";
    session.pendingPrompt = true;
    session.onPromptWritten = options.onWritten;
    try {
      const params: Record<string, unknown> = {
        sessionId: session.nativeId,
        prompt: promptBlocksOf([{ text }], options.attachments),
        ...(options.outputSchema === undefined ? {} : { _meta: { outputSchema: options.outputSchema } }),
      };
      const outcome = await session.client.request(
        "session/prompt",
        params,
        options.timeoutMs === undefined ? { timeoutMs: null } : { timeoutMs: options.timeoutMs },
      );
      const result = outcome.ok && isRecord(outcome.result) ? outcome.result : undefined;
      const reason = result?.["stopReason"];
      const stopReason =
        reason === "end_turn" ||
        reason === "cancelled" ||
        reason === "refusal" ||
        reason === "max_tokens" ||
        reason === "max_turn_requests"
          ? reason
          : undefined;
      const meta = result?.["_meta"];
      const metaRecord = isRecord(meta) ? meta : undefined;
      const reportedModel =
        typeof metaRecord?.["modelId"] === "string" && metaRecord["modelId"].trim() !== ""
          ? metaRecord["modelId"].trim()
          : undefined;
      if (reportedModel) session.currentModel = reportedModel;
      const usage = extractTurnUsage(meta, session.modelContextWindows, session.currentModel);
      const hasStructuredOutput = metaRecord !== undefined && Object.hasOwn(metaRecord, "structuredOutput");
      const structuredOutputError =
        typeof metaRecord?.["structuredOutputError"] === "string"
          ? metaRecord["structuredOutputError"]
          : undefined;
      return {
        outcome,
        ...(stopReason === undefined ? {} : { stopReason }),
        text: session.text,
        ...(usage === undefined ? {} : { usage }),
        ...(reportedModel === undefined ? {} : { model: reportedModel }),
        ...(hasStructuredOutput ? { structuredOutput: metaRecord["structuredOutput"] } : {}),
        ...(structuredOutputError === undefined ? {} : { structuredOutputError }),
      };
    } finally {
      session.running = false;
      session.pendingPrompt = false;
      session.onPromptWritten = undefined;
    }
  }

  cancel(session: GrokAcpSession): void {
    if (session.ended || session.nativeId === "") return;
    session.client.notify("session/cancel", { sessionId: session.nativeId });
  }

  async close(session: GrokAcpSession): Promise<void> {
    if (!session.ended && session.nativeId !== "") {
      const closeTimeoutMs = this.#options.closeTimeoutMs ?? CLOSE_TIMEOUT_MS;
      await session.client
        .request("session/close", { sessionId: session.nativeId }, { timeoutMs: closeTimeoutMs })
        .catch(() => undefined);
    }
    await this.stop(session);
  }

  async stop(session: GrokAcpSession): Promise<void> {
    await stopProcessGroup(session.child, {
      closeStdin: true,
      graceMs: this.#options.stopGraceMs ?? STOP_GRACE_MS,
    });
    session.end("Grok stopped");
  }
}

export interface GrokConnection {
  readonly nativeId: string;
  readonly ended: boolean;
  readonly stderr: string;
  readonly currentModel?: string;
  readonly availableModels: ReadonlyMap<string, GrokAdvertisedModel>;
  initialize(): Promise<void>;
  create(options: {
    readonly mode: SessionMode;
    readonly model?: string;
    readonly effort?: string;
    readonly systemAppend?: string;
    readonly servers?: readonly McpServerSpec[];
  }): Promise<void>;
  resume(
    nativeId: string,
    options: {
      readonly mode: SessionMode;
      readonly effort?: string;
      readonly servers?: readonly McpServerSpec[];
    },
  ): Promise<void>;
  setModel(model?: string): Promise<string | undefined>;
  setEffort(effort?: string): Promise<string | undefined>;
  prompt(
    text: string,
    options?: {
      readonly attachments?: readonly Record<string, unknown>[];
      readonly timeoutMs?: number;
      readonly outputSchema?: Record<string, unknown>;
      readonly onWritten?: () => void;
    },
  ): Promise<GrokTurnOutcome>;
  cancel(): void;
  reply(id: AgentRequest["id"], result: unknown): void;
  refuse(id: AgentRequest["id"], code: number, message: string): void;
  close(): Promise<void>;
  stop(): Promise<void>;
}

export async function openGrok(
  options: GrokAcpOptions & {
    readonly cwd: string;
    readonly sessionEnv?: Readonly<Record<string, string>>;
    readonly onRequest?: (request: AgentRequest) => void;
    readonly onUpdate?: (notification: AgentNotification) => void;
    readonly onEnd?: (reason: string) => void;
  },
): Promise<GrokConnection> {
  const transport = new GrokAcpTransport(options);
  const session = await transport.spawn(options.cwd, options.sessionEnv, options.box);
  session.onRequest = options.onRequest;
  session.onUpdate = options.onUpdate;
  session.onEnd = options.onEnd;

  return {
    get nativeId() {
      return session.nativeId;
    },
    get ended() {
      return session.ended;
    },
    get stderr() {
      return session.stderr;
    },
    get currentModel() {
      return session.currentModel;
    },
    get availableModels() {
      return session.availableModels;
    },
    initialize: () => transport.initialize(session),
    async create(createOptions) {
      await transport.openSession(session, { cwd: options.cwd, ...createOptions });
    },
    async resume(nativeId, resumeOptions) {
      await transport.openSession(session, {
        cwd: options.cwd,
        resume: nativeId,
        ...resumeOptions,
      });
    },
    async setModel(model) {
      const configured = await transport.applyModel(session, modelOptionOf(session.configOptions), model);
      return configured?.currentValue ?? session.currentModel;
    },
    async setEffort(effort) {
      const configured = await transport.applyEffort(session, effortOptionOf(session.configOptions), effort);
      return configured?.currentValue;
    },
    prompt: (text, promptOptions) => transport.prompt(session, text, promptOptions),
    cancel: () => transport.cancel(session),
    reply: (id, result) => session.client.reply(id, result),
    refuse: (id, code, message) => session.client.refuse(id, code, message),
    close: () => transport.close(session),
    stop: () => transport.stop(session),
  };
}
