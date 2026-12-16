/**
 * Native ACP stdio transport for OpenCode (`opencode acp --cwd <cwd>`).
 *
 * OpenCode speaks Agent Client Protocol v1 over JSON-RPC 2.0 lines on stdio:
 * - `initialize` (protocolVersion 1, `loadSession`, `sessionCapabilities.{resume, close}`)
 * - `session/new` and `session/resume` (falling back to `session/load` if `resume` is absent)
 * - `session/set_config_option` (`model` first, then `effort` / `thought_level` revealed by that model)
 * - `session/prompt` (text, image, and embedded resource blocks)
 * - `session/cancel` and `session/close`
 * - `session/request_permission` and `$/cancel_request`
 */

import { resolve } from "node:path";

import { attachStdioAcp } from "@niwa-labs/acp";
import type { AgentNotification, AgentRequest, RpcOutcome, StdioAcpWire } from "@niwa-labs/acp";
import { modelName, writeLaunchFiles } from "@niwa-labs/harness";
import type { Dispatch, McpServerSpec, Posture, SessionMode, TurnUsage } from "@niwa-labs/harness";
import { spawnAgent, stopProcessGroup } from "@niwa-labs/sandbox";
import type { AgentProcess, BoxRequest } from "@niwa-labs/sandbox";

import { boxedPosture } from "./box.ts";
import { CALL_TIMEOUT_MS, CLOSE_TIMEOUT_MS, HANDSHAKE_TIMEOUT_MS, STOP_GRACE_MS } from "./timeouts.ts";

/** The ACP protocol version OpenCode speaks. */
export const OPENCODE_ACP_VERSION = 1;

/** The subcommand arguments that boot OpenCode's stdio ACP server. */
export const OPENCODE_ACP_ARGS: readonly string[] = ["acp"];

export interface ConfigOptionValue {
  readonly value: string;
  readonly name?: string;
}

