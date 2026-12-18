import { execFile } from "node:child_process";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { AcpPermissionBridge, acpSettledStopReason, acpToolCategory } from "@niwa-labs/acp";
import type { AcpToolCallInfo, AgentNotification, AgentRequest } from "@niwa-labs/acp";
import { optionalJsonOf } from "@niwa-labs/core";
import {
  DEFAULT_TURN_TIMEOUT_MS,
  InputNotSent,
  LifeEventHub,
  SystemAppendStore,
  deliveredFailure,
  modeOf,
  readBoundedImageFile,
  readSafeAttachmentFile,
  Unavailable,
  Unsupported,
  inputFailure,
  modelName,
  normalizeSystemAppend,
  requireAttachments,
  requireLaunch,
  requireTools,
  sessionId,
} from "@niwa-labs/harness";
import type {
  AttachmentCapabilities,
  ChecklistItem,
  DeliveryReceipt,
  Harness,
  HarnessModel,
  SessionMode,
  LaunchCapabilities,
  LifeEvent,
  PromptAttachment,
  ResumeOptions,
  ReverseHandler,
  SessionControl,
  SessionId,
  StartOptions,
} from "@niwa-labs/harness";
import { BoxRefused, LIVE_PROCESS_REFUSAL, SandboxUnavailable, realPlace } from "@niwa-labs/sandbox";

import { agyTurnFailure } from "./failure.ts";
import { CANCELLED, permissionAsk, policyOutcome } from "./permission.ts";
import type { AgyPermissionPolicy } from "./permission.ts";
import { AGY_ACP_ARGS, AgyRequestFailed, AgySessionOptionsSchema, openAgy, promptBlocksOf, scrubAgyEnv } from "./protocol.ts";
import type { AgyConnection, AgySessionOptions, AgyTurnOutcome } from "./protocol.ts";
import { AGY_BIN_ENV, agyHome } from "./profile.ts";
import { persistedAgyCwd } from "./reading.ts";
import { agyToolShape } from "./tools.ts";
import {
  CANCEL_GRACE_MS,
  CLOSED_SESSION_RETAIN_MS,
  MODEL_CACHE_MS,
  MODEL_LIST_TIMEOUT_MS,
  PROMPT_WRITE_CONFIRM_MS,
  SESSION_CLOSE_TIMEOUT_MS,
  SESSION_STOP_GRACE_MS,
} from "./timeouts.ts";

export const AGY_MODES = ["ask", "auto", "full"] as const;
export const AGY_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export const AGY_LAUNCH: LaunchCapabilities = {
  model: true,
  effort: [...AGY_EFFORTS],
  modes: [...AGY_MODES],
};

export const AGY_TOOLS = { niwaOnly: false, allow: false };
export const AGY_ATTACHMENTS: AttachmentCapabilities = { image: true, file: true };

const runFile = promisify(execFile);

function catalogModel(id: string, name: string, contextWindow?: number): HarnessModel {
  return {
    id, name,
    provider: id.startsWith("claude-") ? "anthropic" : "google",
    reasoning: /-(low|medium|high|xhigh|max)$/.test(id),
    ...(contextWindow === undefined ? {} : { contextWindow }),
  };
}

/** The reply to a permission request of the agent that ends without an answer. */
const CANCELLED_REPLY = { outcome: CANCELLED };
const MAX_TRACKED_TOOL_CALLS = 256;

export interface AgyControlOptions {
  readonly binary?: string;
  readonly mode?: SessionMode;
  readonly permissions?: AgyPermissionPolicy;
  readonly effort?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly callTimeoutMs?: number;
  readonly turnTimeoutMs?: number;
  readonly cancelGraceMs?: number;
  readonly stopGraceMs?: number;
}

export type AgySessionControl = SessionControl & {
  close(id: SessionId): Promise<void>;
  dispose(): Promise<void>;
};

interface Turn {
  readonly number: number;
  readonly blocks: readonly Record<string, unknown>[];
  readonly steers: Promise<AgyTurnOutcome | undefined>[];
  done?: Promise<boolean>;
  cancelling?: boolean;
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
    readonly wire: AgyConnection,
    harness: Harness["id"],
    fallbackPolicy: AgyPermissionPolicy,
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
        try { complete(orElse()); } catch (error) { reject(error); }
      }, ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

