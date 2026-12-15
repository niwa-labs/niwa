import { resolve } from "node:path";
import { z } from "zod";

import { attachStdioAcp } from "@niwa-labs/acp";
import type { AgentNotification, AgentRequest, RpcOutcome, StdioAcpWire } from "@niwa-labs/acp";
import { modelName, writeLaunchFiles } from "@niwa-labs/harness";
import type { Dispatch, McpServerSpec, Posture, SessionMode, TurnUsage } from "@niwa-labs/harness";
import { spawnAgent, stopProcessGroup } from "@niwa-labs/sandbox";
import type { AgentProcess, BoxRequest } from "@niwa-labs/sandbox";

import { acpModeFor, boxedPosture } from "./confinement.ts";
import { agyHomeFlags } from "./profile.ts";
import { CALL_TIMEOUT_MS, CLOSE_TIMEOUT_MS, HANDSHAKE_TIMEOUT_MS, MODEL_CONFIG_SETTLE_MS, STOP_GRACE_MS } from "./timeouts.ts";

export const AGY_ACP_VERSION = 1;
export const AGY_ACP_ARGS: readonly string[] = ["acp", "--disable-telemetry"];

export const AgySessionOptionsSchema = z.strictObject({
  addDirs: z.array(z.string().min(1)).optional().describe("Extra workspace directories (--add-dir)"),
  includeDefaultCustomizations: z.boolean().optional().describe("Include default Antigravity customizations"),
});
export type AgySessionOptions = z.output<typeof AgySessionOptionsSchema>;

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
  const count = nonNegativeInt(value);
  return count !== undefined && count > 0 ? count : undefined;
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
  return options.find((option) => option.category === "thought_level" || option.id === "thought_level");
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

function isInheritedAgyState(name: string): boolean {
  return /^ANTIGRAVITY_/i.test(name);
}

/** Remove inherited state from the parent Antigravity session before applying explicit additions. */
export function scrubAgyEnv(env: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.keys(env).filter((name) => !isInheritedAgyState(name)).map((name) => [name, env[name]]),
  );
}