export interface ConfigOption {
  readonly id: string;
  readonly category: string | undefined;
  readonly currentValue: string | undefined;
  readonly values: readonly string[];
  readonly entries: readonly ConfigOptionValue[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
}

function positiveInt(value: unknown): number | undefined {
  const count = nonNegativeInt(value);
  return count !== undefined && count > 0 ? count : undefined;
}

function entriesOf(option: Record<string, unknown>): ConfigOptionValue[] {
  const options = option["options"];
  if (!Array.isArray(options)) return [];
  const entries: ConfigOptionValue[] = [];
  for (const entry of options) {
    if (!isRecord(entry)) continue;
    if (Array.isArray(entry["options"])) {
      for (const inner of entry["options"]) {
        if (isRecord(inner) && typeof inner["value"] === "string") {
          entries.push({
            value: inner["value"],
            ...(typeof inner["name"] === "string" ? { name: inner["name"] } : {}),
          });
        }
      }
      continue;
    }
    if (typeof entry["value"] === "string") {
      entries.push({
        value: entry["value"],
        ...(typeof entry["name"] === "string" ? { name: entry["name"] } : {}),
      });
    }
  }
  return entries;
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
    const entries = entriesOf(entry);
    options.push({
      id,
      category: typeof category === "string" ? category : undefined,
      currentValue: typeof current === "string" ? current : undefined,
      values: entries.map((item) => item.value),
      entries,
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
  return options.find(
    (option) =>
      option.category === "thought_level" ||
      option.id === "effort" ||
      option.id === "reasoning_effort" ||
      option.id === "thought_level",
  );
}

/** Format Niwa `McpServerSpec[]` into ACP `mcpServers` stdio entries. */
export function mcpServersOf(servers: readonly McpServerSpec[] | undefined): Array<Record<string, unknown>> {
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

/** Convert an ACP `PromptResponse` usage payload into Niwa's normalized `TurnUsage`. */
export function extractTurnUsage(
  raw: unknown,
  contextWindow?: number,
  model?: string,
): TurnUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const input = nonNegativeInt(raw["inputTokens"]);
  const output = nonNegativeInt(raw["outputTokens"]);
  if (input === undefined || output === undefined) return undefined;
  const cachedRead = nonNegativeInt(raw["cachedReadTokens"]);
  const cachedWrite = nonNegativeInt(raw["cachedWriteTokens"]) ?? nonNegativeInt(raw["cacheCreationTokens"]);
  const thought = nonNegativeInt(raw["thoughtTokens"]) ?? nonNegativeInt(raw["reasoningTokens"]);
  const total = nonNegativeInt(raw["totalTokens"]) ?? input + output;
  const costUsd =
    typeof raw["costUsd"] === "number" && Number.isFinite(raw["costUsd"]) && raw["costUsd"] >= 0
      ? raw["costUsd"]
      : undefined;
  return {
    input,
    output,
    ...(cachedRead === undefined ? {} : { cachedRead }),
    ...(cachedWrite === undefined ? {} : { cachedWrite }),
    ...(thought === undefined ? {} : { thought }),
    total,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(costUsd === undefined ? {} : { costUsd }),
    ...(model ? { model: modelName(model) } : {}),
    scope: "turn",
  };
}

export class OpenCodeIncompatible extends Error {
  override readonly name = "OpenCodeIncompatible";
}

export class OpenCodeRequestFailed extends Error {
  override readonly name = "OpenCodeRequestFailed";

  constructor(
    message: string,
    readonly dispatch: Dispatch,
    readonly code?: number,
    readonly stderr?: string,
  ) {
    super(message);
  }
}

export interface OpenCodeTurnOutcome {
  readonly outcome: RpcOutcome;
  readonly stopReason?: string;
  readonly text: string;
  readonly usage?: TurnUsage;
}

export interface OpenCodeAcpOptions {
  readonly harness: string;
  readonly binary: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly mode: SessionMode;
  readonly env?: Readonly<Record<string, string>>;
  readonly box?: BoxRequest;
  readonly posture?: Posture;
  readonly callTimeoutMs?: number;
  readonly handshakeTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
  readonly stopGraceMs?: number;
  readonly onRequest?: (request: AgentRequest) => void;
  readonly onUpdate?: (notification: AgentNotification) => void;
  readonly onEnd?: (reason: string) => void;
}

interface SessionOpenOptions {
  readonly servers?: readonly McpServerSpec[];
  readonly model?: string;
  readonly effort?: string;
}

export class OpenCodeAcpSession {
  readonly #wire: StdioAcpWire;
  readonly availableModels = new Map<string, string>();
  nativeId = "";
  configOptions: unknown;
  contextWindow?: number;
  text = "";
  running = false;
  ended = false;
  supportsResume = false;
  supportsLoad = false;
  supportsClose = false;
  #stop?: Promise<void>;
  #close?: Promise<void>;

  constructor(
    readonly child: AgentProcess,
    readonly options: OpenCodeAcpOptions,
  ) {
    this.#wire = attachStdioAcp(child, {
      callTimeoutMs: options.callTimeoutMs ?? CALL_TIMEOUT_MS,
      onRequest: (request) => {
        if (options.onRequest) options.onRequest(request);
        else this.refuse(request.id, -32601, "method not supported");
      },
      onNotification: (notification) => this.#update(notification),
      onStdoutEnd: () => this.#end("OpenCode closed its ACP output"),
      onOverflow: () => this.#end("OpenCode exceeded the ACP frame limit"),
      onWriteError: () => this.#end("could not write to OpenCode"),
    });
    child.on("error", (error: Error) => this.#end(`OpenCode process error: ${error.message}`));
    child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
      const how = signal === null ? `code ${String(code)}` : `signal ${signal}`;
      this.#end(`OpenCode exited with ${how}`);
    });
  }

  get stderr(): string {
    return this.#wire.stderr.text().trim();
  }

  get currentModel(): string | undefined {
    return modelOptionOf(this.configOptions)?.currentValue;
  }

  get currentEffort(): string | undefined {
    return effortOptionOf(this.configOptions)?.currentValue;
  }

