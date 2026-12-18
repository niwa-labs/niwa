/**
 * The control side of OpenCode (`opencode acp --cwd <cwd>`).
 *
 * Drives the external `opencode` CLI binary over native Agent Client Protocol v1 on stdio:
 * - `start` (`session/new`, model/effort via `session/set_config_option`)
 * - `resume` (warm reattach or cold `session/resume` / `session/load`)
 * - `send` (queued behind active turns; supports text, image, and file attachments)
 * - `interrupt` (`session/cancel`)
 * - `ask` (refused fail-closed with `Unsupported`; Niwa asks via `submit-answer`)
 * - `life` (activity, tool-call, tool-result, checklist, model, turn-started, turn-ended)
 * - `listModels`, `state`, `close`, `stop`, `dispose`
 */

import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { AcpPermissionBridge, acpSettledStopReason, acpToolCategory } from "@niwa-labs/acp";
import type { AcpToolCallInfo, AgentNotification, AgentRequest } from "@niwa-labs/acp";
import { optionalJsonOf } from "@niwa-labs/core";
import {
  DEFAULT_TURN_TIMEOUT_MS,
  HarnessIdSchema,
  InputNotSent,
  LifeEventHub,
  Unavailable,
  Unsupported,
  deliveredFailure,
  inputFailure,
  modeOf,
  modelName,
  normalizeSystemAppend,
  readBoundedImageFile,
  readSafeAttachmentFile,
  requireAttachments,
  requireLaunch,
  requireTools,
  sessionId,
} from "@niwa-labs/harness";
import type {
  AttachmentCapabilities,
  ChecklistItem,
  DeliveryReceipt,
  HarnessId,
  HarnessModel,
  LaunchCapabilities,
  LifeEvent,
  PromptAttachment,
  ResumeOptions,
  ReverseHandler,
  SessionControl,
  SessionId,
  SessionMode,
  StartOptions,
} from "@niwa-labs/harness";
import { BoxRefused, LIVE_PROCESS_REFUSAL, SandboxUnavailable, realPlace } from "@niwa-labs/sandbox";

import { boxedEnvironment } from "./box.ts";
import { opencodeTurnFailure } from "./failure.ts";
import { OpenCodeHistory } from "./history.ts";
import {
  CANCELLED,
  OPENCODE_MODES,
  opencodePermissionEnv,
  permissionAsk,
  policyOutcome,
} from "./permission.ts";
import type { OpenCodeMode, OpenCodePermissionPolicy } from "./permission.ts";
import {
  OPENCODE_ACP_ARGS,
  OpenCodeRequestFailed,
  openOpenCode,
  promptBlocksOf,
} from "./protocol.ts";
import type { OpenCodeConnection } from "./protocol.ts";
import {
  OPENCODE_BIN_ENV,
  defaultOpenCodeHome,
  installationEnvOf,
  installationHome,
  sessionStorageIssueOf,
  storageEnvOf,
} from "./storage.ts";
import {
  CANCEL_GRACE_MS,
  CLOSED_SESSION_RETAIN_MS,
  MODEL_CACHE_MS,
  MODEL_LIST_TIMEOUT_MS,
  PROMPT_WRITE_CONFIRM_MS,
  SESSION_CLOSE_TIMEOUT_MS,
  SESSION_STOP_GRACE_MS,
} from "./timeouts.ts";
import { opencodeToolShape } from "./tools.ts";

export type { OpenCodePermissionPolicy } from "./permission.ts";

/** Reasoning effort levels OpenCode models may advertise via ACP `thought_level` (`effort`). */
export const OPENCODE_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Launch capabilities supported by OpenCode ACP. */
export const OPENCODE_LAUNCH: LaunchCapabilities = {
  model: true,
  effort: [...OPENCODE_EFFORTS],
  modes: [...OPENCODE_MODES],
};

/**
 * Tool restriction modes OpenCode ACP can enforce fail-closed: none.
 *
 * `opencode acp` does not expose per-session tool filtering or exact tool allowlists over ACP,
 * so `tools: "niwa-only"` and `tools: { allow }` are refused with `Unsupported` before launch.
 */
export const OPENCODE_TOOLS = { niwaOnly: false, allow: false };

/** Multimodal prompt/send attachments OpenCode ACP supports (`image` and embedded `file` resources). */
export const OPENCODE_ATTACHMENTS: AttachmentCapabilities = { image: true, file: true };

const runFile = promisify(execFile);
const CANCELLED_REPLY = { outcome: CANCELLED };
const MAX_TRACKED_TOOL_CALLS = 256;