export function extractTurnUsage(usage: unknown, contextWindow?: number, model?: string): TurnUsage | undefined {
  if (!isRecord(usage)) return undefined;
  const input = nonNegativeInt(usage["inputTokens"]);
  const output = nonNegativeInt(usage["outputTokens"]);
  if (input === undefined || output === undefined) return undefined;
  const cachedRead = nonNegativeInt(usage["cachedReadTokens"]);
  const cachedWrite = nonNegativeInt(usage["cachedWriteTokens"]);
  const thought = nonNegativeInt(usage["thoughtTokens"]);
  const total = nonNegativeInt(usage["totalTokens"]);
  return {
    input, output, scope: "turn",
    ...(cachedRead === undefined ? {} : { cachedRead }),
    ...(cachedWrite === undefined ? {} : { cachedWrite }),
    ...(thought === undefined ? {} : { thought }),
    ...(total === undefined ? {} : { total }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(model ? { model: modelName(model) } : {}),
  };
}

export class AgyIncompatible extends Error {
  override readonly name = "AgyIncompatible";
}

export class AgyRequestFailed extends Error {
  override readonly name = "AgyRequestFailed";

  constructor(message: string, readonly dispatch: Dispatch, readonly code?: number, readonly stderr?: string) {
    super(message);
  }
}

export interface AgyTurnOutcome {
  readonly outcome: RpcOutcome;
  readonly stopReason?: string;
  readonly usage?: TurnUsage;
}

export interface AgyAcpOptions {
  readonly harness: string;
  readonly binary: string;
  readonly cwd: string;
  readonly home: string;
  readonly mode: SessionMode;
  readonly customization?: AgySessionOptions;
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

interface SessionOptions {
  readonly servers?: readonly McpServerSpec[];
  readonly systemAppend?: string;
  readonly model?: string;
  readonly effort?: string;
}

export class AgyAcpSession {
  readonly #wire: StdioAcpWire;
  readonly availableModels = new Map<string, string>();
  nativeId = "";
  configOptions: unknown;
  contextWindow?: number;
  text = "";
  ended = false;
  #currentModel?: string;
  #pendingModelOptions?: "family" | "effort";
  #onConfigUpdate?: () => void;
  #stop?: Promise<void>;
  #close?: Promise<void>;

  constructor(
    readonly child: AgentProcess,
    readonly options: AgyAcpOptions,
    readonly posture: Posture | undefined,
  ) {
    this.#wire = attachStdioAcp(child, {
      callTimeoutMs: options.callTimeoutMs ?? CALL_TIMEOUT_MS,
      onRequest: (request) => {
        if (options.onRequest) options.onRequest(request);
        else this.refuse(request.id, -32601, "method not supported");
      },
      onNotification: (notification) => this.#update(notification),
      onStdoutEnd: () => this.#end("Antigravity closed its ACP output"),
      onOverflow: () => this.#end("Antigravity exceeded the ACP frame limit"),
      onWriteError: () => this.#end("could not write to Antigravity"),
    });
    child.on("error", () => this.#end("Antigravity process error"));
    child.once("close", () => this.#end("Antigravity process exited"));
  }

  get stderr(): string {
    return this.#wire.stderr.text().trim();
  }

  get currentModel(): string | undefined {
    if (this.#pendingModelOptions) return this.#currentModel;
    const family = modelOptionOf(this.configOptions)?.currentValue;
    const effort = effortOptionOf(this.configOptions)?.currentValue;
    if (family && effort && this.availableModels.has(`${family}-${effort}`)) return `${family}-${effort}`;
    return family && this.availableModels.has(family) ? family : this.#currentModel;
  }

  get currentEffort(): string | undefined {
    if (this.#pendingModelOptions === "family") return undefined;
    if (this.#pendingModelOptions === "effort") {
      return /-(low|medium|high|xhigh|max)$/.exec(this.#currentModel ?? "")?.[1];
    }
    return effortOptionOf(this.configOptions)?.currentValue;
  }

  #takeConfigOptions(options: unknown): void {
    this.configOptions = options;
    this.#pendingModelOptions = undefined;
  }

  #failure(message: string, dispatch: Dispatch = "unsent", code?: number): AgyRequestFailed {
    return new AgyRequestFailed(message, dispatch, code, this.stderr || undefined);
  }

  #update(notification: AgentNotification): void {
    const params = notification.params;
    if (!isRecord(params)) return;
    if (notification.method === "session/update") {
      if (!this.nativeId || params["sessionId"] !== this.nativeId) return;
      const update = params["update"];
      if (!isRecord(update)) return;
      if (update["sessionUpdate"] === "config_option_update" && Array.isArray(update["configOptions"])) {
        this.#takeConfigOptions(update["configOptions"]);
        this.#onConfigUpdate?.();
      }
      if (update["sessionUpdate"] === "usage_update") {
        this.contextWindow = positiveInt(update["size"]) ?? this.contextWindow;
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
    this.#onConfigUpdate?.();
    this.options.onEnd?.(reason);
  }

  async #request(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
    const outcome = await this.#wire.client.request(method, params, { timeoutMs });
    if (outcome.ok) return isRecord(outcome.result) ? outcome.result : {};
    const detail = outcome.code === undefined ? outcome.error : `RPC code ${outcome.code}: ${outcome.error}`;
    throw this.#failure(`${method}: ${detail}`, outcome.dispatch, outcome.code);
  }

  async initialize(): Promise<void> {
    const result = await this.#request("initialize", {
      protocolVersion: AGY_ACP_VERSION,
      clientInfo: { name: "niwa", version: "0.8.1" },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, this.options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS);
    if (result["protocolVersion"] !== AGY_ACP_VERSION) {
      throw new AgyIncompatible("Antigravity advertised an incompatible ACP version");
    }
    const agent = result["agentCapabilities"];
    const capabilities = isRecord(agent) ? agent["sessionCapabilities"] : undefined;
    if (!isRecord(capabilities) || !isRecord(capabilities["resume"]) || !isRecord(capabilities["close"])) {
      throw new AgyIncompatible("Antigravity must advertise ACP session resume and close");
    }
  }

  async open(plan: SessionOptions, resume?: string): Promise<void> {
    const method = resume === undefined ? "session/new" : "session/resume";
    const result = await this.#request(method, {
      cwd: resolve(this.options.cwd),
      mcpServers: mcpServersOf(plan.servers),
      ...(resume === undefined ? {} : { sessionId: resume }),
      ...(plan.systemAppend ? { _meta: { antigravity: { systemPrompt: { append: plan.systemAppend } } } } : {}),
    }, this.options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS);

    const named = result["sessionId"] ?? resume;
    if (typeof named !== "string" || !named || (resume !== undefined && named !== resume)) {
      throw this.#failure(`${method} returned an invalid session ID`, "unsent");
    }
    this.nativeId = named;
    this.#takeConfigOptions(result["configOptions"]);
    const models = result["models"];
    if (isRecord(models)) {
      const current = models["currentModelId"];
      if (typeof current === "string" && current) this.#currentModel = current;
      if (Array.isArray(models["availableModels"])) {
        for (const entry of models["availableModels"]) {
          if (isRecord(entry) && typeof entry["modelId"] === "string" && entry["modelId"]) {
            this.availableModels.set(entry["modelId"], typeof entry["name"] === "string" ? entry["name"] : entry["modelId"]);
          }
        }
      }
    }
    await this.setModel(plan.model, plan.effort !== undefined);
    await this.setEffort(plan.effort);
    const modes = result["modes"];
    const available = isRecord(modes) && Array.isArray(modes["availableModes"])
      ? modes["availableModes"].flatMap((entry) => isRecord(entry) && typeof entry["id"] === "string" ? [entry["id"]] : [])
      : [];
    const modeId = acpModeFor(this.options.mode, this.posture, available);
    if (!isRecord(modes) || modes["currentModeId"] !== modeId) {
      await this.#request("session/set_mode", { sessionId: named, modeId });
    }
  }

  async #setConfig(option: ConfigOption, value: string): Promise<void> {
    if (option.currentValue === value) return;
    const applied = await this.#request("session/set_config_option", {
      sessionId: this.nativeId, configId: option.id, value,
    });
    if (Array.isArray(applied["configOptions"])) this.#takeConfigOptions(applied["configOptions"]);
    if (configOptionsOf(this.configOptions).find(({ id }) => id === option.id)?.currentValue !== value) {
      throw this.#failure(`Antigravity did not confirm ${option.id}`, "unsent");
    }
  }

  async setModel(model?: string, needsEffort = false): Promise<void> {
    if (model === undefined) return;
    if (this.availableModels.has(model)) {
      if (this.currentModel === model) return;
      const previousOptions = this.configOptions;
      const family = modelOptionOf(previousOptions)?.currentValue;
      const sameFamily = family !== undefined && (model === family || model.replace(/-(low|medium|high|xhigh|max)$/, "") === family);
      const updated = new Promise<void>((complete) => { this.#onConfigUpdate = complete; });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const applied = await this.#request("session/set_model", { sessionId: this.nativeId, modelId: model });
        this.#currentModel = model;
        if (Array.isArray(applied["configOptions"])) this.#takeConfigOptions(applied["configOptions"]);
        if (this.configOptions === previousOptions) {
          this.#pendingModelOptions = sameFamily ? "effort" : "family";
          // A different family needs its own effort picker. Antigravity can send it
          // after the set_model response.
          if (needsEffort && !sameFamily && !this.ended) {
            await Promise.race([
              updated,
              new Promise<void>((complete) => {
                timer = setTimeout(complete, Math.min(this.options.callTimeoutMs ?? MODEL_CONFIG_SETTLE_MS, MODEL_CONFIG_SETTLE_MS));
                timer.unref?.();
              }),
            ]);
          }
        }
      } finally {
        clearTimeout(timer);
        this.#onConfigUpdate = undefined;
      }
      return;
    }
    const option = modelOptionOf(this.configOptions);
    if (!option?.values.includes(model)) {
      throw this.#failure(`Antigravity did not advertise model "${model}"`, "unsent");
    }
    await this.#setConfig(option, model);
  }

  async setEffort(effort?: string): Promise<void> {
    if (effort === undefined) return;
    const option = this.#pendingModelOptions === "family" ? undefined : effortOptionOf(this.configOptions);
    if (option === undefined) throw this.#failure("Antigravity advertises no thinking level option", "unsent");
    if (option.values.length > 0 && !option.values.includes(effort)) {
      throw this.#failure(`Antigravity did not advertise effort "${effort}"`, "unsent");
    }
    await this.#setConfig({ ...option, currentValue: this.currentEffort }, effort);
  }

  async prompt(
    blocks: readonly Record<string, unknown>[],
    onWritten: () => void,
    timeoutMs: number,
  ): Promise<AgyTurnOutcome> {
    const previousWrite = this.#wire.lastWrite;
    const pending = this.#wire.client.request("session/prompt", {
      sessionId: this.nativeId, prompt: blocks,
    }, { timeoutMs });
    const write = this.#wire.lastWrite;
    if (write !== previousWrite) void write.then(onWritten, () => undefined);
    const outcome = await pending;
    const result = outcome.ok && isRecord(outcome.result) ? outcome.result : undefined;
    const stopReason = result?.["stopReason"];
    const usage = extractTurnUsage(result?.["usage"], this.contextWindow, this.currentModel);
    return {
      outcome,
      ...(typeof stopReason === "string" ? { stopReason } : {}),
      ...(usage === undefined ? {} : { usage }),
    };
  }

  cancel(): void {
    if (this.nativeId) this.#wire.client.notify("session/cancel", { sessionId: this.nativeId });
  }

  reply(id: AgentRequest["id"], result: unknown): void {
    this.#wire.client.reply(id, result);
  }

  refuse(id: AgentRequest["id"], code: number, message: string): void {
    this.#wire.client.refuse(id, code, message);
  }

  close(): Promise<void> {
    return this.#close ??= (async () => {
      if (!this.ended && this.nativeId) {
        await this.#wire.client.request("session/close", { sessionId: this.nativeId }, {
          timeoutMs: this.options.closeTimeoutMs ?? CLOSE_TIMEOUT_MS,
        });
      }
      await this.stop();
    })();
  }

  stop(): Promise<void> {
    return this.#stop ??= (async () => {
      await stopProcessGroup(this.child, { closeStdin: true, graceMs: this.options.stopGraceMs ?? STOP_GRACE_MS });
      this.#end("Antigravity stopped");
    })();
  }
}

