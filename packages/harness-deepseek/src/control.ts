import { open, stat } from "node:fs/promises";

import { AcpPermissionBridge } from "@niwa-labs/acp";
import type { AcpToolCallInfo, AgentNotification, AgentRequest } from "@niwa-labs/acp";
import {
  DEFAULT_TURN_TIMEOUT_MS,
  InputNotSent,
  LifeEventHub,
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
  DeliveryReceipt,
  Harness,
  LaunchCapabilities,
  LifeEvent,
  PromptAttachment,
  ResumeOptions,
  ReverseHandler,
  SessionControl,
  SessionId,
  StartOptions,
} from "@niwa-labs/harness";
import { LIVE_PROCESS_REFUSAL, realPlace } from "@niwa-labs/sandbox";

import { deepseekTurnFailure } from "./failure.ts";
import { CANCELLED, permissionAsk } from "./permission.ts";
import { DEEPSEEK_ACP_ARGS, DeepSeekRequestFailed, failureText, modelOptionOf, openDeepSeek, rejectionText } from "./protocol.ts";
import type { DeepSeekConnection, DeepSeekTurnOutcome } from "./protocol.ts";
import { DSH_BIN_ENV, dshHome } from "./profile.ts";
import {
  CANCEL_GRACE_MS, PROMPT_WRITE_CONFIRM_MS, SESSION_CLOSE_TIMEOUT_MS, SESSION_STOP_GRACE_MS,
} from "./timeouts.ts";

/**
 * The working modes a DeepSeek session can be started in.
 *
 * `ask` is the only one: the harness of DeepSeek pins its own sandbox mode and its own approval
 * policy (`DSH_PERMISSION_MODE`), and the mode of a session is not a parameter its ACP bridge
 * takes. The modes of niwa that mean "work freely" and "full access" are therefore refused by
 * name, before a session is started.
 */
export const DEEPSEEK_MODES = ["ask"] as const;

/**
 * The reasoning effort levels DeepSeek Harness advertises via ACP `thought_level` (`reasoning_effort`).
 * The bridge validates the selected level against the active model's advertised options.
 */
export const DEEPSEEK_EFFORTS = ["off", "low", "high", "max"] as const;

export const DEEPSEEK_LAUNCH: LaunchCapabilities = {
  model: true,
  effort: [...DEEPSEEK_EFFORTS],
  modes: [...DEEPSEEK_MODES],
};

/** The tool modes DeepSeek can hold a session to, beyond `all`: none. */
export const DEEPSEEK_TOOLS = { niwaOnly: false, allow: false };

/** Multimodal prompt/send attachments DeepSeek ACP supports (`image` via ACP `ImageContent` blocks). */
export const DEEPSEEK_ATTACHMENTS: AttachmentCapabilities = { image: true, file: false };

/** The reply to a permission request of the agent that ends without an answer. */
const CANCELLED_REPLY = { outcome: CANCELLED };

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
type SniffedImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

function sniffImageMime(bytes: Uint8Array): SniffedImageMime | undefined {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return undefined;
}

async function readBoundedImageFile(
  harness: Harness["id"],
  ability: "start" | "resume" | "send",
  filePath: string,
): Promise<{ readonly bytes: Buffer; readonly mime: SniffedImageMime }> {
  const readError = (reason: string): Error => {
    const detail = `could not read image attachment "${filePath}": ${reason}`;
    return ability === "send"
      ? new InputNotSent(harness, "send", detail)
      : new Unavailable(harness, "control", ability, detail);
  };
  let preStat;
  try {
    preStat = await stat(filePath);
  } catch (error) {
    throw readError(error instanceof Error ? error.message : String(error));
  }
  if (!preStat.isFile()) {
    throw new Unsupported(harness, "control", ability, `image attachment "${filePath}" is not a regular file`);
  }
  if (preStat.size > MAX_IMAGE_BYTES) {
    throw new Unsupported(harness, "control", ability, `image attachment "${filePath}" exceeds the ${MAX_IMAGE_BYTES} byte limit`);
  }
  let handle;
  try {
    handle = await open(filePath, "r");
  } catch (error) {
    throw readError(error instanceof Error ? error.message : String(error));
  }
  let bytes: Buffer;
  try {
    const fstat = await handle.stat();
    if (!fstat.isFile()) {
      throw new Unsupported(harness, "control", ability, `image attachment "${filePath}" is not a regular file`);
    }
    if (fstat.size > MAX_IMAGE_BYTES) {
      throw new Unsupported(harness, "control", ability, `image attachment "${filePath}" exceeds the ${MAX_IMAGE_BYTES} byte limit`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, Math.max(4096, fstat.size || 4096));
    while (true) {
      const remaining = MAX_IMAGE_BYTES + 1 - total;
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_IMAGE_BYTES) {
        throw new Unsupported(harness, "control", ability, `image attachment "${filePath}" exceeds the ${MAX_IMAGE_BYTES} byte limit`);
      }
      chunks.push(buf.subarray(0, bytesRead));
    }
    bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } catch (error) {
    if (error instanceof Unsupported) throw error;
    throw readError(error instanceof Error ? error.message : String(error));
  } finally {
    await handle.close().catch(() => undefined);
  }
  const mime = sniffImageMime(bytes);
  if (mime === undefined) {
    throw new Unsupported(
      harness,
      "control",
      ability,
      `image attachment "${filePath}" is not a recognized image (expected PNG, JPEG, GIF, or WebP magic bytes)`,
    );
  }
  return { bytes, mime };
}