export interface OpenCodeControlOptions {
  /** The harness instance id: half of a session's identity. */
  readonly harness: string;
  /** Explicit command vector overriding `[binary, "acp"]` (useful for wrappers/tests). */
  readonly program?: readonly string[];
  /** Path or name of the `opencode` CLI binary. Defaults to `$OPENCODE_BIN` or `"opencode"`. */
  readonly binary?: string;
  /**
   * The OpenCode installation's state directory, ending in `opencode`. Without it a child uses
   * `$XDG_DATA_HOME/opencode` (`~/.local/share/opencode` by default).
   */
  readonly home?: string;
  /** Installation environment shared with the reading side. */
  readonly env?: Readonly<Record<string, string>>;
  /** Default working mode when a start does not choose one. Default: `"auto"`. */
  readonly mode?: SessionMode;
  /**
   * Fallback permission policy when no interactive `reverse` handler is installed.
   * Defaults to `"deny"`. Explicit `"allow"` selects a once-only allow option.
   */
  readonly permissions?: OpenCodePermissionPolicy;
  /** Default model (`providerId/modelId`) when a start does not choose one. */
  readonly model?: string;
  /** Default reasoning effort when a start does not choose one. */
  readonly effort?: string;
  /** How long one RPC call waits for its answer, in milliseconds. */
  readonly callTimeoutMs?: number;
  /** How long a turn waits for completion, in milliseconds. */
  readonly turnTimeoutMs?: number;
  /** How long an interrupt waits for `session/cancel` confirmation, in milliseconds. */
  readonly cancelGraceMs?: number;
  /** How long graceful process-group shutdown waits before escalating, in milliseconds. */
  readonly stopGraceMs?: number;
}

/** A `SessionControl` that owns the `opencode acp` child processes it spawns. */
export interface OpenCodeSessionControl extends SessionControl {
  close(id: SessionId): Promise<void>;
  stop(id: SessionId): Promise<void>;
  dispose(): Promise<void>;
}

interface Turn {
  readonly number: number;
  readonly blocks: readonly Record<string, unknown>[];
  done?: Promise<boolean>;
  cancelling?: boolean;
}

interface RememberedSession {
  readonly cwd: string;
  readonly mode: OpenCodeMode;
  readonly model?: string;
  readonly effort?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function locationsOf(raw: unknown): ReadonlyArray<{ readonly path: string }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed = raw.flatMap((entry) =>
    isRecord(entry) && typeof entry["path"] === "string" ? [{ path: entry["path"] }] : [],
  );
  return parsed.length > 0 ? parsed : undefined;
}

function catalogModel(id: string, name?: string): HarnessModel {
  const slash = id.indexOf("/");
  const provider = slash > 0 ? id.slice(0, slash) : undefined;
  return {
    id,
    ...(name !== undefined && name !== "" ? { name } : {}),
    ...(provider === undefined ? {} : { provider }),
  };
}

function resolveBinary(named: string, env?: Readonly<Record<string, string>>): string {
  if (/[\\/]/.test(named)) {
    return resolve(named.startsWith("~/") ? join(homedir(), named.slice(2)) : named);
  }
  return Bun.which(named, { PATH: env?.["PATH"] ?? process.env["PATH"] }) ?? named;
}

/** Resolve the base `[program, ...args]` vector used to launch OpenCode's stdio ACP server. */
export function opencodeProgram(
  options?: Pick<OpenCodeControlOptions, "binary" | "program" | "env">,
): [string, ...string[]] {
  const binary = resolveBinary(
    options?.binary ?? (process.env[OPENCODE_BIN_ENV]?.trim() || "opencode"),
    options?.env,
  );
  const [program = binary, ...args] = options?.program ?? [binary, ...OPENCODE_ACP_ARGS];
  return [program, ...args];
}

class Session {
  readonly queue: Turn[] = [];
  readonly toolCalls = new Map<string, AcpToolCallInfo>();
  readonly hub = new LifeEventHub();
  readonly permissions: AcpPermissionBridge;
  lastModel?: string;
  lastTurn = 0;
  active?: Turn;
  closing?: Promise<void>;
  ended = false;

