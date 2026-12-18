/**
 * The control side of Grok Build (`grok agent --no-leader stdio`).
 *
 * Drives Grok Build over native Agent Client Protocol v1:
 * - `start` (`session/new` with `_meta.{yoloMode, autoMode, modelId, reasoningEffort, rules}`)
 * - `resume` (warm reattach or cold `session/resume` with `ResumeOptions.effort`, `model`, `mode`)
 * - `send` (queued behind active turns)
 * - `interrupt` (`session/cancel`)
 * - `ask` (native structured output via `session/prompt` `_meta.outputSchema` + `_meta.structuredOutput`)
 * - `life` (activity, model, compacted, turn-started, turn-ended with `TurnUsage` & `TurnFailure`)
 * - `state`, `close`, `stop`, `dispose`
 */

import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

import { AcpPermissionBridge, acpSettledStopReason, acpToolCategory } from "@niwa-labs/acp";
import type { AcpToolCallInfo, AgentNotification, AgentRequest } from "@niwa-labs/acp";
import { optionalJsonOf, timestamp } from "@niwa-labs/core";
import {
  AskAnswerValidationError,
  DEFAULT_TURN_TIMEOUT_MS,
  InputNotSent,
  LifeEventHub,
  SystemAppendStore,
  Unavailable,
  Unsupported,
  deliveredFailure,
  inputFailure,
  modeOf,
  modelName,
  normalizeSystemAppend,
  readBoundedImageFile,
  requireAttachments,
  requireLaunch,
  requireTools,
  sessionId,
} from "@niwa-labs/harness";
import type {
  AskAnswer,
  AskOptions,
  AttachmentCapabilities,
  DeliveryReceipt,
  Harness,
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
import { LIVE_PROCESS_REFUSAL, realPlace } from "@niwa-labs/sandbox";

import { grokTurnFailure } from "./failure.ts";
import { CANCELLED, permissionAsk } from "./permission.ts";
import type { GrokPermissionPolicy } from "./permission.ts";
import { GROK_BIN_ENV, GROK_HOME_ENV, grokHome } from "./profile.ts";
import {
  GROK_ACP_ARGS,
  GrokRequestFailed,
  failureText,
  modelOptionOf,
  openGrok,
  rejectionText,
  unwrapNotificationParams,
} from "./protocol.ts";
import type { GrokConnection, GrokTurnOutcome } from "./protocol.ts";
import { grokToolShape } from "./tools.ts";
import {
  CANCEL_GRACE_MS,
  MODEL_CACHE_MS,
  MODEL_LIST_TIMEOUT_MS,
  PROMPT_WRITE_CONFIRM_MS,
  SESSION_CLOSE_TIMEOUT_MS,
  SESSION_STOP_GRACE_MS,
} from "./timeouts.ts";

/** The working modes Grok Build supports (`ask`, `auto`, `full`). */
export const GROK_MODES = ["ask", "auto", "full"] as const;

/**
 * Reasoning effort levels Grok Build models may advertise via ACP `thought_level`
 * (`reasoning_effort`). Each model validates the chosen level against its advertised list
 * (`grok-4.6` advertises `low`, `medium`, `high`, `xhigh`; `grok-4.5` advertises `low`, `medium`, `high`).
 */
export const GROK_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"] as const;

export const GROK_LAUNCH: LaunchCapabilities = {
  model: true,
  effort: [...GROK_EFFORTS],
  modes: [...GROK_MODES],
};

/**
 * Tool restriction modes Grok ACP can enforce fail-closed: none.
 *
 * `grok agent stdio` does not accept `--tools`/`--disallowed-tools` flags, and `xai-grok-agent`'s
 * allowlist matcher restores the full toolset on unknown names. Therefore `niwa-only` and
 * `{ allow }` are refused with `Unsupported` before launch.
 */
export const GROK_TOOLS = { niwaOnly: false, allow: false };

/** Multimodal prompt/send attachments Grok ACP supports (`image` via ACP `ImageContent` blocks). */
export const GROK_ATTACHMENTS: AttachmentCapabilities = { image: true, file: false };

const runFile = promisify(execFile);
const CANCELLED_REPLY = { outcome: CANCELLED };
const MAX_TRACKED_TOOL_CALLS = 256;
const CLOSED_SESSION_RETAIN_MS = 5_000;

const DATA_KEYWORDS = new Set(["enum", "const", "default", "examples"]);
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);