export interface DeepSeekControlOptions {
  readonly program?: readonly string[];
  readonly effort?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly callTimeoutMs?: number;
  readonly turnTimeoutMs?: number;
  readonly cancelGraceMs?: number;
  readonly stopGraceMs?: number;
}

export type DeepSeekSessionControl = SessionControl & {
  close(id: SessionId): Promise<void>;
  dispose(): Promise<void>;
};

interface Turn {
  readonly number: number;
  readonly text: string;
  readonly attachments?: readonly Record<string, unknown>[];
  done?: Promise<boolean>;
}

const MAX_TRACKED_TOOL_CALLS = 256;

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

  constructor(readonly wire: DeepSeekConnection, harness: Harness["id"], reverse?: ReverseHandler) {
    this.permissions = new AcpPermissionBridge({
      reverse,
      policy: () => ({ behavior: "deny", optionId: "__none__" }),
      sessionId: () => (wire.nativeId === "" ? undefined : sessionId(harness, wire.nativeId)),
      expectedSessionId: () => (wire.nativeId === "" ? undefined : wire.nativeId),
      reply: (id, result) => wire.reply(id, result as unknown as Record<string, unknown>),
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
        try { complete(orElse()); } catch (error) { reject(error); }
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function deepseekProgram(
  instance: Pick<Harness, "binary">,
  options?: DeepSeekControlOptions,
): [string, ...string[]] {
  const binary = instance.binary?.path ?? (process.env[DSH_BIN_ENV]?.trim() || "dsh");
  const [program = binary, ...args] = options?.program ?? [binary, ...DEEPSEEK_ACP_ARGS];
  return [program, ...args];
}

export function deepseekControl(
  instance: Pick<Harness, "id" | "home" | "binary" | "model" | "effort">,
  options: DeepSeekControlOptions = {},
): DeepSeekSessionControl {
  const harness = instance.id;
  const [binary, ...args] = deepseekProgram(instance, options);
  const transportOptions = {
    harness, binary, args, home: dshHome(instance.home), env: options.env,
    callTimeoutMs: options.callTimeoutMs, stopGraceMs: options.stopGraceMs ?? SESSION_STOP_GRACE_MS,
    closeTimeoutMs: options.callTimeoutMs ?? SESSION_CLOSE_TIMEOUT_MS,
  };
  const sessions = new Map<string, Session>();
  const remembered = new Map<string, { cwd: string; model?: string; effort?: string }>();
  const launching = new Set<Promise<Session>>();
  const resuming = new Map<string, Promise<void>>();
  let disposed = false;

  const unavailable = (ability: string, detail: string) => new Unavailable(harness, "control", ability, detail);
  const unsupported = (ability: string, detail: string) => new Unsupported(harness, "control", ability, detail);

  async function resolveImageAttachments(
    ability: "start" | "resume" | "send",
    attachments: readonly PromptAttachment[] | undefined,
  ): Promise<Array<Record<string, unknown>>> {
    requireAttachments(harness, ability, DEEPSEEK_ATTACHMENTS, attachments);
    if (attachments === undefined || attachments.length === 0) return [];
    const blocks: Array<Record<string, unknown>> = [];
    for (const attachment of attachments) {
      const { source } = attachment;
      if ("base64" in source) {
        blocks.push({ type: "image", data: source.base64, mimeType: source.mime });
        continue;
      }
      if ("path" in source) {
        const { bytes, mime } = await readBoundedImageFile(harness, ability, source.path);
        blocks.push({ type: "image", data: bytes.toString("base64"), mimeType: mime });
        continue;
      }
      throw unsupported(ability, "artifact attachment sources are not supported directly by DeepSeek");
    }
    return blocks;
  }

  function validate(
    ability: string,
    plan: Pick<ResumeOptions, "tools" | "mode" | "visible" | "blocks" | "systemAppend" | "effort">,
    effort?: string,
  ): void {
    if (disposed) throw unavailable(ability, "the control side is closed");
    requireTools(harness, DEEPSEEK_TOOLS, plan.tools);
    requireLaunch(harness, DEEPSEEK_LAUNCH, { mode: plan.mode, effort: effort ?? plan.effort });
    if (normalizeSystemAppend(plan.systemAppend) !== undefined) {
      // `dsh --profile acp` has no system-prompt append flag or ACP param, and `dsh-system-prompt`'s
      // `personaSuffix` overwrites user config and runs strict `{{variable}}` interpolation.
      throw unsupported(ability, "DeepSeek does not support native systemAppend");
    }
    if (plan.visible?.disabledTools?.length) throw unsupported(ability, "DeepSeek cannot disable individual tools");
    if (plan.blocks && Object.keys(plan.blocks).some((name) => name !== "deepseek")) {
      throw unsupported(ability, "DeepSeek accepts only its own options block");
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
      const currentModel = modelOptionOf(update["configOptions"])?.currentValue;
      if (currentModel && currentModel !== session.lastModel) {
        session.lastModel = currentModel;
        const prev = remembered.get(session.wire.nativeId);
        if (prev) remembered.set(session.wire.nativeId, { ...prev, model: currentModel });
        session.emit({ kind: "model", model: modelName(currentModel) });
      }
    }

    if ((kind === "tool_call" || kind === "tool_call_update") && isRecord(update)) {
      const callId = typeof update["toolCallId"] === "string" && update["toolCallId"] !== "" ? update["toolCallId"] : undefined;
      const title = typeof update["title"] === "string" && update["title"].trim() !== "" ? update["title"].trim() : undefined;
      const toolKind = typeof update["kind"] === "string" && update["kind"].trim() !== "" ? update["kind"].trim() : undefined;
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
        const tool = title ?? (callId !== undefined ? session.toolCalls.get(callId)?.title : undefined);
        const status = typeof update["status"] === "string" ? update["status"] : undefined;
        const detail = kind === "tool_call"
          ? tool ? `DeepSeek tool call: ${tool}` : "DeepSeek tool call"
          : status ? `DeepSeek tool call ${status}` : "DeepSeek tool update";
        session.emit({ kind: "activity", at: Date.now(), detail, ...(tool !== undefined ? { tool } : {}) });
      }
      return;
    }

    if (session.active) {
      const detail =
        kind === "agent_thought_chunk" ? "DeepSeek reasoning"
          : kind === "agent_message_chunk" ? "DeepSeek response"
            : kind === "usage_update" ? "DeepSeek usage update"
              : "DeepSeek session update";
      session.emit({ kind: "activity", at: Date.now(), detail });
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
      if (session.hub.bufferedCount === 0) forgetClosed(session);
    });
    return session.closing;
  }

  function forgetClosed(session: Session): void {
    if (sessions.get(session.wire.nativeId) === session) sessions.delete(session.wire.nativeId);
  }

  async function open(
    ability: string,
    cwd: string,
    plan: Pick<ResumeOptions, "env" | "box" | "posture" | "servers" | "reverse">,
    model?: string,
    effort?: string,
    native?: string,
  ): Promise<Session> {
    const opening = (async () => {
      let session: Session | undefined;
      try {
        const wire = await openDeepSeek({
          ...transportOptions, cwd, sessionEnv: plan.env, box: plan.box, posture: plan.posture,
          onRequest: (request) => { if (session) void answerPermission(session, request); },
          onUpdate: (notification) => { if (session) onUpdate(session, notification); },
          onEnd: () => { if (session) void closeSession(session, true); },
        });
        session = new Session(wire, harness, plan.reverse);
        await wire.initialize();
        if (native === undefined) await wire.create(plan.servers);
        else await wire.resume(native, plan.servers);
        const runningModel = await wire.setModel(model);
        const runningEffort = await wire.setEffort(effort);
        if (disposed || wire.ended) throw unavailable(ability, "the ACP connection closed during setup");
        const previous = sessions.get(wire.nativeId);
        if (previous && !previous.ended) throw unavailable(ability, "DeepSeek returned an already active session ID");
        session.lastModel = runningModel;
        sessions.set(wire.nativeId, session);
        remembered.set(wire.nativeId, {
          cwd,
          ...(runningModel === undefined ? {} : { model: runningModel }),
          ...(runningEffort === undefined ? {} : { effort: runningEffort }),
        });
        if (runningModel) session.emit({ kind: "model", model: modelName(runningModel) });
        return session;
      } catch (error) {
        if (session) await closeSession(session);
        // The prompt goes only after the handshake: a handshake that failed never took the input.
        if (error instanceof DeepSeekRequestFailed) {
          throw inputFailure(harness, ability, "unsent", error.message, error.stderr === undefined ? {} : { stderr: error.stderr });
        }
        if (error instanceof Unavailable) throw error;
        throw unavailable(ability, error instanceof Error ? error.message : "could not start DeepSeek ACP");
      }
    })();
    launching.add(opening);
    try { return await opening; } finally { launching.delete(opening); }
  }

  function run(session: Session, turn: Turn): Promise<void> {
    session.active = turn;
    session.toolCalls.clear();
    session.emit({ kind: "turn-started", turn: turn.number, at: Date.now() });
    let take!: () => void;
    const written = new Promise<void>((confirm) => { take = confirm; });
    const result = session.wire.prompt(turn.text, {
      ...(turn.attachments === undefined || turn.attachments.length === 0 ? {} : { attachments: turn.attachments }),
      onWritten: take, timeoutMs: options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
    });
    turn.done = result.then(({ outcome, stopReason, text, usage }) => {
      const lost = !outcome.ok && outcome.code === undefined;
      if (lost) void closeSession(session, true);
      const completed = outcome.ok && stopReason === "end_turn";
      const diagnostic = outcome.ok
        ? stopReason === "cancelled" ? "DeepSeek cancelled the turn" : `DeepSeek stopped the turn: ${stopReason ?? "unknown"}`
        : outcome.code !== undefined
          ? rejectionText("the prompt", outcome.code, { error: outcome.error, data: outcome.data, stderr: session.wire.stderr })
          : failureText(outcome.timedOut ? "DeepSeek did not finish the turn in time" : "The ACP connection closed during prompt delivery",
            { error: outcome.error, stderr: session.wire.stderr });
      session.cancelPermissions();
      session.toolCalls.clear();
      const turnOutcome = completed ? "completed" : lost && !outcome.ok && outcome.dispatch === "uncertain" ? "unknown" : "failed";
      const failure = turnOutcome === "failed" ? deepseekTurnFailure(outcome, stopReason) : undefined;
      session.emit({
        kind: "turn-ended", turn: turn.number, at: Date.now(),
        outcome: turnOutcome,
        ...(usage === undefined ? {} : { usage }),
        ...(text || completed ? { answer: text } : {}),
        ...(completed ? {} : { diagnostic, ...(session.wire.stderr ? { stderr: session.wire.stderr } : {}) }),
        ...(failure === undefined ? {} : { failure }),
      });
      session.active = undefined;
      const next = session.closing ? undefined : session.queue.shift();
      if (next) void run(session, next).catch(() => undefined);
      return outcome.ok && stopReason === "cancelled";
    });
    return beforeDeadline(Promise.race([written, result.then(confirmDelivery)]), options.callTimeoutMs ?? PROMPT_WRITE_CONFIRM_MS, () => {
      void closeSession(session, true);
      throw inputFailure(harness, "send", "uncertain", "DeepSeek did not confirm the prompt write");
    });
  }

  function confirmDelivery(result: DeepSeekTurnOutcome): void {
    if (result.outcome.ok) return;
    const { code, dispatch, error, data } = result.outcome;
    throw inputFailure(harness, "send", dispatch, code === undefined
      ? "the prompt write was not confirmed" : rejectionText("the prompt", code, { error, data }));
  }

  async function deliver(
    session: Session,
    text: string,
    attachments?: readonly Record<string, unknown>[],
  ): Promise<DeliveryReceipt> {
    if (session.closing || session.wire.ended) throw new InputNotSent(harness, "send", "the ACP connection is closed");
    const turn: Turn = {
      number: ++session.lastTurn,
      text,
      ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
    };
    const at = Date.now();
    if (session.active) {
      session.queue.push(turn);
      return { status: "queued", turn: turn.number, at };
    }
    await run(session, turn);
    return { status: "started", turn: turn.number, at };
  }

  return {
    contextChannels: { turnContext: true, emptyStart: true },

    async start(plan: StartOptions) {
      const effort = plan.effort ?? instance.effort ?? options.effort;
      validate("start", plan, effort);
      const attachments = await resolveImageAttachments("start", plan.prompt.attachments);
      const session = await open("start", realPlace(plan.cwd ?? process.cwd()), plan, plan.model ?? instance.model, effort);
      const id = sessionId(harness, session.wire.nativeId);
      try { await plan.named?.(id); } catch (error) {
        await closeSession(session);
        throw error;
      }
      const text = plan.prompt.sections.map(({ text }) => text).join("\n\n");
      try {
        const first = text.trim() || attachments.length > 0 ? await deliver(session, text, attachments) : undefined;
        return { session: id, mode: "ask", ...(first ? { first } : {}) };
      } catch (error) {
        await closeSession(session);
        forgetClosed(session);
        throw error;
      }
    },

    async resume(id, plan = {}) {
      validate("resume", plan, plan.effort);
      const attachments = await resolveImageAttachments("resume", plan.prompt?.attachments);
      // Each caller's explicit prompt belongs to its own resume invocation.
      while (resuming.has(id.native)) await resuming.get(id.native);
      if (disposed) throw unavailable("resume", "the control side is closed");
      const work = (async () => {
        let session = sessions.get(id.native);
        if (session?.closing) await session.closing;
        if (session && !session.ended) {
          if (plan.box) throw unsupported("resume", LIVE_PROCESS_REFUSAL);
          if (plan.reverse) session.permissions.setReverse(plan.reverse);
        } else {
          const former = remembered.get(id.native);
          const cwd = plan.cwd === undefined ? former?.cwd : realPlace(plan.cwd);
          if (!cwd || (former && cwd !== former.cwd)) throw unavailable("resume", "DeepSeek requires the original working directory");
          session = await open("resume", cwd, plan, plan.model ?? former?.model ?? instance.model, plan.effort ?? former?.effort, id.native);
        }
        const text = plan.prompt?.sections.map(({ text }) => text).join("\n\n") ?? "";
        if (text.trim() || attachments.length > 0) await deliver(session, text, attachments);
      })();
      resuming.set(id.native, work);
      try { await work; } finally { resuming.delete(id.native); }
    },

    async attachIdle(id, plan) {
      validate("resume", plan, plan.effort);
      const existing = sessions.get(id.native);
      if ((existing && !existing.ended) || existing?.closing || resuming.has(id.native)) {
        throw unavailable("resume", "the session already has a live process or launch in progress");
      }
      const work = (async () => {
        const former = remembered.get(id.native);
        const cwd = plan.cwd === undefined ? former?.cwd : realPlace(plan.cwd);
        if (!cwd || (former && cwd !== former.cwd)) {
          throw unavailable("resume", "DeepSeek requires the original working directory");
        }
        // `dsh` holds a kernel flock write lease on the session directory, so `session/resume`
        // refuses any live external writer and returns an idle session with no prompt sent.
        await open("resume", cwd, plan, plan.model ?? former?.model ?? instance.model, plan.effort ?? former?.effort, id.native);
      })();
      resuming.set(id.native, work);
      try { await work; } finally {
        if (resuming.get(id.native) === work) resuming.delete(id.native);
      }
    },

    async send(id, message, plan) {
      if (plan?.into === "turn") throw unsupported("send", "DeepSeek cannot insert a prompt into a running turn");
      const attachments = await resolveImageAttachments("send", plan?.attachments);
      const session = sessions.get(id.native);
      if (!session) throw new InputNotSent(harness, "send", "there is no live DeepSeek session");
      return deliver(session, message, attachments);
    },

    async interrupt(id) {
      const session = sessions.get(id.native);
      const turn = session?.active;
      if (!session || session.closing || !turn?.done) throw unavailable("interrupt", "there is no running turn");
      session.wire.cancel();
      session.cancelPermissions();
      const cancelled = await beforeDeadline(turn.done, options.cancelGraceMs ?? CANCEL_GRACE_MS, () => {
        void closeSession(session, true);
        return false;
      });
      if (!cancelled) throw unavailable("interrupt", "DeepSeek did not confirm the cancel");
    },

    async ask() {
      throw unsupported(
        "ask",
        "DeepSeek has no structured output: niwa asks a DeepSeek session through a request, which the session answers with niwa's `submit-answer` action",
      );
    },

    async *life(id) {
      const session = sessions.get(id.native);
      if (!session) throw unavailable("life", "there is no DeepSeek session");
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

    async close(id) {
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
      sessions.clear();
      remembered.clear();
    },
  };
}