export function agyProgram(
  instance: Pick<Harness, "binary">,
  options?: AgyControlOptions,
): [string, ...string[]] {
  const binary = options?.binary ?? instance.binary?.path ?? (process.env[AGY_BIN_ENV]?.trim() || "agy");
  return [binary, ...AGY_ACP_ARGS];
}

export function agyControl(
  instance: Pick<Harness, "id" | "home" | "binary" | "model" | "effort">,
  options: AgyControlOptions = {},
): AgySessionControl {
  const harness = instance.id;
  const [binary] = agyProgram(instance, options);
  const home = agyHome(instance.home);
  const transportOptions = {
    harness, binary, home,
    callTimeoutMs: options.callTimeoutMs, stopGraceMs: options.stopGraceMs ?? SESSION_STOP_GRACE_MS,
    closeTimeoutMs: options.callTimeoutMs ?? SESSION_CLOSE_TIMEOUT_MS,
  };
  const sessions = new Map<string, Session>();
  const closedSessionTimers = new Map<Session, ReturnType<typeof setTimeout>>();
  const remembered = new Map<string, {
    cwd: string;
    mode: SessionMode;
    context?: ResumeOptions["context"];
    customization: AgySessionOptions;
    model?: string;
    effort?: string;
  }>();
  const systemAppends = new SystemAppendStore();
  let cachedModels: { at: number; models: readonly HarnessModel[] } | undefined;
  let catalogRequest: Promise<readonly HarnessModel[]> | undefined;
  const launching = new Set<Promise<Session>>();
  const resuming = new Map<string, Promise<void>>();
  let disposed = false;

  const unavailable = (ability: string, detail: string) => new Unavailable(harness, "control", ability, detail);
  const unsupported = (ability: string, detail: string) => new Unsupported(harness, "control", ability, detail);
  const brainDir = realPlace(join(home, "brain"));

  function isInsideDir(candidate: string, parent: string): boolean {
    const rel = relative(parent, candidate);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  }

  function rejectAgyBrainPath(ability: "start" | "resume", label: string, resolvedPath: string): void {
    if (!isInsideDir(resolvedPath, brainDir)) return;
    throw unsupported(
      ability,
      `${label} "${resolvedPath}" lies inside Antigravity's private artifact directory "${brainDir}", where child agy sessions cannot write files via write_file; use a project directory or /tmp instead`,
    );
  }

  function resolveEffectiveAddDirs(
    ability: "start" | "resume",
    cwd: string,
    explicit: readonly string[] | undefined,
    boxExtra: readonly string[] | undefined,
  ): string[] | undefined {
    const seen = new Set<string>([cwd]);
    const out: string[] = [];
    for (const dir of explicit ?? []) {
      const resolved = realPlace(resolve(cwd, dir));
      rejectAgyBrainPath(ability, "addDirs", resolved);
      seen.add(resolved);
      out.push(dir);
    }
    for (const dir of boxExtra ?? []) {
      const resolved = realPlace(resolve(cwd, dir));
      rejectAgyBrainPath(ability, "box", resolved);
      if (isInsideDir(resolved, cwd) || seen.has(resolved)) continue;
      seen.add(resolved);
      out.push(resolved);
    }
    return out.length > 0 ? out : undefined;
  }

  async function attachmentBlocks(
    ability: "start" | "resume" | "send",
    attachments: readonly PromptAttachment[] | undefined,
  ): Promise<Array<Record<string, unknown>>> {
    requireAttachments(harness, ability, AGY_ATTACHMENTS, attachments);
    return Promise.all((attachments ?? []).map(async (attachment) => {
      const { source } = attachment;
      if ("artifact" in source) throw unsupported(ability, "Antigravity cannot resolve artifact attachments");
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
        const binary = mime !== undefined ||
          /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text) || !Buffer.from(text).equals(data);
        return {
          type: "resource",
          resource: binary
            ? { uri, mimeType: mime || declared || "application/octet-stream", blob: base64 }
            : { uri, mimeType: (declared && declared !== "application/octet-stream") ? declared : "text/plain", text },
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw inputFailure(harness, ability, "unsent", detail);
      }
    }));
  }

  function validate(ability: string, plan: StartOptions | ResumeOptions, mode?: SessionMode, effort?: string): AgySessionOptions {
    if (disposed) throw unavailable(ability, "the control side is closed");
    requireTools(harness, AGY_TOOLS, plan.tools);
    requireLaunch(harness, AGY_LAUNCH, { mode, effort });
    if (plan.visible?.disabledTools?.length) throw unsupported(ability, "Antigravity cannot disable individual tools");
    if (plan.blocks && Object.keys(plan.blocks).some((name) => name !== "agy")) {
      throw unsupported(ability, "Antigravity accepts only its own options block");
    }
    const block = AgySessionOptionsSchema.safeParse(Object.hasOwn(plan.blocks ?? {}, "agy") ? plan.blocks?.["agy"] : {});
    if (!block.success) throw unsupported(ability, block.error.message);
    return block.data;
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

  function onUpdate(session: Session, notification: AgentNotification): void {
    const params = notification.params;
    if (!isRecord(params)) return;
    if (notification.method === "$/cancel_request" && "requestId" in params) {
      const id = params["requestId"];
      if (typeof id === "string" || typeof id === "number") session.permissions.cancel(id);
    }
    if (notification.method !== "session/update") return;
    const update = params["update"];
    const kind = isRecord(update) && typeof update["sessionUpdate"] === "string" ? update["sessionUpdate"] : undefined;

    if (kind === "config_option_update" && isRecord(update)) {
      const currentModel = session.wire.currentModel;
      const prev = remembered.get(session.wire.nativeId);
      if (prev && sessions.get(session.wire.nativeId) === session) {
        remembered.set(session.wire.nativeId, { ...prev, model: currentModel, effort: session.wire.currentEffort });
        if (currentModel && currentModel !== session.lastModel) {
          session.lastModel = currentModel;
          session.emit({ kind: "model", model: modelName(currentModel) });
        }
      }
    }

    if ((kind === "tool_call" || kind === "tool_call_update") && isRecord(update)) {
      const callId = typeof update["toolCallId"] === "string" && update["toolCallId"] !== "" ? update["toolCallId"] : undefined;
      const title = typeof update["title"] === "string" && update["title"].trim() !== "" ? update["title"].trim() : undefined;
      const name = typeof update["name"] === "string" && update["name"] ? update["name"] : undefined;
      const toolKind = typeof update["kind"] === "string" && update["kind"].trim() !== "" ? update["kind"].trim() : undefined;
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
        const detail = kind === "tool_call"
          ? tool ? `Antigravity tool call: ${tool}` : "Antigravity tool call"
          : status ? `Antigravity tool call ${status}` : "Antigravity tool update";
        const shape = tool === undefined ? undefined : agyToolShape(tool, rawInput);
        const category = shape?.category === "other" ? acpToolCategory(effectiveKind) ?? "other" : shape?.category ?? acpToolCategory(effectiveKind);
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
          const chunks = Array.isArray(content) ? content.flatMap((entry) => {
            if (!isRecord(entry)) return [];
            const block = isRecord(entry["content"]) ? entry["content"] : entry;
            return block["type"] === "text" && typeof block["text"] === "string" ? [block["text"]] : [];
          }) : [];
          const output = optionalJsonOf(Object.hasOwn(update, "rawOutput")
            ? update["rawOutput"]
            : Array.isArray(content) && chunks.length > 0 && chunks.length === content.length
              ? chunks.join("\n")
              : content);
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
      case "agent_message_chunk": {
        const content = update["content"];
        if (isRecord(content) && content["type"] === "text" && typeof content["text"] === "string") {
          session.wire.text += content["text"];
        }
        session.emit({ kind: "activity", at, detail: "agy response" });
        break;
      }
      case "agent_thought_chunk":
        session.emit({ kind: "activity", at, detail: "agy reasoning" });
        break;
      case "usage_update":
        session.emit({ kind: "activity", at, detail: "agy usage update" });
        break;
      case "plan": {
        const entries = update["entries"];
        const items = Array.isArray(entries) ? entries.flatMap<ChecklistItem>((entry) => {
          if (!isRecord(entry) || typeof entry["content"] !== "string") return [];
          const state = entry["status"] === "completed" ? "done" : entry["status"] === "in_progress" ? "active"
            : entry["status"] === "pending" ? "pending" : undefined;
          return state === undefined ? [] : [{ text: entry["content"], state }];
        }) : [];
        if (items.length) session.emit({ kind: "checklist", at, items });
        else session.emit({ kind: "activity", at, detail: "agy plan update" });
        break;
      }
    }
  }

  function closeSession(session: Session, lost = false): Promise<void> {
    if (session.closing) return session.closing;
    // Mark the slot before cancelling requests, which can synchronously write to the transport.
    session.closing = Promise.resolve().then(async () => {
      session.cancelPermissions();
      for (const turn of session.queue.splice(0)) session.emit({ kind: "turn-discarded", turn: turn.number });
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
    clearTimeout(closedSessionTimers.get(session));
    closedSessionTimers.delete(session);
    if (sessions.get(session.wire.nativeId) === session) sessions.delete(session.wire.nativeId);
  }

  async function open(
    ability: "start" | "resume",
    cwd: string,
    mode: SessionMode,
    plan: StartOptions | ResumeOptions,
    customization: AgySessionOptions,
    model?: string,
    effort?: string,
    native?: string,
  ): Promise<Session> {
    const opening = (async () => {
      let session: Session | undefined;
      try {
        const mergedAddDirs = resolveEffectiveAddDirs(ability, cwd, customization.addDirs, plan.box?.extraDirs);
        const wire = await openAgy({
          ...transportOptions, cwd, mode, env: { ...options.env, ...plan.env }, box: plan.box, posture: plan.posture,
          customization: {
            ...customization,
            ...(mergedAddDirs === undefined ? {} : { addDirs: mergedAddDirs }),
            includeDefaultCustomizations: customization.includeDefaultCustomizations ?? (plan.context === "isolated" ? false : undefined),
          },
          onRequest: (request) => { if (session) void answerPermission(session, request); },
          onUpdate: (notification) => { if (session) onUpdate(session, notification); },
          onEnd: () => { if (session) void closeSession(session, true); },
        });
        session = new Session(wire, harness, options.permissions ?? "deny", plan.reverse);
        if (disposed) throw unavailable(ability, "the control side is closed");
        const systemAppend = native === undefined
          ? normalizeSystemAppend(plan.systemAppend)
          : systemAppends.resolveColdResume(native, plan);
        await wire.initialize();
        await wire.open({ model, effort, servers: plan.servers, systemAppend }, native);
        if (disposed || wire.ended) throw unavailable(ability, "the ACP connection closed during setup");
        const previous = sessions.get(wire.nativeId);
        if (previous && !previous.ended) throw unavailable(ability, "Antigravity returned an already active session ID");
        session.lastModel = wire.currentModel;
        sessions.set(wire.nativeId, session);
        systemAppends.remember(wire.nativeId, systemAppend);
        remembered.set(wire.nativeId, {
          cwd, mode, context: plan.context, customization,
          model: wire.currentModel ?? model,
          effort: wire.currentEffort ?? effort,
        });
        if (session.lastModel) session.emit({ kind: "model", model: modelName(session.lastModel) });
        return session;
      } catch (error) {
        if (session) await closeSession(session);
        if (error instanceof AgyRequestFailed) {
          throw inputFailure(harness, ability, "unsent", error.message, { stderr: error.stderr });
        }
        if (error instanceof BoxRefused || error instanceof SandboxUnavailable || error instanceof Unavailable || error instanceof Unsupported) throw error;
        throw unavailable(ability, error instanceof Error ? error.message : "could not start Antigravity ACP");
      }
    })();
    launching.add(opening);
    try { return await opening; } finally { launching.delete(opening); }
  }

  function prompt(session: Session, blocks: readonly Record<string, unknown>[]) {
    let confirm!: () => void;
    const written = new Promise<void>((complete) => { confirm = complete; });
    const result = session.wire.prompt(blocks, confirm, options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS);
    const delivered = () => beforeDeadline(Promise.race([written, result.then(({ outcome }) => {
      if (!outcome.ok) throw inputFailure(harness, "send", outcome.dispatch, outcome.error, { stderr: session.wire.stderr || undefined });
    })]), options.callTimeoutMs ?? PROMPT_WRITE_CONFIRM_MS, () => {
      void closeSession(session, true);
      throw inputFailure(harness, "send", "uncertain", "Antigravity did not confirm the prompt write", { stderr: session.wire.stderr || undefined });
    });
    return { result, delivered };
  }

  function run(session: Session, turn: Turn): Promise<void> {
    session.active = turn;
    session.wire.text = "";
    session.toolCalls.clear();
    session.emit({ kind: "turn-started", turn: turn.number, at: Date.now() });
    const primary = prompt(session, turn.blocks);
    turn.done = (async () => {
      // ACP may resolve the primary before the steered prompts. Include steers arriving while
      // any prompt is still pending, and publish one terminal event for the entire turn.
      let final = await primary.result;
      let usage = final.usage;
      let failureResult = final.outcome.ok ? undefined : final;
      let cancelled = final.stopReason === "cancelled";
      for (let seen = 0; seen < turn.steers.length;) {
        const batch = turn.steers.slice(seen);
        seen += batch.length;
        for (const result of await Promise.all(batch)) {
          if (result === undefined) continue;
          usage = result.usage ?? usage;
          if (!result.outcome.ok) failureResult ??= result;
          else if (result.stopReason !== undefined) final = result;
          cancelled ||= result.stopReason === "cancelled";
        }
      }
      const { outcome, stopReason } = failureResult ?? final;
      const reason = cancelled ? "cancelled" : stopReason;
      const lost = !outcome.ok && outcome.code === undefined && outcome.dispatch !== "unsent";
      if (lost) void closeSession(session, true);
      const completed = outcome.ok && reason === "end_turn";
      const turnOutcome = completed ? "completed" : lost && !outcome.ok && outcome.dispatch === "uncertain" ? "unknown" : "failed";
      session.cancelPermissions();
      session.toolCalls.clear();
      const stderr = completed ? "" : session.wire.stderr;
      const failed = turnOutcome === "failed" ? agyTurnFailure(outcome, reason) : undefined;
      // Only an answer naming a terminal stop reason settles the turn as failed: a bare error
      // answer, an unrecognized stop reason, a timeout or a lost connection settle nothing.
      const failure =
        failed === undefined || !outcome.ok || !acpSettledStopReason(reason) ? failed : deliveredFailure(failed);
      session.emit({
        kind: "turn-ended", turn: turn.number, at: Date.now(),
        outcome: turnOutcome,
        ...(usage === undefined ? {} : { usage }),
        ...(session.wire.text || completed ? { answer: session.wire.text } : {}),
        ...(completed ? {} : { diagnostic: outcome.ok ? `Antigravity stopped the turn: ${reason ?? "unknown"}` : outcome.error }),
        ...(stderr ? { stderr } : {}),
        ...(failure === undefined ? {} : { failure }),
      });
      session.active = undefined;
      const next = session.closing ? undefined : session.queue.shift();
      if (next) void run(session, next).catch(() => undefined);
      return cancelled && !lost;
    })();
    return primary.delivered();
  }

  async function deliver(
    session: Session,
    blocks: readonly Record<string, unknown>[],
    into?: "turn",
  ): Promise<DeliveryReceipt> {
    if (session.closing || session.wire.ended) throw new InputNotSent(harness, "send", "the ACP connection is closed");
    const at = Date.now();
    if (session.active && into === "turn") {
      const turn = session.active;
      if (turn.cancelling) throw new InputNotSent(harness, "send", "the turn is being interrupted");
      const steering = prompt(session, blocks);
      const delivered = steering.delivered();
      turn.steers.push(delivered.then(
        () => steering.result,
        (error: unknown) => error instanceof InputNotSent ? undefined : steering.result,
      ));
      await delivered;
      return { status: "delivered", turn: turn.number, at };
    }
    const turn: Turn = { number: ++session.lastTurn, blocks, steers: [] };
    if (session.active) {
      session.queue.push(turn);
      return { status: "queued", turn: turn.number, at };
    }
    await run(session, turn);
    return { status: "started", turn: turn.number, at };
  }

  async function listModels(): Promise<readonly HarnessModel[]> {
    if (disposed) throw unavailable("listModels", "the control side is closed");
    for (const { wire, closing } of sessions.values()) {
      if (wire.ended || closing || !wire.availableModels.size) continue;
      return [...wire.availableModels].map(([id, name]) =>
        catalogModel(id, name, id === wire.currentModel ? wire.contextWindow : undefined));
    }
    if (cachedModels && Date.now() - cachedModels.at < MODEL_CACHE_MS) return cachedModels.models;
    catalogRequest ??= runFile(binary, ["models"], {
      env: { ...scrubAgyEnv(process.env), ...options.env },
      timeout: MODEL_LIST_TIMEOUT_MS,
      killSignal: "SIGKILL",
    }).then(({ stdout }) => {
      const models = stdout.split(/\r?\n/).flatMap((line) => {
        const tab = line.indexOf("\t");
        if (tab < 1) return [];
        const id = line.slice(0, tab).trim();
        const name = line.slice(tab + 1).trim();
        return id && name ? [catalogModel(id, name)] : [];
      });
      if (models.length > 0) cachedModels = { at: Date.now(), models };
      return models;
    }, () => {
      throw unavailable("listModels", "agy models failed");
    }).finally(() => { catalogRequest = undefined; });
    return catalogRequest;
  }

  return {
    contextChannels: { turnContext: true, emptyStart: true, systemAppend: { start: true, coldResume: true } },
    listModels,

    async start(plan: StartOptions) {
      const mode = modeOf(plan.mode, options.mode, AGY_LAUNCH);
      const effort = plan.effort ?? instance.effort ?? options.effort;
      const customization = validate("start", plan, mode, effort);
      const cwd = realPlace(plan.cwd ?? process.cwd());
      rejectAgyBrainPath("start", "cwd", cwd);
      resolveEffectiveAddDirs("start", cwd, customization.addDirs, plan.box?.extraDirs);
      const attachments = await attachmentBlocks("start", plan.prompt.attachments);
      if (disposed) throw unavailable("start", "the control side is closed");
      const session = await open("start", cwd, mode, plan, customization, plan.model ?? instance.model, effort);
      const id = sessionId(harness, session.wire.nativeId);
      try {
        await plan.named?.(id);
        const first = plan.prompt.sections.some(({ text }) => text.trim()) || attachments.length
          ? await deliver(session, promptBlocksOf(plan.prompt.sections, attachments))
          : undefined;
        return { session: id, mode, ...(first ? { first } : {}) };
      } catch (error) {
        await closeSession(session);
        forgetClosed(session);
        throw error;
      }
    },

    async resume(id, plan = {}) {
      if (id.harness !== harness) throw unavailable("resume", "the session belongs to another harness");
      const customization = validate("resume", plan, plan.mode, plan.effort);
      if (plan.cwd !== undefined) rejectAgyBrainPath("resume", "cwd", realPlace(plan.cwd));
      const baseCwdForDirs = plan.cwd !== undefined
        ? realPlace(plan.cwd)
        : remembered.get(id.native)?.cwd ?? persistedAgyCwd(home, id.native);
      for (const dir of customization.addDirs ?? []) {
        const resolved = baseCwdForDirs !== undefined
          ? realPlace(resolve(baseCwdForDirs, dir))
          : (isAbsolute(dir) ? realPlace(dir) : undefined);
        if (resolved !== undefined) rejectAgyBrainPath("resume", "addDirs", resolved);
      }
      for (const dir of plan.box?.extraDirs ?? []) {
        const resolved = baseCwdForDirs !== undefined
          ? realPlace(resolve(baseCwdForDirs, dir))
          : (isAbsolute(dir) ? realPlace(dir) : undefined);
        if (resolved !== undefined) rejectAgyBrainPath("resume", "box", resolved);
      }
      const attachments = await attachmentBlocks("resume", plan.prompt?.attachments);
      while (resuming.has(id.native)) await resuming.get(id.native)?.catch(() => undefined);
      if (disposed) throw unavailable("resume", "the control side is closed");
      const work = (async () => {
        let session = sessions.get(id.native);
        if (session?.closing) await session.closing;
        if (session && !session.ended) {
          if (plan.box) throw unsupported("resume", LIVE_PROCESS_REFUSAL);
          systemAppends.assertLiveUnchanged(harness, { ...plan, nativeId: id.native });
          if (plan.reverse) session.permissions.setReverse(plan.reverse);
        } else {
          const former = remembered.get(id.native);
          const cwd = plan.cwd === undefined
            ? former?.cwd ?? persistedAgyCwd(home, id.native)
            : realPlace(plan.cwd);
          if (!cwd || (former && cwd !== former.cwd)) {
            throw unavailable("resume", "Antigravity requires the original working directory");
          }
          const mode = modeOf(plan.mode ?? former?.mode, options.mode, AGY_LAUNCH);
          const switchingModel = plan.model !== undefined && plan.model !== former?.model;
          const effort = plan.effort ?? (switchingModel ? undefined : former?.effort) ?? instance.effort ?? options.effort;
          requireLaunch(harness, AGY_LAUNCH, { mode, effort });
          session = await open("resume", cwd, mode, { ...plan, context: plan.context ?? former?.context },
            Object.hasOwn(plan.blocks ?? {}, "agy") ? customization : former?.customization ?? customization,
            plan.model ?? former?.model ?? instance.model, effort, id.native);
        }
        const sections = plan.prompt?.sections ?? [];
        if (sections.some(({ text }) => text.trim()) || attachments.length) {
          await deliver(session, promptBlocksOf(sections, attachments));
        }
      })();
      resuming.set(id.native, work);
      try { await work; } finally { resuming.delete(id.native); }
    },

    async send(id, message, plan) {
      const session = id.harness === harness ? sessions.get(id.native) : undefined;
      if (!session) throw new InputNotSent(harness, "send", "there is no live Antigravity session");
      const attachments = await attachmentBlocks("send", plan?.attachments);
      return deliver(session, promptBlocksOf([{ text: message }], attachments), plan?.into);
    },

    async interrupt(id) {
      const session = id.harness === harness ? sessions.get(id.native) : undefined;
      const turn = session?.active;
      if (!session || session.closing || !turn?.done) throw unavailable("interrupt", "there is no running turn");
      if (!turn.cancelling) {
        turn.cancelling = true;
        session.wire.cancel();
        session.cancelPermissions();
      }
      const cancelled = await beforeDeadline(turn.done, options.cancelGraceMs ?? CANCEL_GRACE_MS, () => {
        void closeSession(session, true);
        return false;
      });
      if (!cancelled) throw unavailable("interrupt", "Antigravity did not confirm the cancel");
    },

    async ask() {
      throw unsupported(
        "ask",
        "Antigravity has no structured output: niwa asks an Antigravity session through a request, which the session answers with niwa's `submit-answer` action",
      );
    },

    async *life(id) {
      const session = id.harness === harness ? sessions.get(id.native) : undefined;
      if (!session) throw unavailable("life", "there is no Antigravity session");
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

    async close(id) {
      if (id.harness !== harness) return;
      await resuming.get(id.native)?.catch(() => undefined);
      const session = sessions.get(id.native);
      if (session) {
        await closeSession(session);
        forgetClosed(session);
      }
    },

    async dispose() {
      disposed = true;
      await Promise.allSettled(launching);
      await Promise.all([...sessions.values()].map((session) => closeSession(session)));
      for (const timer of closedSessionTimers.values()) clearTimeout(timer);
      closedSessionTimers.clear();
      sessions.clear();
      remembered.clear();
      systemAppends.clear();
    },
  };
}