export interface GrokControlOptions {
  readonly program?: readonly string[];
  readonly binary?: string;
  readonly effort?: string;
  readonly mode?: SessionMode;
  readonly permissions?: GrokPermissionPolicy;
  readonly env?: Readonly<Record<string, string>>;
  readonly callTimeoutMs?: number;
  readonly turnTimeoutMs?: number;
  readonly cancelGraceMs?: number;
  readonly stopGraceMs?: number;
}

export type GrokSessionControl = SessionControl & {
  listModels(): Promise<readonly HarnessModel[]>;
  close(id: SessionId): Promise<void>;
  stop(id: SessionId): Promise<void>;
  dispose(): Promise<void>;
};

interface Turn {
  readonly number: number;
  readonly text: string;
  readonly attachments?: readonly Record<string, unknown>[];
  readonly outputSchema?: Record<string, unknown>;
  readonly onResult?: (result: GrokTurnOutcome) => void;
  done?: Promise<boolean>;
}

interface RememberedSession {
  readonly cwd: string;
  readonly mode: SessionMode;
  readonly model?: string;
  readonly effort?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

function locationsOf(raw: unknown): ReadonlyArray<{ readonly path: string }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed = raw.flatMap((entry) =>
    isRecord(entry) && typeof entry["path"] === "string" ? [{ path: entry["path"] }] : [],
  );
  return parsed.length > 0 ? parsed : undefined;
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
    readonly wire: GrokConnection,
    readonly mode: SessionMode,
    harness: Harness["id"],
    fallbackPolicy: GrokPermissionPolicy,
    reverse?: ReverseHandler,
  ) {
    this.permissions = new AcpPermissionBridge({
      reverse,
      policy: (request) => {
        const wanted = fallbackPolicy === "allow" ? "allow_once" : "reject_once";
        const match = request.options.find((option) => option.kind === wanted);
        return match === undefined
          ? { behavior: "deny", optionId: "__none__" }
          : { behavior: fallbackPolicy, optionId: match.optionId };
      },
      sessionId: () => (wire.nativeId === "" ? undefined : sessionId(harness, wire.nativeId)),
      expectedSessionId: () => (wire.nativeId === "" ? undefined : wire.nativeId),
      reply: (id, result) => wire.reply(id, result),
      enrich: (callId) => this.toolCalls.get(callId),
      buildAsk: permissionAsk,
    });
  }

  rememberToolCall(id: string, meta: AcpToolCallInfo): void {
    const previous = this.toolCalls.get(id);
    this.toolCalls.set(id, {
      ...(previous?.title !== undefined ? { title: previous.title } : {}),
      ...(previous?.name !== undefined ? { name: previous.name } : {}),
      ...(previous?.kind !== undefined ? { kind: previous.kind } : {}),
      ...(previous?.rawInput !== undefined ? { rawInput: previous.rawInput } : {}),
      ...(previous?.locations !== undefined ? { locations: previous.locations } : {}),
      ...(meta.title !== undefined ? { title: meta.title } : {}),
      ...(meta.name !== undefined ? { name: meta.name } : {}),
      ...(meta.kind !== undefined ? { kind: meta.kind } : {}),
      ...(meta.rawInput !== undefined ? { rawInput: meta.rawInput } : {}),
      ...(meta.locations !== undefined ? { locations: meta.locations } : {}),
    });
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
      if (typeof timer.unref === "function") timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Parse `grok models` output (lines like `* grok-4.6 (default)` and `- grok-4.5`) into `HarnessModel[]`.
 * When `configuredDefault` is provided, it takes precedence for `default: true` over the CLI's default marker.
 */
export function parseGrokModelsOutput(stdout: string, configuredDefault?: string): HarnessModel[] {
  let cliDefault: string | undefined;
  const ids: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;
    const defaultHeader = /^Default model:\s*(\S+)/i.exec(line);
    if (defaultHeader?.[1] !== undefined) {
      cliDefault = defaultHeader[1].trim();
      continue;
    }
    const item = /^([*-])\s+(\S+)(?:\s+\((default)\))?\s*$/i.exec(line);
    if (item?.[2] === undefined) continue;
    const marker = item[1];
    const id = item[2].trim();
    const hasDefaultTag = item[3] !== undefined;
    if (marker === "*" || hasDefaultTag) {
      cliDefault = id;
    }
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }

  const trimmedConfigured = configuredDefault?.trim();
  const effectiveDefault =
    trimmedConfigured !== undefined && trimmedConfigured !== ""
      ? trimmedConfigured
      : cliDefault;

  return ids.map((id) => ({
    id,
    provider: "xai",
    ...(effectiveDefault !== undefined && id === effectiveDefault ? { default: true } : {}),
  }));
}