  #takeConfigOptions(options: unknown): void {
    this.configOptions = options;
    const modelOption = modelOptionOf(options);
    if (modelOption !== undefined && modelOption.entries.length > 0) {
      this.availableModels.clear();
      for (const entry of modelOption.entries) {
        this.availableModels.set(entry.value, entry.name ?? entry.value);
      }
    }
  }

  #failure(message: string, dispatch: Dispatch = "unsent", code?: number): OpenCodeRequestFailed {
    return new OpenCodeRequestFailed(message, dispatch, code, this.stderr || undefined);
  }

  #update(notification: AgentNotification): void {
    const params = notification.params;
    if (!isRecord(params)) return;
    if (notification.method === "session/update") {
      if (!this.nativeId || params["sessionId"] !== this.nativeId) return;
      const update = params["update"];
      if (!isRecord(update)) return;
      const kind = update["sessionUpdate"];
      if (kind === "config_option_update" && Array.isArray(update["configOptions"])) {
        this.#takeConfigOptions(update["configOptions"]);
      } else if (kind === "usage_update") {
        this.contextWindow = positiveInt(update["size"]) ?? this.contextWindow;
      } else if (kind === "agent_message_chunk" && this.running) {
        const content = update["content"];
        if (isRecord(content) && content["type"] === "text" && typeof content["text"] === "string") {
          this.text += content["text"];
        }
      }
    } else if (params["sessionId"] !== undefined && params["sessionId"] !== this.nativeId) {
      return;
    }
    this.options.onUpdate?.(notification);
  }

  #end(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.#wire.close(reason);
    this.options.onEnd?.(reason);
  }

  async #request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    if (this.ended) throw this.#failure(`${method}: the OpenCode process is gone`, "unsent");
    const outcome = await this.#wire.client.request(method, params, timeoutMs === undefined ? {} : { timeoutMs });
    if (outcome.ok) return isRecord(outcome.result) ? outcome.result : {};
    const detail = outcome.code === undefined ? outcome.error : `RPC code ${outcome.code}: ${outcome.error}`;
    throw this.#failure(`${method}: ${detail}`, outcome.dispatch, outcome.code);
  }

  async initialize(): Promise<void> {
    const result = await this.#request(
      "initialize",
      {
        protocolVersion: OPENCODE_ACP_VERSION,
        clientInfo: { name: "niwa", version: "0.9.0" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      },
      this.options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
    );
    if (result["protocolVersion"] !== OPENCODE_ACP_VERSION) {
      throw new OpenCodeIncompatible(
        `OpenCode advertised an incompatible ACP version (expected ${OPENCODE_ACP_VERSION})`,
      );
    }
    const agent = result["agentCapabilities"];
    const sessionCaps = isRecord(agent) ? agent["sessionCapabilities"] : undefined;
    this.supportsResume = isRecord(sessionCaps) && isRecord(sessionCaps["resume"]);
    this.supportsLoad = isRecord(agent) && agent["loadSession"] === true;
    this.supportsClose = isRecord(sessionCaps) && isRecord(sessionCaps["close"]);
    if (!this.supportsResume && !this.supportsLoad) {
      throw new OpenCodeIncompatible("OpenCode must advertise ACP session resume or loadSession");
    }
  }

  async open(plan: SessionOpenOptions, resume?: string): Promise<void> {
    const method = resume === undefined ? "session/new" : this.supportsResume ? "session/resume" : "session/load";
    const result = await this.#request(
      method,
      {
        cwd: resolve(this.options.cwd),
        mcpServers: mcpServersOf(plan.servers),
        ...(resume === undefined ? {} : { sessionId: resume }),
      },
      this.options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
    );

    const named = result["sessionId"] ?? resume;
    if (typeof named !== "string" || named === "" || (resume !== undefined && named !== resume)) {
      throw this.#failure(`${method} returned an invalid session ID`, "uncertain");
    }
    this.nativeId = named;
    this.#takeConfigOptions(result["configOptions"]);

    // Apply model first: switching models can expose or change the advertised `effort` config option.
    await this.setModel(plan.model);
    await this.setEffort(plan.effort);
  }

  async #setConfig(option: ConfigOption, value: string): Promise<void> {
    if (option.currentValue === value) return;
    const applied = await this.#request("session/set_config_option", {
      sessionId: this.nativeId,
      configId: option.id,
      value,
    });
    if (Array.isArray(applied["configOptions"])) {
      this.#takeConfigOptions(applied["configOptions"]);
    }
    if (configOptionsOf(this.configOptions).find(({ id }) => id === option.id)?.currentValue !== value) {
      throw this.#failure(`OpenCode did not confirm ${option.id}`, "uncertain");
    }
  }

  async setModel(model?: string): Promise<void> {
    if (model === undefined || model === "") return;
    const option = modelOptionOf(this.configOptions);
    if (option === undefined) {
      throw this.#failure("OpenCode advertises no model option", "unsent");
    }
    if (option.currentValue === model) return;
    if (option.values.length > 0 && !option.values.includes(model)) {
      throw this.#failure(`OpenCode did not advertise model "${model}"`, "unsent");
    }
    await this.#setConfig(option, model);
  }

  async setEffort(effort?: string): Promise<void> {
    if (effort === undefined || effort === "") return;
    const option = effortOptionOf(this.configOptions);
    if (option === undefined) {
      throw this.#failure("OpenCode advertises no reasoning effort option", "unsent");
    }
    if (option.currentValue === effort) return;
    if (option.values.length > 0 && !option.values.includes(effort)) {
      throw this.#failure(`OpenCode did not advertise effort "${effort}"`, "unsent");
    }
    await this.#setConfig(option, effort);
  }

  async prompt(
    blocks: readonly Record<string, unknown>[],
    onWritten: () => void,
    timeoutMs: number,
  ): Promise<OpenCodeTurnOutcome> {
    this.running = true;
    this.text = "";
    try {
      const previousWrite = this.#wire.lastWrite;
      const pending = this.#wire.client.request(
        "session/prompt",
        { sessionId: this.nativeId, prompt: blocks },
        { timeoutMs },
      );
      const write = this.#wire.lastWrite;
      if (write !== previousWrite) void write.then(onWritten, () => undefined);
      const outcome = await pending;
      const result = outcome.ok && isRecord(outcome.result) ? outcome.result : undefined;
      const stopReason = typeof result?.["stopReason"] === "string" ? result["stopReason"] : undefined;
      const meta = isRecord(result?.["_meta"]) ? result["_meta"] : undefined;
      const usage = extractTurnUsage(result?.["usage"] ?? meta?.["usage"], this.contextWindow, this.currentModel);
      return {
        outcome,
        ...(stopReason === undefined ? {} : { stopReason }),
        text: this.text,
        ...(usage === undefined ? {} : { usage }),
      };
    } finally {
      this.running = false;
    }
  }

  cancel(): void {
    if (!this.ended && this.nativeId !== "") {
      this.#wire.client.notify("session/cancel", { sessionId: this.nativeId });
    }
  }

  reply(id: AgentRequest["id"], result: unknown): void {
    this.#wire.client.reply(id, result);
  }

  refuse(id: AgentRequest["id"], code: number, message: string): void {
    this.#wire.client.refuse(id, code, message);
  }

  close(): Promise<void> {
    return (this.#close ??= (async () => {
      if (!this.ended && this.nativeId !== "" && this.supportsClose) {
        await this.#wire.client
          .request(
            "session/close",
            { sessionId: this.nativeId },
            { timeoutMs: this.options.closeTimeoutMs ?? CLOSE_TIMEOUT_MS },
          )
          .catch(() => undefined);
      }
      await this.stop();
    })());
  }

  stop(): Promise<void> {
    return (this.#stop ??= (async () => {
      await stopProcessGroup(this.child, {
        closeStdin: true,
        graceMs: this.options.stopGraceMs ?? STOP_GRACE_MS,
      });
      this.#end("OpenCode stopped");
    })());
  }
}