  constructor(
    readonly wire: OpenCodeConnection,
    readonly mode: OpenCodeMode,
    harness: HarnessId,
    fallbackPolicy: OpenCodePermissionPolicy,
    reverse?: ReverseHandler,
  ) {
    this.permissions = new AcpPermissionBridge({
      reverse,
      policy: ({ options }) => {
        const picked = policyOutcome({ options }, fallbackPolicy);
        return picked.outcome === "selected"
          ? { behavior: fallbackPolicy, optionId: picked.optionId }
          : { behavior: "deny", optionId: "__none__" };
      },
      sessionId: () => (wire.nativeId === "" ? undefined : sessionId(harness, wire.nativeId)),
      expectedSessionId: () => (wire.nativeId === "" ? undefined : wire.nativeId),
      reply: (id, result) => wire.reply(id, result),
      enrich: (callId) => this.toolCalls.get(callId),
      buildAsk: permissionAsk,
    });
  }

  rememberToolCall(id: string, meta: AcpToolCallInfo): void {
    this.toolCalls.set(id, { ...this.toolCalls.get(id), ...meta });
    if (this.toolCalls.size > MAX_TRACKED_TOOL_CALLS) {
      const oldest = this.toolCalls.keys().next().value;
      if (oldest !== undefined) this.toolCalls.delete(oldest);
    }
  }

  emit(event: LifeEvent): void {
    this.hub.emit(event);
  }

  cancelPermissions(): void {
    this.permissions.cancelAll();
  }

  finish(): void {
    this.ended = true;
    this.permissions.dispose();
    this.hub.close();
  }
}