export type AgyConnection = AgyAcpSession;

export class AgyAcpTransport {
  constructor(readonly options: AgyAcpOptions) {}

  async spawn(): Promise<AgyAcpSession> {
    const { harness, binary, cwd, home, mode, box, customization } = this.options;
    const posture = this.options.posture ?? (box === undefined ? undefined : boxedPosture(mode));
    const args = [...AGY_ACP_ARGS, ...agyHomeFlags(home)];
    if (mode === "full") args.push("--dangerously-skip-permissions");
    for (const dir of customization?.addDirs ?? []) args.push("--add-dir", dir);
    if (customization?.includeDefaultCustomizations !== undefined) {
      args.push(`--include-default-customizations=${customization.includeDefaultCustomizations}`);
    }
    // A directory or an injected launch argument must never introduce a new CLI switch.
    for (const arg of posture?.launch.args ?? []) {
      if (arg !== "--sandbox") throw new Error("Unsupported Antigravity launch option");
      args.push(arg);
    }
    for (const [index, arg] of args.entries()) {
      if ((arg === "--add-dir" || arg === "--app-data-dir") && args[index + 1]?.startsWith("--")) {
        throw new Error("Expected an Antigravity directory, got a CLI option");
      }
    }
    if (posture !== undefined) writeLaunchFiles(posture);
    const child = await spawnAgent({
      harness,
      program: binary,
      args,
      cwd: resolve(cwd),
      env: { ...this.options.env, ...posture?.launch.env },
      unset: Object.keys(process.env).filter(isInheritedAgyState),
      detached: true,
      box,
    });
    return new AgyAcpSession(child, this.options, posture);
  }
}

export function openAgy(options: AgyAcpOptions): Promise<AgyConnection> {
  return new AgyAcpTransport(options).spawn();
}