export type OpenCodeConnection = OpenCodeAcpSession;

export class OpenCodeAcpTransport {
  constructor(readonly options: OpenCodeAcpOptions) {}

  launchOf(): {
    readonly program: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
  } {
    const cwd = resolve(this.options.cwd);
    const baseArgs = this.options.args ?? OPENCODE_ACP_ARGS;
    const withCwd = baseArgs.includes("--cwd") ? [...baseArgs] : [...baseArgs, "--cwd", cwd];
    const posture = this.options.posture ?? (this.options.box === undefined ? undefined : boxedPosture(this.options.mode));
    return {
      program: this.options.binary,
      args: [...withCwd, ...(posture?.launch.args ?? [])],
      cwd,
      env: { ...this.options.env, ...posture?.launch.env },
    };
  }

  async spawn(): Promise<OpenCodeAcpSession> {
    const posture = this.options.posture ?? (this.options.box === undefined ? undefined : boxedPosture(this.options.mode));
    if (posture !== undefined) writeLaunchFiles(posture);
    const launch = this.launchOf();
    const child = await spawnAgent({
      harness: this.options.harness,
      program: launch.program,
      args: [...launch.args],
      cwd: launch.cwd,
      env: launch.env,
      detached: true,
      box: this.options.box,
    });
    return new OpenCodeAcpSession(child, this.options);
  }
}

export function openOpenCode(options: OpenCodeAcpOptions): Promise<OpenCodeConnection> {
  return new OpenCodeAcpTransport(options).spawn();
}