function beforeDeadline<T>(work: Promise<T>, ms: number, orElse: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    work,
    new Promise<T>((complete, reject) => {
      timer = setTimeout(() => {
        try {
          complete(orElse());
        } catch (error) {
          reject(error);
        }
      }, ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

export function opencodeControl(options: OpenCodeControlOptions): OpenCodeSessionControl {
  const harness = HarnessIdSchema.parse(options.harness);
  const explicitHome = options.home === undefined ? undefined : installationHome(options.home);
  const resolvedHome = explicitHome ?? installationHome(defaultOpenCodeHome(options.env));
  const boundStorage = storageEnvOf(options.env);
  const storageIssue = sessionStorageIssueOf(boundStorage, undefined, resolvedHome);
  if (storageIssue !== undefined) throw new Error(storageIssue);

  const [binary, ...baseArgs] = opencodeProgram(options);
  const fallbackPolicy: OpenCodePermissionPolicy = options.permissions ?? "deny";
  const sessions = new Map<string, Session>();
  const closedSessionTimers = new Map<Session, ReturnType<typeof setTimeout>>();
  const remembered = new Map<string, RememberedSession>();
  const launching = new Set<Promise<Session>>();
  const resuming = new Map<string, Promise<void>>();
  let cachedModels: { at: number; models: readonly HarnessModel[] } | undefined;
  let catalogRequest: Promise<readonly HarnessModel[]> | undefined;
  let disposed = false;

  const unavailable = (ability: string, detail: string) => new Unavailable(harness, "control", ability, detail);
  const unsupported = (ability: string, detail: string) => new Unsupported(harness, "control", ability, detail);

  function persistedCwdOf(native: string): string | undefined {
    try {
      const dbName = boundStorage["OPENCODE_DB"] ?? "opencode.db";
      const found = new OpenCodeHistory(resolvedHome, dbName).directoryOf(native);
      return found === undefined ? undefined : realPlace(found);
    } catch {
      return undefined;
    }
  }

  async function attachmentBlocks(
    ability: "start" | "resume" | "send",
    attachments: readonly PromptAttachment[] | undefined,
  ): Promise<Array<Record<string, unknown>>> {
    requireAttachments(harness, ability, OPENCODE_ATTACHMENTS, attachments);
    return Promise.all(
      (attachments ?? []).map(async (attachment) => {
        const { source } = attachment;
        if ("artifact" in source) {
          throw unsupported(ability, "artifact attachments must be resolved to path or base64 before delivery");
        }
        if (attachment.kind === "image") {
          if ("base64" in source) return { type: "image", data: source.base64, mimeType: source.mime };
          const { base64, mime } = await readBoundedImageFile(harness, ability, source.path);
          return { type: "image", data: base64, mimeType: mime };
        }
        if ("base64" in source) {
          return {
            type: "resource",
            resource: {
              uri: `file:///${encodeURIComponent(attachment.name ?? "attachment")}`,
              mimeType: source.mime,
              blob: source.base64,
            },
          };
        }
        const path = resolve(source.path);
        const uri = pathToFileURL(path).href;
        try {
          const { data, base64, mime } = await readSafeAttachmentFile(path);
          const text = data.toString("utf8");
          const declared = Bun.file(path).type.split(";")[0];
          const binaryFile =
            mime !== undefined ||
            /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text) ||
            !Buffer.from(text).equals(data);
          return {
            type: "resource",
            resource: binaryFile
              ? { uri, mimeType: mime || declared || "application/octet-stream", blob: base64 }
              : {
                  uri,
                  mimeType: declared && declared !== "application/octet-stream" ? declared : "text/plain",
                  text,
                },
          };
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw inputFailure(harness, ability, "unsent", detail);
        }
      }),
    );
  }

  function validate(
    ability: "start" | "resume",
    plan: Pick<ResumeOptions, "tools" | "mode" | "visible" | "blocks" | "systemAppend" | "effort" | "env">,
    mode?: SessionMode,
    effort?: string,
  ): void {
    if (disposed) throw unavailable(ability, "the control side is closed");
    requireTools(harness, OPENCODE_TOOLS, plan.tools);
    requireLaunch(harness, OPENCODE_LAUNCH, { mode: mode ?? plan.mode, effort: effort ?? plan.effort });
    if (normalizeSystemAppend(plan.systemAppend) !== undefined) {
      throw unsupported(ability, "OpenCode ACP does not support native systemAppend");
    }
    if (plan.visible?.disabledTools?.length) {
      throw unsupported(ability, "OpenCode ACP cannot disable individual tools");
    }
    if (plan.blocks && Object.keys(plan.blocks).some((name) => name !== "opencode")) {
      throw unsupported(ability, "OpenCode accepts only its own options block");
    }
    const issue = sessionStorageIssueOf(boundStorage, plan.env, resolvedHome);
    if (issue !== undefined) throw unsupported(ability, issue);
  }

  async function answerPermission(session: Session, request: AgentRequest): Promise<void> {
    const { id, method } = request;
    const { wire } = session;
    if (method !== "session/request_permission") {
      wire.refuse(id, -32601, "method not supported");
      return;
    }
    if (wire.nativeId === "" || !session.active || session.closing) {
      wire.reply(id, CANCELLED_REPLY);
      return;
    }
    await session.permissions.handle(request);
  }

  function noteModel(session: Session, currentModel: string | undefined): void {
    if (!currentModel || currentModel === session.lastModel) return;
    session.lastModel = currentModel;
    const prev = remembered.get(session.wire.nativeId);
    if (prev && sessions.get(session.wire.nativeId) === session) {
      remembered.set(session.wire.nativeId, { ...prev, model: currentModel, effort: session.wire.currentEffort });
    }
    session.emit({ kind: "model", model: modelName(currentModel) });
  }

  function onUpdate(session: Session, notification: AgentNotification): void {
    const params = notification.params;
    if (!isRecord(params)) return;
    if (notification.method === "$/cancel_request" && "requestId" in params) {
      const id = params["requestId"];
      if (typeof id === "string" || typeof id === "number") session.permissions.cancel(id);
      return;
    }
    if (notification.method !== "session/update") return;
    const update = params["update"];
    const kind = isRecord(update) && typeof update["sessionUpdate"] === "string" ? update["sessionUpdate"] : undefined;

    if (kind === "config_option_update" && isRecord(update)) {
      noteModel(session, session.wire.currentModel);
    }

    if ((kind === "tool_call" || kind === "tool_call_update") && isRecord(update)) {
      const callId =
        typeof update["toolCallId"] === "string" && update["toolCallId"] !== ""
          ? update["toolCallId"]
          : undefined;
      const title =
        typeof update["title"] === "string" && update["title"].trim() !== ""
          ? update["title"].trim()
          : undefined;
      const name = typeof update["name"] === "string" && update["name"] !== "" ? update["name"] : undefined;
      const toolKind =
        typeof update["kind"] === "string" && update["kind"].trim() !== "" ? update["kind"].trim() : undefined;
      const hasInput = Object.hasOwn(update, "rawInput") || Object.hasOwn(update, "args");
      const inputFromUpdate = update["rawInput"] ?? update["args"];
      if (callId !== undefined) {
        const locations = locationsOf(update["locations"]);
        session.rememberToolCall(callId, {
          ...(title !== undefined ? { title } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(toolKind !== undefined ? { kind: toolKind } : {}),
          ...(hasInput ? { rawInput: inputFromUpdate } : {}),
          ...(locations !== undefined ? { locations } : {}),
        });
      }
      if (session.active) {
        const at = Date.now();
        const rememberedCall = callId !== undefined ? session.toolCalls.get(callId) : undefined;
        const tool = name ?? rememberedCall?.name ?? title ?? rememberedCall?.title;
        const effectiveKind = toolKind ?? rememberedCall?.kind;
        const rawInput = hasInput ? inputFromUpdate : rememberedCall?.rawInput;
        const status = typeof update["status"] === "string" ? update["status"] : undefined;
        const detail =
          kind === "tool_call"
            ? tool
              ? `OpenCode tool call: ${tool}`
              : "OpenCode tool call"
            : status
              ? `OpenCode tool call ${status}`
              : "OpenCode tool update";
        let shape = tool === undefined ? undefined : opencodeToolShape(tool, rawInput);
        if (shape !== undefined && shape.category === "other" && tool !== undefined) {
          const lowered = opencodeToolShape(tool.toLowerCase(), rawInput);
          if (lowered.category !== "other") shape = lowered;
        }
        const category =
          shape?.category !== undefined && shape.category !== "other"
            ? shape.category
            : acpToolCategory(effectiveKind) ?? shape?.category;
        if (kind === "tool_call" && tool !== undefined) {
          const input = optionalJsonOf(rawInput);
          session.emit({
            kind: "tool-call",
            at,
            ...(callId === undefined ? {} : { callId }),
            name: tool,
            category: category ?? "other",
            ...(shape?.target === undefined ? {} : { target: shape.target }),
            ...(shape?.paths === undefined ? {} : { paths: shape.paths }),
            ...(input === undefined ? {} : { input }),
            detail,
          });
        } else if (kind === "tool_call_update" && (status === "completed" || status === "failed")) {
          const content = update["content"];
          const chunks = Array.isArray(content)
            ? content.flatMap((entry) => {
                if (!isRecord(entry)) return [];
                const block = isRecord(entry["content"]) ? entry["content"] : entry;
                return block["type"] === "text" && typeof block["text"] === "string" ? [block["text"]] : [];
              })
            : [];
          const output = optionalJsonOf(
            Object.hasOwn(update, "rawOutput")
              ? update["rawOutput"]
              : Array.isArray(content) && chunks.length > 0 && chunks.length === content.length
                ? chunks.join("\n")
                : content,
          );
          session.emit({
            kind: "tool-result",
            at,
            ...(callId === undefined ? {} : { callId }),
            ...(tool === undefined ? {} : { name: tool }),
            ...(category === undefined ? {} : { category }),
            ok: status === "completed",
            ...(output === undefined ? {} : { output }),
            detail,
          });
        } else {
          session.emit({
            kind: "activity",
            at,
            detail,
            ...(tool !== undefined ? { tool } : {}),
            ...(category !== undefined ? { category } : {}),
          });
        }
      }
      return;
    }

    if (!session.active || !isRecord(update)) return;
    const at = Date.now();
    switch (kind) {
      case "agent_message_chunk":
        session.emit({ kind: "activity", at, detail: "OpenCode response" });
        break;
      case "agent_thought_chunk":
        session.emit({ kind: "activity", at, detail: "OpenCode reasoning" });
        break;
      case "usage_update":
        session.emit({ kind: "activity", at, detail: "OpenCode usage update" });
        break;
      case "plan": {
        const entries = update["entries"];
        const items = Array.isArray(entries)
          ? entries.flatMap<ChecklistItem>((entry) => {
              if (!isRecord(entry) || typeof entry["content"] !== "string") return [];
              const state =
                entry["status"] === "completed"
                  ? "done"
                  : entry["status"] === "in_progress"
                    ? "active"
                    : entry["status"] === "pending"
                      ? "pending"
                      : undefined;
              return state === undefined ? [] : [{ text: entry["content"], state }];
            })
          : [];
        if (items.length > 0) session.emit({ kind: "checklist", at, items });
        else session.emit({ kind: "activity", at, detail: "OpenCode plan update" });
        break;
      }
      default:
        session.emit({ kind: "activity", at, detail: "OpenCode session update" });
        break;
    }
  }

  function closeSession(session: Session, lost = false): Promise<void> {
    if (session.closing) return session.closing;
    session.closing = Promise.resolve().then(async () => {
      session.cancelPermissions();
      for (const turn of session.queue.splice(0)) {
        session.emit({ kind: "turn-discarded", turn: turn.number });
      }
      if (lost) await session.wire.stop();
      else await session.wire.close();
      await session.active?.done;
      session.finish();
      if (disposed || session.hub.bufferedCount === 0) {
        forgetClosed(session);
      } else {
        const timer = setTimeout(() => forgetClosed(session), CLOSED_SESSION_RETAIN_MS);
        timer.unref?.();
        closedSessionTimers.set(session, timer);
      }
    });
    return session.closing;
  }

  function forgetClosed(session: Session): void {
    const timer = closedSessionTimers.get(session);
    if (timer !== undefined) {
      clearTimeout(timer);
      closedSessionTimers.delete(session);
    }
    if (sessions.get(session.wire.nativeId) === session) sessions.delete(session.wire.nativeId);
  }

  async function open(
    ability: "start" | "resume",
    cwd: string,
    mode: OpenCodeMode,
    plan: Pick<ResumeOptions, "env" | "box" | "posture" | "servers" | "reverse">,
    model?: string,
    effort?: string,
    native?: string,
  ): Promise<Session> {
    const opening = (async () => {
      let session: Session | undefined;
      try {
        const baseEnv: Record<string, string> = {
          ...options.env,
          ...boundStorage,
          ...plan.env,
          ...installationEnvOf(explicitHome),
          OPENCODE_PERMISSION: opencodePermissionEnv(mode),
        };
        let launchEnv: Readonly<Record<string, string>> = baseEnv;
        if (plan.box !== undefined) {
          const boxed = boxedEnvironment(plan.box, baseEnv, cwd);
          if (boxed.missing.length > 0) {
            throw unsupported(
              ability,
              `the box lacks writable OpenCode paths: ${boxed.missing.join(", ")}`,
            );
          }
          launchEnv = { ...baseEnv, ...boxed.env };
        }
        const wire = await openOpenCode({
          harness,
          binary,
          args: baseArgs,
          cwd,
          mode,
          env: launchEnv,
          box: plan.box,
          posture: plan.posture,
          callTimeoutMs: options.callTimeoutMs,
          stopGraceMs: options.stopGraceMs ?? SESSION_STOP_GRACE_MS,
          closeTimeoutMs: options.callTimeoutMs ?? SESSION_CLOSE_TIMEOUT_MS,
          onRequest: (request) => {
            if (session) void answerPermission(session, request);
          },
          onUpdate: (notification) => {
            if (session) onUpdate(session, notification);
          },
          onEnd: () => {
            if (session) void closeSession(session, true);
          },
        });
        session = new Session(wire, mode, harness, fallbackPolicy, plan.reverse);
        if (disposed) throw unavailable(ability, "the control side is closed");
        await wire.initialize();
        await wire.open({ model, effort, servers: plan.servers }, native);
        if (disposed || wire.ended) {
          throw unavailable(ability, "the ACP connection closed during setup");
        }
        const previous = sessions.get(wire.nativeId);
        if (previous && !previous.ended) {
          throw unavailable(ability, "OpenCode returned an already active session ID");
        }
        session.lastModel = wire.currentModel;
        sessions.set(wire.nativeId, session);
        remembered.set(wire.nativeId, {
          cwd,
          mode,
          ...(wire.currentModel !== undefined
            ? { model: wire.currentModel }
            : model !== undefined
              ? { model }
              : {}),
          ...(wire.currentEffort !== undefined
            ? { effort: wire.currentEffort }
            : effort !== undefined
              ? { effort }
              : {}),
        });
        if (session.lastModel) session.emit({ kind: "model", model: modelName(session.lastModel) });
        return session;
      } catch (error) {
        if (session) await closeSession(session);
        if (error instanceof OpenCodeRequestFailed) {
          throw inputFailure(
            harness,
            ability,
            "unsent",
            error.message,
            error.stderr === undefined ? {} : { stderr: error.stderr },
          );
        }
        if (
          error instanceof BoxRefused ||
          error instanceof SandboxUnavailable ||
          error instanceof Unavailable ||
          error instanceof Unsupported
        ) {
          throw error;
        }
        throw unavailable(ability, error instanceof Error ? error.message : "could not start OpenCode ACP");
      }
    })();
    launching.add(opening);
    try {
      return await opening;
    } finally {
      launching.delete(opening);
    }
  }

  function run(session: Session, turn: Turn): Promise<void> {
    session.active = turn;
    session.toolCalls.clear();
    session.emit({ kind: "turn-started", turn: turn.number, at: Date.now() });
    let confirm!: () => void;
    const written = new Promise<void>((complete) => {
      confirm = complete;
    });
    const result = session.wire.prompt(turn.blocks, confirm, options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS);
    turn.done = result.then(({ outcome, stopReason, text, usage }) => {
      const lost = !outcome.ok && outcome.code === undefined && outcome.dispatch !== "unsent";
      if (lost) void closeSession(session, true);
      const completed = outcome.ok && stopReason === "end_turn";
      const turnOutcome = completed
        ? "completed"
        : lost && !outcome.ok && outcome.dispatch === "uncertain"
          ? "unknown"
          : "failed";
      session.cancelPermissions();
      session.toolCalls.clear();
      const stderr = completed ? "" : session.wire.stderr;
      const diagnostic = outcome.ok
        ? stopReason === "cancelled"
          ? "OpenCode cancelled the turn"
          : `OpenCode stopped the turn: ${stopReason ?? "unknown"}`
        : outcome.error;
      const failed =
        turnOutcome === "failed" ? opencodeTurnFailure(outcome, stopReason, stderr || undefined) : undefined;
      // Only an answer naming a terminal stop reason settles the turn as failed: a bare error
      // answer, an unrecognized stop reason, a timeout or a lost connection settle nothing.
      const failure =
        failed === undefined || !outcome.ok || !acpSettledStopReason(stopReason) ? failed : deliveredFailure(failed);
      session.emit({
        kind: "turn-ended",
        turn: turn.number,
        at: Date.now(),
        outcome: turnOutcome,
        ...(usage === undefined ? {} : { usage }),
        ...(text || completed ? { answer: text } : {}),
        ...(completed ? {} : { diagnostic }),
        ...(stderr ? { stderr } : {}),
        ...(failure === undefined ? {} : { failure }),
      });
      session.active = undefined;
      const next = session.closing ? undefined : session.queue.shift();
      if (next) void run(session, next).catch(() => undefined);
      return outcome.ok && stopReason === "cancelled";
    });
    return beforeDeadline(
      Promise.race([
        written,
        result.then(({ outcome }) => {
          if (!outcome.ok) {
            throw inputFailure(harness, "send", outcome.dispatch, outcome.error, {
              stderr: session.wire.stderr || undefined,
            });
          }
        }),
      ]),
      options.callTimeoutMs ?? PROMPT_WRITE_CONFIRM_MS,
      () => {
        void closeSession(session, true);
        throw inputFailure(harness, "send", "uncertain", "OpenCode did not confirm the prompt write", {
          stderr: session.wire.stderr || undefined,
        });
      },
    );
  }

  async function deliver(session: Session, blocks: readonly Record<string, unknown>[]): Promise<DeliveryReceipt> {
    if (session.closing || session.wire.ended) {
      throw new InputNotSent(harness, "send", "the ACP connection is closed");
    }
    const turn: Turn = { number: ++session.lastTurn, blocks };
    const at = Date.now();
    if (session.active) {
      session.queue.push(turn);
      return { status: "queued", turn: turn.number, at };
    }
    await run(session, turn);
    return { status: "started", turn: turn.number, at };
  }

  async function closeById(id: SessionId): Promise<void> {
    if (id.harness !== harness) return;
    await resuming.get(id.native)?.catch(() => undefined);
    const session = sessions.get(id.native);
    if (session) {
      await closeSession(session);
      forgetClosed(session);
    }
  }

  async function listModels(): Promise<readonly HarnessModel[]> {
    if (disposed) throw unavailable("listModels", "the control side is closed");
    for (const { wire, closing } of sessions.values()) {
      if (wire.ended || closing || wire.availableModels.size === 0) continue;
      return [...wire.availableModels].map(([id, name]) => catalogModel(id, name));
    }
    if (cachedModels && Date.now() - cachedModels.at < MODEL_CACHE_MS) return cachedModels.models;
    catalogRequest ??= runFile(binary, ["models"], {
      env: { ...process.env, ...options.env, ...installationEnvOf(explicitHome) },
      timeout: MODEL_LIST_TIMEOUT_MS,
      killSignal: "SIGKILL",
    })
      .then(
        ({ stdout }) => {
          const models = stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.includes("/") && !line.startsWith("{"))
            .map((id) => catalogModel(id));
          if (models.length > 0) cachedModels = { at: Date.now(), models };
          return models;
        },
        () => {
          throw unavailable("listModels", "opencode models failed");
        },
      )
      .finally(() => {
        catalogRequest = undefined;
      });
    return catalogRequest;
  }

  return {
    contextChannels: { turnContext: true, emptyStart: true },
    listModels,

    async start(plan: StartOptions) {
      const mode = modeOf(plan.mode, options.mode, OPENCODE_LAUNCH) as OpenCodeMode;
      const effort = plan.effort ?? options.effort;
      validate("start", plan, mode, effort);
      const attachments = await attachmentBlocks("start", plan.prompt.attachments);
      if (disposed) throw unavailable("start", "the control side is closed");
      const cwd = realPlace(plan.cwd ?? process.cwd());
      const session = await open("start", cwd, mode, plan, plan.model ?? options.model, effort);
      const id = sessionId(harness, session.wire.nativeId);
      try {
        await plan.named?.(id);
        const hasPrompt = plan.prompt.sections.some(({ text }) => text.trim() !== "") || attachments.length > 0;
        const first = hasPrompt ? await deliver(session, promptBlocksOf(plan.prompt.sections, attachments)) : undefined;
        return { session: id, mode, ...(first ? { first } : {}) };
      } catch (error) {
        await closeSession(session);
        forgetClosed(session);
        throw error;
      }
    },

    async resume(id, plan = {}) {
      if (id.harness !== harness) throw unavailable("resume", "the session belongs to another harness");
      validate("resume", plan, plan.mode, plan.effort);
      const attachments = await attachmentBlocks("resume", plan.prompt?.attachments);
      while (resuming.has(id.native)) await resuming.get(id.native)?.catch(() => undefined);
      if (disposed) throw unavailable("resume", "the control side is closed");
      const work = (async () => {
        let session = sessions.get(id.native);
        if (session?.closing) await session.closing;
        if (session && !session.ended) {
          if (plan.box) throw unsupported("resume", LIVE_PROCESS_REFUSAL);
          if (plan.reverse) session.permissions.setReverse(plan.reverse);
        } else {
          const former = remembered.get(id.native);
          const cwd = realPlace(
            plan.cwd ?? former?.cwd ?? persistedCwdOf(id.native) ?? plan.box?.spec.cwd ?? process.cwd(),
          );
          if (former && cwd !== former.cwd) {
            throw unavailable("resume", "OpenCode requires the original working directory");
          }
          const mode = (plan.mode ?? former?.mode ?? modeOf(undefined, options.mode, OPENCODE_LAUNCH)) as OpenCodeMode;
          const switchingModel = plan.model !== undefined && plan.model !== former?.model;
          const effort = plan.effort ?? (switchingModel ? undefined : former?.effort) ?? options.effort;
          requireLaunch(harness, OPENCODE_LAUNCH, { mode, effort });
          session = await open(
            "resume",
            cwd,
            mode,
            plan,
            plan.model ?? former?.model ?? options.model,
            effort,
            id.native,
          );
        }
        const sections = plan.prompt?.sections ?? [];
        if (sections.some(({ text }) => text.trim() !== "") || attachments.length > 0) {
          await deliver(session, promptBlocksOf(sections, attachments));
        }
      })();
      resuming.set(id.native, work);
      try {
        await work;
      } finally {
        resuming.delete(id.native);
      }
    },

    async send(id, message, plan) {
      if (plan?.into === "turn") {
        throw unsupported("send", "OpenCode ACP cannot insert a prompt into a running turn");
      }
      const session = id.harness === harness ? sessions.get(id.native) : undefined;
      if (!session) throw new InputNotSent(harness, "send", "there is no live OpenCode session");
      const attachments = await attachmentBlocks("send", plan?.attachments);
      return deliver(session, promptBlocksOf([{ text: message }], attachments));
    },

    async interrupt(id) {
      const session = id.harness === harness ? sessions.get(id.native) : undefined;
      const turn = session?.active;
      if (!session || session.closing || !turn?.done) {
        throw unavailable("interrupt", "there is no running turn");
      }
      if (!turn.cancelling) {
        turn.cancelling = true;
        session.wire.cancel();
        session.cancelPermissions();
      }
      const cancelled = await beforeDeadline(turn.done, options.cancelGraceMs ?? CANCEL_GRACE_MS, () => {
        void closeSession(session, true);
        return false;
      });
      if (!cancelled) throw unavailable("interrupt", "OpenCode did not confirm the cancel");
    },

    async ask() {
      throw unsupported(
        "ask",
        "OpenCode ACP has no native structured output: niwa asks an OpenCode session through a request, which the session answers with niwa's `submit-answer` action",
      );
    },

    async *life(id) {
      const session = id.harness === harness ? sessions.get(id.native) : undefined;
      if (!session) throw unavailable("life", "there is no OpenCode session");
      try {
        yield* session.hub.stream();
      } finally {
        if (session.ended) forgetClosed(session);
      }
    },

    async state(id) {
      const session = id.harness === harness ? sessions.get(id.native) : undefined;
      if (!session || session.closing || session.wire.ended) return "unknown";
      return session.active ? "running" : "idle";
    },

    close: closeById,
    stop: closeById,

    async dispose() {
      disposed = true;
      for (const timer of closedSessionTimers.values()) clearTimeout(timer);
      closedSessionTimers.clear();
      await Promise.allSettled(launching);
      await Promise.all([...sessions.values()].map((session) => closeSession(session)));
      sessions.clear();
      remembered.clear();
    },
  };
}