/** Resolve the command vector used to spawn Grok Build's stdio ACP server. */
export function grokProgram(
  instance: Pick<Harness, "binary">,
  options?: GrokControlOptions,
): [string, ...string[]] {
  const binary =
    options?.binary ?? instance.binary?.path ?? (process.env[GROK_BIN_ENV]?.trim() || "grok");
  const [program = binary, ...args] = options?.program ?? [binary, ...GROK_ACP_ARGS];
  return [program, ...args];
}

/** Normalize a Zod schema into a JSON Schema object suitable for Grok `_meta.outputSchema`. */
export function grokOutputSchema(
  schema: z.ZodType,
): { readonly outputSchema: Record<string, unknown>; readonly wrapped: boolean } {
  const raw = z.toJSONSchema(schema, { io: "output" });
  const cleaned = normalizeJsonSchema(raw);
  if (isRecord(cleaned) && cleaned["type"] === "object") {
    return { outputSchema: cleaned, wrapped: false };
  }
  return {
    outputSchema: {
      type: "object",
      properties: { value: cleaned },
      required: ["value"],
      additionalProperties: false,
    },
    wrapped: true,
  };
}

function normalizeJsonSchema(node: unknown, names = false): unknown {
  if (Array.isArray(node)) return node.map((item) => normalizeJsonSchema(item));
  if (!isRecord(node)) return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (!names && key === "$schema") continue;
    out[key] =
      !names && DATA_KEYWORDS.has(key)
        ? value
        : normalizeJsonSchema(value, !names && SCHEMA_MAPS.has(key));
  }
  if (!names && out["type"] === "object") {
    const extra = out["additionalProperties"];
    if (extra === undefined || extra === true || (isRecord(extra) && Object.keys(extra).length === 0)) {
      out["additionalProperties"] = false;
    }
  }
  return out;
}

/** Parse a JSON value from model answer text (tolerating fenced ```json blocks). */
export function parseAnswerJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
    if (fenced?.[1] !== undefined) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

function isSafeSessionSegment(native: string): boolean {
  return (
    native !== "" &&
    native !== "." &&
    native !== ".." &&
    !native.includes("/") &&
    !native.includes("\\") &&
    !native.includes("\0")
  );
}

/** Find a session's persisted cwd from `$GROK_HOME/sessions/<cwd>/<native>/summary.json` if remembered state is absent. */
function findPersistedCwd(home: string, native: string): string | undefined {
  if (!isSafeSessionSegment(native)) return undefined;
  const root = join(home, "sessions");
  if (!existsSync(root)) return undefined;
  try {
    for (const cwdDir of readdirSync(root, { withFileTypes: true })) {
      if (!cwdDir.isDirectory()) continue;
      const cwdPath = join(root, cwdDir.name);
      let sessionDirs;
      try {
        sessionDirs = readdirSync(cwdPath, { withFileTypes: true });
      } catch {
        continue;
      }
      const matched = sessionDirs.find((entry) => entry.isDirectory() && entry.name === native);
      if (matched === undefined) continue;
      const summaryPath = join(cwdPath, matched.name, "summary.json");
      if (!existsSync(summaryPath)) continue;
      try {
        const decoded = decodeURIComponent(cwdDir.name);
        return realPlace(decoded);
      } catch {
        return realPlace(cwdDir.name);
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function grokControl(
  instance: Pick<Harness, "id" | "home" | "binary" | "model" | "effort">,
  options: GrokControlOptions = {},
): GrokSessionControl {
  const harness = instance.id;
  const home = grokHome(instance.home);
  const [binary, ...args] = grokProgram(instance, options);
  const fallbackPolicy: GrokPermissionPolicy = options.permissions ?? "deny";
  const transportOptions = {
    harness,
    binary,
    args,
    home,
    env: options.env,
    callTimeoutMs: options.callTimeoutMs,
    stopGraceMs: options.stopGraceMs ?? SESSION_STOP_GRACE_MS,
    closeTimeoutMs: options.callTimeoutMs ?? SESSION_CLOSE_TIMEOUT_MS,
  };

  const sessions = new Map<string, Session>();
  const closedSessionTimers = new Map<Session, ReturnType<typeof setTimeout>>();
  const remembered = new Map<string, RememberedSession>();
  const systemAppends = new SystemAppendStore();
  let cachedModels: { at: number; models: readonly HarnessModel[] } | undefined;
  let catalogRequest: Promise<readonly HarnessModel[]> | undefined;
  const launching = new Set<Promise<Session>>();
  const resuming = new Map<string, Promise<void>>();
  let disposed = false;

  const unavailable = (ability: string, detail: string) =>
    new Unavailable(harness, "control", ability, detail);
  const unsupported = (ability: string, detail: string) =>
    new Unsupported(harness, "control", ability, detail);

  async function resolveImageAttachments(
    ability: "start" | "resume" | "send",
    attachments: readonly PromptAttachment[] | undefined,
  ): Promise<Array<Record<string, unknown>>> {
    requireAttachments(harness, ability, GROK_ATTACHMENTS, attachments);
    if (attachments === undefined || attachments.length === 0) return [];
    const blocks: Array<Record<string, unknown>> = [];
    for (const attachment of attachments) {
      const { source } = attachment;
      if ("base64" in source) {
        blocks.push({ type: "image", data: source.base64, mimeType: source.mime });
        continue;
      }
      if ("path" in source) {
        const { base64, mime } = await readBoundedImageFile(harness, ability, source.path);
        blocks.push({ type: "image", data: base64, mimeType: mime });
        continue;
      }
      throw unsupported(ability, "artifact attachment sources are not supported directly by Grok");
    }
    return blocks;
  }

  function validate(
    ability: "start" | "resume",
    plan: Pick<ResumeOptions, "tools" | "mode" | "visible" | "blocks" | "systemAppend" | "effort">,
    effort?: string,
  ): void {
    if (disposed) throw unavailable(ability, "the control side is closed");
    requireTools(harness, GROK_TOOLS, plan.tools);
    requireLaunch(harness, GROK_LAUNCH, { mode: plan.mode, effort: effort ?? plan.effort });
    if (plan.visible?.disabledTools?.length) {
      throw unsupported(ability, "Grok cannot disable individual tools");
    }
    if (plan.blocks && Object.keys(plan.blocks).some((name) => name !== "grok")) {
      throw unsupported(ability, "Grok accepts only its own options block");
    }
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
    if (prev) remembered.set(session.wire.nativeId, { ...prev, model: currentModel });
    session.emit({ kind: "model", model: modelName(currentModel) });
  }

  function onUpdate(session: Session, notification: AgentNotification): void {
    const rawParams = notification.params;
    if (notification.method === "$/cancel_request" && isRecord(rawParams) && "requestId" in rawParams) {
      const id = rawParams["requestId"];
      if (typeof id === "string" || typeof id === "number") session.permissions.cancel(id);
      return;
    }

    const params = unwrapNotificationParams(rawParams);
    if (!params) return;

    if (
      notification.method === "_x.ai/session_notification" ||
      notification.method === "_x.ai/session/update"
    ) {
      const update = params["update"];
      if (!isRecord(update)) return;
      const kind = typeof update["sessionUpdate"] === "string" ? update["sessionUpdate"] : undefined;
      if (kind === "auto_compact_completed") {
        const summary =
          typeof update["summary_preview"] === "string" && update["summary_preview"].trim() !== ""
            ? update["summary_preview"]
            : undefined;
        const tokensBefore = nonNegativeInt(update["tokens_before"]);
        const tokensAfter = nonNegativeInt(update["tokens_after"]);
        session.emit({
          kind: "compaction",
          at: Date.now(),
          trigger: "auto",
          ...(summary === undefined ? {} : { summary }),
          ...(tokensBefore === undefined ? {} : { tokensBefore }),
          ...(tokensAfter === undefined ? {} : { tokensAfter }),
        });
        return;
      }
      if (session.active && kind !== undefined) {
        session.emit({ kind: "activity", at: Date.now(), detail: `Grok ${kind}` });
      }
      return;
    }

    if (notification.method !== "session/update") return;
    const update = params["update"];
    const kind = isRecord(update) && typeof update["sessionUpdate"] === "string" ? update["sessionUpdate"] : undefined;

    if (kind === "config_option_update" && isRecord(update)) {
      noteModel(session, modelOptionOf(update["configOptions"])?.currentValue);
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
      const toolKind =
        typeof update["kind"] === "string" && update["kind"].trim() !== ""
          ? update["kind"].trim()
          : undefined;
      if (callId !== undefined) {
        const locations = locationsOf(update["locations"]);
        session.rememberToolCall(callId, {
          ...(title !== undefined ? { title, name: title } : {}),
          ...(toolKind !== undefined ? { kind: toolKind } : {}),
          ...(Object.hasOwn(update, "rawInput") ? { rawInput: update["rawInput"] } : {}),
          ...(locations !== undefined ? { locations } : {}),
        });
      }
      if (session.active) {
        const at = Date.now();
        const rememberedCall = callId !== undefined ? session.toolCalls.get(callId) : undefined;
        const tool = title ?? rememberedCall?.title;
        const effectiveKind = toolKind ?? rememberedCall?.kind;
        const rawInput = Object.hasOwn(update, "rawInput") ? update["rawInput"] : rememberedCall?.rawInput;
        const status = typeof update["status"] === "string" ? update["status"] : undefined;
        const detail =
          kind === "tool_call"
            ? tool
              ? `Grok tool call: ${tool}`
              : "Grok tool call"
            : status
              ? `Grok tool call ${status}`
              : "Grok tool update";
        let shape = tool === undefined ? undefined : grokToolShape(tool, rawInput);
        if (shape !== undefined && shape.category === "other" && tool !== undefined) {
          const lowered = grokToolShape(tool.toLowerCase(), rawInput);
          if (lowered.category !== "other") shape = lowered;
        }
        const category = shape?.category !== undefined && shape.category !== "other"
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
          const output = Object.hasOwn(update, "rawOutput") ? optionalJsonOf(update["rawOutput"]) : undefined;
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

    if (session.active) {
      const detail =
        kind === "agent_thought_chunk"
          ? "Grok reasoning"
          : kind === "agent_message_chunk"
            ? "Grok response"
            : kind === "usage_update"
              ? "Grok usage update"
              : "Grok session update";
      session.emit({ kind: "activity", at: Date.now(), detail });
    }
  }

  function closeSession(session: Session, lost = false): Promise<void> {
    if (session.closing) return session.closing;
    session.closing = Promise.resolve().then(async () => {
      session.cancelPermissions();
      for (const turn of session.queue.splice(0)) {
        turn.onResult?.({
          outcome: { ok: false, dispatch: "unsent", error: "the session was closed before the turn started" },
          text: "",
        });
        session.emit({ kind: "turn-discarded", turn: turn.number });
      }
      if (lost) await session.wire.stop();
      else await session.wire.close();
      await session.active?.done;
      session.finish();
      if (session.hub.bufferedCount === 0) {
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
    mode: SessionMode,
    plan: Pick<ResumeOptions, "env" | "box" | "posture" | "servers" | "reverse" | "systemAppend">,
    model?: string,
    effort?: string,
    native?: string,
  ): Promise<Session> {
    const opening = (async () => {
      let session: Session | undefined;
      try {
        const wire = await openGrok({
          ...transportOptions,
          cwd,
          sessionEnv: plan.env,
          box: plan.box,
          posture: plan.posture,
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
        await wire.initialize();
        if (native === undefined) {
          const systemAppend = normalizeSystemAppend(plan.systemAppend);
          await wire.create({
            mode,
            model,
            effort,
            ...(systemAppend === undefined ? {} : { systemAppend }),
            servers: plan.servers,
          });
          systemAppends.remember(wire.nativeId, systemAppend);
        } else {
          await wire.resume(native, {
            mode,
            effort,
            servers: plan.servers,
          });
        }
        const runningModel = await wire.setModel(model);
        const runningEffort = await wire.setEffort(effort);
        if (disposed || wire.ended) {
          throw unavailable(ability, "the ACP connection closed during setup");
        }
        const previous = sessions.get(wire.nativeId);
        if (previous && !previous.ended) {
          throw unavailable(ability, "Grok returned an already active session ID");
        }
        session.lastModel = runningModel;
        sessions.set(wire.nativeId, session);
        remembered.set(wire.nativeId, {
          cwd,
          mode,
          ...(runningModel === undefined ? {} : { model: runningModel }),
          ...(runningEffort === undefined ? {} : { effort: runningEffort }),
        });
        if (runningModel) session.emit({ kind: "model", model: modelName(runningModel) });
        return session;
      } catch (error) {
        if (session) await closeSession(session);
        if (error instanceof GrokRequestFailed) {
          throw inputFailure(
            harness,
            ability,
            "unsent",
            error.message,
            error.stderr === undefined ? {} : { stderr: error.stderr },
          );
        }
        if (error instanceof Unavailable) throw error;
        throw unavailable(
          ability,
          error instanceof Error ? error.message : "could not start Grok ACP",
        );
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
    let take!: () => void;
    const written = new Promise<void>((confirm) => {
      take = confirm;
    });
    const result = session.wire.prompt(turn.text, {
      ...(turn.attachments === undefined || turn.attachments.length === 0 ? {} : { attachments: turn.attachments }),
      onWritten: take,
      timeoutMs: options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
      ...(turn.outputSchema === undefined ? {} : { outputSchema: turn.outputSchema }),
    });
    turn.done = result.then((turnResult) => {
      const { outcome, stopReason, text, usage, model } = turnResult;
      const lost = !outcome.ok && outcome.code === undefined;
      if (lost) void closeSession(session, true);
      if (model) noteModel(session, model);
      const completed = outcome.ok && stopReason === "end_turn";
      const diagnostic = outcome.ok
        ? stopReason === "cancelled"
          ? "Grok cancelled the turn"
          : `Grok stopped the turn: ${stopReason ?? "unknown"}`
        : outcome.code !== undefined
          ? rejectionText("the prompt", outcome.code, {
              error: outcome.error,
              data: outcome.data,
              stderr: session.wire.stderr,
            })
          : failureText(
              outcome.timedOut
                ? "Grok did not finish the turn in time"
                : "The ACP connection closed during prompt delivery",
              { error: outcome.error, stderr: session.wire.stderr },
            );
      session.cancelPermissions();
      session.toolCalls.clear();
      const turnOutcome = completed
        ? "completed"
        : lost && !outcome.ok && outcome.dispatch === "uncertain"
          ? "unknown"
          : "failed";
      const failed =
        turnOutcome === "failed"
          ? grokTurnFailure(outcome, stopReason, session.wire.stderr)
          : undefined;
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
        ...(completed
          ? {}
          : { diagnostic, ...(session.wire.stderr ? { stderr: session.wire.stderr } : {}) }),
        ...(failure === undefined ? {} : { failure }),
      });
      turn.onResult?.(turnResult);
      session.active = undefined;
      const next = session.closing ? undefined : session.queue.shift();
      if (next) void run(session, next).catch(() => undefined);
      return outcome.ok && stopReason === "cancelled";
    });
    return beforeDeadline(
      Promise.race([written, result.then(confirmDelivery)]),
      options.callTimeoutMs ?? PROMPT_WRITE_CONFIRM_MS,
      () => {
        void closeSession(session, true);
        throw inputFailure(harness, "send", "uncertain", "Grok did not confirm the prompt write");
      },
    );
  }

  function confirmDelivery(result: GrokTurnOutcome): void {
    if (result.outcome.ok) return;
    const { code, dispatch, error, data } = result.outcome;
    throw inputFailure(
      harness,
      "send",
      dispatch,
      code === undefined ? "the prompt write was not confirmed" : rejectionText("the prompt", code, { error, data }),
    );
  }

  async function deliver(
    session: Session,
    text: string,
    extra: Pick<Turn, "attachments" | "outputSchema" | "onResult"> = {},
  ): Promise<DeliveryReceipt> {
    if (session.closing || session.wire.ended) {
      throw new InputNotSent(harness, "send", "the ACP connection is closed");
    }
    const turn: Turn = { number: ++session.lastTurn, text, ...extra };
    const at = Date.now();
    if (session.active) {
      session.queue.push(turn);
      return { status: "queued", turn: turn.number, at };
    }
    await run(session, turn);
    return { status: "started", turn: turn.number, at };
  }

  async function closeById(id: SessionId): Promise<void> {
    await resuming.get(id.native)?.catch(() => undefined);
    const session = sessions.get(id.native);
    if (session) {
      await closeSession(session);
      forgetClosed(session);
    }
  }

  async function listModels(): Promise<readonly HarnessModel[]> {
    if (disposed) throw unavailable("listModels", "the control side is closed");
    const configuredDefault = instance.model?.trim() || undefined;
    for (const { wire, closing } of sessions.values()) {
      if (wire.ended || closing || wire.availableModels.size === 0) continue;
      const defaultId = configuredDefault ?? wire.currentModel;
      const models: HarnessModel[] = [...wire.availableModels.values()].map((entry) => ({
        id: entry.id,
        ...(entry.name === undefined ? {} : { name: entry.name }),
        provider: "xai",
        ...(entry.contextWindow === undefined ? {} : { contextWindow: entry.contextWindow }),
        ...(entry.reasoning === undefined ? {} : { reasoning: entry.reasoning }),
        ...(defaultId !== undefined && entry.id === defaultId ? { default: true } : {}),
      }));
      cachedModels = { at: Date.now(), models };
      return models;
    }
    if (cachedModels !== undefined && Date.now() - cachedModels.at < MODEL_CACHE_MS) {
      return cachedModels.models;
    }
    const timeout =
      options.callTimeoutMs !== undefined
        ? Math.min(options.callTimeoutMs, MODEL_LIST_TIMEOUT_MS)
        : MODEL_LIST_TIMEOUT_MS;
    catalogRequest ??= runFile(binary, ["models"], {
      env: { ...process.env, ...options.env, [GROK_HOME_ENV]: home },
      timeout,
      killSignal: "SIGKILL",
    })
      .then(
        ({ stdout }) => {
          const models = parseGrokModelsOutput(stdout, configuredDefault);
          if (models.length > 0 && !disposed) {
            cachedModels = { at: Date.now(), models };
          }
          return models;
        },
        () => {
          throw unavailable("listModels", "grok models failed");
        },
      )
      .finally(() => {
        catalogRequest = undefined;
      });
    return catalogRequest;
  }

  return {
    contextChannels: {
      turnContext: true,
      emptyStart: true,
      systemAppend: { start: true, coldResume: false },
    },
    listModels,

    async start(plan: StartOptions) {
      const effort = plan.effort ?? instance.effort ?? options.effort;
      validate("start", plan, effort);
      const attachments = await resolveImageAttachments("start", plan.prompt.attachments);
      const mode = modeOf(plan.mode, options.mode, GROK_LAUNCH);
      const session = await open(
        "start",
        realPlace(plan.cwd ?? process.cwd()),
        mode,
        plan,
        plan.model ?? instance.model,
        effort,
      );
      const id = sessionId(harness, session.wire.nativeId);
      try {
        await plan.named?.(id);
      } catch (error) {
        await closeSession(session);
        forgetClosed(session);
        throw error;
      }
      const text = plan.prompt.sections.map(({ text }) => text).join("\n\n");
      try {
        const first =
          text.trim() || attachments.length > 0
            ? await deliver(session, text, attachments.length > 0 ? { attachments } : {})
            : undefined;
        return { session: id, mode, ...(first ? { first } : {}) };
      } catch (error) {
        await closeSession(session);
        forgetClosed(session);
        throw error;
      }
    },

    async resume(id, plan = {}) {
      validate("resume", plan, plan.effort);
      const attachments = await resolveImageAttachments("resume", plan.prompt?.attachments);
      while (resuming.has(id.native)) await resuming.get(id.native);
      if (disposed) throw unavailable("resume", "the control side is closed");
      const work = (async () => {
        let session = sessions.get(id.native);
        if (session?.closing) await session.closing;
        if (session && !session.ended) {
          if (plan.box) throw unsupported("resume", LIVE_PROCESS_REFUSAL);
          systemAppends.assertLiveUnchanged(harness, { ...plan, nativeId: id.native });
          if (plan.reverse) session.permissions.setReverse(plan.reverse);
        } else {
          if (normalizeSystemAppend(plan.systemAppend) !== undefined) {
            throw unsupported(
              "resume",
              "Grok only supports native systemAppend at session start, not on cold resume",
            );
          }
          const former = remembered.get(id.native);
          const cwd =
            plan.cwd !== undefined
              ? realPlace(plan.cwd)
              : former?.cwd ?? findPersistedCwd(home, id.native);
          if (!cwd || (former && cwd !== former.cwd)) {
            throw unavailable("resume", "Grok requires the original working directory");
          }
          const mode = plan.mode ?? former?.mode ?? modeOf(undefined, options.mode, GROK_LAUNCH);
          session = await open(
            "resume",
            cwd,
            mode,
            plan,
            plan.model ?? former?.model ?? instance.model,
            plan.effort ?? former?.effort,
            id.native,
          );
        }
        const text = plan.prompt?.sections.map(({ text }) => text).join("\n\n") ?? "";
        if (text.trim() || attachments.length > 0) {
          await deliver(session, text, attachments.length > 0 ? { attachments } : {});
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
        throw unsupported("send", "Grok cannot insert a prompt into a running turn");
      }
      const attachments = await resolveImageAttachments("send", plan?.attachments);
      const session = sessions.get(id.native);
      if (!session) throw new InputNotSent(harness, "send", "there is no live Grok session");
      return deliver(session, message, attachments.length > 0 ? { attachments } : {});
    },

    async interrupt(id) {
      const session = sessions.get(id.native);
      const turn = session?.active;
      if (!session || session.closing || !turn?.done) {
        throw unavailable("interrupt", "there is no running turn");
      }
      session.wire.cancel();
      session.cancelPermissions();
      const cancelled = await beforeDeadline(
        turn.done,
        options.cancelGraceMs ?? CANCEL_GRACE_MS,
        () => {
          void closeSession(session, true);
          return false;
        },
      );
      if (!cancelled) throw unavailable("interrupt", "Grok did not confirm the cancel");
    },

    async ask<T>(id: SessionId, askOptions: AskOptions<T>): Promise<AskAnswer<T>> {
      const attachments = await resolveImageAttachments("send", askOptions.prompt.attachments);
      const session = sessions.get(id.native);
      if (!session || session.closing || session.wire.ended) {
        throw unavailable("ask", "there is no live Grok session");
      }
      const { outputSchema, wrapped } = grokOutputSchema(askOptions.schema);
      const baseText = askOptions.prompt.sections.map(({ text }) => text).join("\n\n");
      const promptText = wrapped
        ? `${baseText}\n\nRespond with a JSON object of shape {"value": ...} matching the requested schema.`
        : baseText;

      const settled = new Promise<GrokTurnOutcome>((resolveOutcome) => {
        void deliver(session, promptText, {
          ...(attachments.length > 0 ? { attachments } : {}),
          outputSchema,
          onResult: resolveOutcome,
        }).catch(
          (error) => {
            resolveOutcome({
              outcome: {
                ok: false,
                dispatch: "unsent",
                error: error instanceof Error ? error.message : String(error),
              },
              text: "",
            });
          },
        );
      });

      const result = await settled;
      if (!result.outcome.ok) {
        throw unavailable("ask", result.outcome.error);
      }
      if (result.stopReason !== "end_turn") {
        throw unavailable("ask", `Grok ended the question with ${result.stopReason ?? "unknown"}`);
      }

      let candidate: unknown =
        Object.hasOwn(result, "structuredOutput") && result.structuredOutput !== undefined
          ? result.structuredOutput
          : parseAnswerJson(result.text);

      if (wrapped && isRecord(candidate) && Object.hasOwn(candidate, "value")) {
        candidate = candidate["value"];
      }

      const parsed = askOptions.schema.safeParse(candidate);
      if (!parsed.success) {
        throw new AskAnswerValidationError(
          harness,
          parsed.error.issues,
          result.structuredOutputError,
        );
      }
      return { session: id, value: parsed.data, at: timestamp(Date.now()) };
    },

    async *life(id) {
      const session = sessions.get(id.native);
      if (!session) throw unavailable("life", "there is no Grok session");
      try {
        yield* session.hub.stream();
      } finally {
        if (session.ended) forgetClosed(session);
      }
    },

    async state(id) {
      const session = sessions.get(id.native);
      if (!session || session.closing || session.wire.ended) return "unknown";
      return session.active ? "running" : "idle";
    },

    close: closeById,
    stop: closeById,

    async dispose() {
      disposed = true;
      cachedModels = undefined;
      catalogRequest = undefined;
      for (const timer of closedSessionTimers.values()) clearTimeout(timer);
      closedSessionTimers.clear();
      await Promise.allSettled(launching);
      await Promise.all([...sessions.values()].map((session) => closeSession(session)));
      sessions.clear();
      remembered.clear();
      systemAppends.clear();
    },
  };
}
