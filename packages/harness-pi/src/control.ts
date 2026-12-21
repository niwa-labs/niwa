/**
 * The pi control side: how niwa starts, steers and stops pi's sessions.
 *
 * pi speaks its own dialect, and this side speaks it and nothing else. In its RPC mode pi reads
 * one JSON object per line from stdin and writes one JSON object per line to stdout:
 *
 * - a **request** goes out as `{ "type": "<command>", "id": "<n>", ... }`;
 * - its **answer** comes back as `{ "type": "response", "command": "<command>", "success": true, "data"?: ... }`,
 *   or with `"success": false` and an `"error"`;
 * - everything else on stdout is an **event** of pi's own: `agent_start`, `agent_end`,
 *   `message_start`, `tool_execution_start` and the rest.
 *
 * pi has no greeting, so the first request is the proof that it is there: `get_state` answers with
 * the id and the file of the session, and those two are the identity of the session.
 *
 * The turns of niwa are pi's runs: from `agent_start` to `agent_end`. A run that pi retries, or runs
 * again after compacting its context, is the same turn: an `agent_end` that ends a run for good holds
 * the turn open until pi says it settled, announces a compaction (which holds it until that ends), or
 * a short wait passes with nothing said. The `turn_start` and
 * `turn_end` of pi are the inner steps of a run — one per request to the model — and they are not
 * the turns of niwa, so they are not what this side reports.
 *
 * What the RPC mode really supports, and so what this side declares:
 *
 * - **start**: a session is a pi process, and it is started with `--mode rpc`.
 * - **send**: a message is delivered with pi's `prompt`. Niwa queues standalone prompts until
 *   the previous run settles. A caller can also steer into the running turn.
 * - **interrupt**: pi's `abort` stops the run in flight.
 * - **resume**: a session is opened again by starting pi with `--session <file>`, the file pi
 *   itself named. `--resume` and `--continue` are not used: they open a picker or a guess, and
 *   the picker is a person, which a control side has not got.
 * - **ask**: pi asks its questions through its own extension protocol, not through this dialect, so
 *   this side's own `ask` is refused. A session is asked the other way: it is given niwa's
 *   `submit-answer` action (see below) and answers the question put to it by calling that.
 * - **reverse requests**: pi has no permission requests of its own; an extension that gates a tool
 *   asks through the same dialogs as any other question. A session given a `reverse` handler
 *   routes every dialog (`select`, `confirm`, `input`, `editor`) to it as a question.
 * - **structuredOutput**: pi's events carry pi's messages, not a structured result.
 * - **niwa's tools**: pi's RPC mode takes no MCP server, but an extension of pi can register one. A
 *   session given servers is started with `--extension` of this package's own (`mcp/extension.ts`) and
 *   the servers in its environment; the extension registers them, and their tools are pi's tools,
 *   `mcp__<server>__<tool>`. The servers are fixed when the process starts: a resume of a process
 *   that is held cannot change them.
 */

import { existsSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertNever, OptionIdSchema, optionalJsonOf, pickedOptions } from "@niwa-labs/core";
import type { Answer, Question, QuestionOption } from "@niwa-labs/core";
import {
  InputNotSent,
  InputPossiblySent,
  LifeEventHub,
  SystemAppendStore,
  classifyHttpStatus,
  classifyStructuredError,
  deliveredFailure,
  describeToolsMode,
  modeOf,
  modelName,
  NIWA_SESSION_ENV,
  normalizeSystemAppend,
  readBoundedImageFile,
  requireAttachments,
  requireLaunch,
  sessionId as makeSessionId,
  turnFailure,
  Unavailable,
  Unsupported,
  unknownVariantSigns,
} from "@niwa-labs/harness";
import type {
  AskAnswer,
  AskOptions,
  CompactOptions,
  CompactResult,
  ForkOptions,
  ForkResult,
  CompactionTrigger,
  DeliveryReceipt,
  HarnessId,
  HarnessModel,
  LaunchCapabilities,
  LifeEvent,
  McpServerSpec,
  ModelName,
  Prompt,
  PromptAttachment,
  ResumeOptions,
  ReverseHandler,
  SendOptions,
  SessionControl,
  SessionId,
  SessionMode,
  SessionState,
  StartOptions,
  StartedSession,
  ToolsMode,
  TurnFailure,
  TurnFailureKind,
  TurnOutcome,
  TurnUsage,
  VisibleActions,
} from "@niwa-labs/harness";
import { LIVE_PROCESS_REFUSAL, spawnAgent, stopProcessGroup } from "@niwa-labs/sandbox";
import type { AgentProcess } from "@niwa-labs/sandbox";
import { z } from "zod";
import { PI_INSTANCE_ENV } from "./insert/insert.ts";
import { piBlockOf } from "./options.ts";
import { piToolShape } from "./tools.ts";
import { PI_MCP_SERVERS_ENV, encodeServers, piToolPattern } from "./mcp/servers.ts";
import { AssistantMessageSchema, ImageContentSchema } from "./protocol/messages.ts";
import { PI_PROTOCOL, PiCommandSchema, RequestIdSchema, describeUnknown, parseLine, unknownVariantName } from "./protocol/index.ts";
import type {
  PiUnknownVariant,
  DialogId,
  DialogRequest,
  Model as PiModel,
  PiCommandFields,
  PiCommandName,
  PiEvent,
  PiIncoming,
  PiJson,
  PiOutgoing,
  PiUiReply,
  PiUiResponse,
  RequestId,
  ResponseCommand,
  SessionState as PiSessionState,
  SuccessResponse,
} from "./protocol/index.ts";

/**
 * Why a name cannot be handed to pi's `--tools`, or `undefined` when it can.
 *
 * pi reads each entry of the list as a pattern of its own language: `*` matches any characters, a
 * leading `+` or `-` adds to or removes from the default selection, and `mcp__` addresses the tools
 * of its MCP servers. Only a plain name selects exactly that tool, which is all an allow-list of
 * niwa may promise.
 */
function unliteralToolName(name: string): string | undefined {
  if (name.trim() !== name || name === "") return "it is empty or has blank edges";
  if (/[\s,*]/.test(name)) return "pi reads `,`, `*` and blanks as the syntax of its own selection";
  if (name.startsWith("+") || name.startsWith("-")) return "pi reads a leading `+` or `-` as an edit of its defaults";
  if (name.startsWith("mcp__")) return "the tools of MCP servers are not tools of pi's own";
  return undefined;
}

/**
 * pi's flags for an allow-list of its own tools (`docs/cli.md`): `--tools` replaces the selection
 * with exactly the tools named, built-in, extension or custom, but it keeps every MCP tool unless
 * an entry names MCP tools itself (`mcp__<server>__*`), which then are the only MCP tools kept.
 *
 * `served` are the patterns of the MCP servers niwa gives the session: they go into the list, so
 * the list holds exactly the tools named and those of niwa's servers, and no other MCP tool. With
 * none, `--no-mcp` goes with the list; with no tool named either, `--no-tools` starts with every
 * tool off, the extensions and MCP servers pi loads by itself among them: those are pi's, not niwa's.
 *
 * A name pi would read as a pattern is refused with `Unsupported`: the list would reach more tools
 * than niwa named.
 */
export function piToolFlags(
  harness: HarnessId,
  ability: "start" | "resume" | "fork",
  allow: readonly string[],
  served: readonly string[] = [],
): string[] {
  for (const name of allow) {
    const why = unliteralToolName(name);
    if (why !== undefined) {
      throw new Unsupported(harness, "control", ability, `${describeToolsMode({ allow })}: "${name}" cannot be named to pi exactly: ${why}`);
    }
  }
  if (served.length > 0) return ["--tools", [...allow, ...served].join(",")];
  return allow.length === 0 ? ["--no-tools"] : ["--tools", allow.join(","), "--no-mcp"];
}

/**
 * The flags for a tool mode. `servers` are the MCP servers niwa gives the session: the tools of
 * them are the tools of niwa.
 *
 * `niwa-only` switches off pi's built-in tools and keeps the tools of niwa's servers alone, so the
 * list names their pattern: pi's other MCP servers and the tools of its other extensions go with
 * the built-in ones. When `options.codemode` is `true` and at least one server is present, pi's
 * built-in QuickJS `codemode` tool is included alongside the served MCP patterns while local file
 * and shell built-ins remain disabled. With no server there is no tool of niwa, and the session
 * has none at all.
 */
export function piToolsModeFlags(
  harness: HarnessId,
  ability: "start" | "resume" | "fork",
  tools: ToolsMode | undefined,
  servers: readonly McpServerSpec[] = [],
  options?: { readonly codemode?: boolean },
): string[] {
  if (tools === undefined || tools === "all") return [];
  const served = servers.map((server) => piToolPattern(server.name));
  if (tools === "niwa-only") {
    if (served.length === 0) return ["--no-tools"];
    const allowed = options?.codemode === true ? [...served, "codemode"] : served;
    return ["--no-builtin-tools", "--tools", allowed.join(",")];
  }
  return piToolFlags(harness, ability, tools.allow, served);
}

/**
 * Why a name cannot be handed to pi's `--exclude-tools`, or `undefined` when it can.
 *
 * pi splits `--exclude-tools` on commas, trims blanks, and treats `*` as a wildcard, applying the
 * denylist to built-in, extension, and MCP tools alike. Only a plain literal name disables exactly
 * that tool.
 */
function unliteralExcludeToolName(name: string): string | undefined {
  if (name.trim() !== name || name === "") return "it is empty or has blank edges";
  if (/[\s,*]/.test(name)) return "pi reads `,`, `*` and blanks as the syntax of its own selection";
  return undefined;
}

/** pi's `--exclude-tools` flags for individually disabled tools, refusing wildcard patterns. */
export function piExcludeToolFlags(
  harness: HarnessId,
  ability: "start" | "resume" | "fork",
  disabledTools: readonly string[] = [],
): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const name of disabledTools) {
    const why = unliteralExcludeToolName(name);
    if (why !== undefined) {
      throw new Unsupported(harness, "control", ability, `disabledTools [${disabledTools.join(", ")}]: "${name}" cannot be named to pi exactly: ${why}`);
    }
    if (seen.has(name)) continue;
    seen.add(name);
    unique.push(name);
  }
  return unique.length === 0 ? [] : ["--exclude-tools", unique.join(",")];
}

/**
 * Resolve `systemAppend` into a literal argument for pi's `--append-system-prompt`.
 *
 * pi's `resolvePromptInput` reads `--append-system-prompt` from disk when the argument matches an
 * existing filesystem path relative to `cwd`. Guard against accidental file reads by adding a
 * trailing newline when `text` collides with a path on disk; normal text passes through verbatim.
 */
function piSystemAppendArg(harness: HarnessId, ability: "start" | "resume" | "fork", cwd: string, text: string): string {
  if (!existsSync(resolve(cwd, text))) return text;
  const literal = `${text}\n`;
  if (!existsSync(resolve(cwd, literal))) return literal;
  throw new Unsupported(
    harness,
    "control",
    ability,
    "systemAppend matches an existing filesystem path that pi would read as a file instead of literal text",
  );
}

/**
 * Why pi cannot be given a server exactly as niwa describes it, or `undefined` when it can.
 *
 * The server goes to pi as an entry of its `mcpServers`, which pi reads with a syntax of its own: a
 * name is made of letters, digits, `_` and `-`, and two names that differ only in `-` and `_` are
 * one server; a leading `~/` of the command or an argument names the home directory; a value of the
 * environment may hold `${NAME}` and may be a `!command` to run. A server that pi would read
 * otherwise than niwa wrote it is refused, so a session never gets other tools than it was promised.
 */
function unliteralServer(server: McpServerSpec): string | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(server.name)) return `the server name "${server.name}" is not made of letters, digits, \`_\` and \`-\``;
  for (const word of [server.command, ...server.args]) {
    if (word.startsWith("~/")) return `pi reads a leading \`~/\` of "${word}" as its home directory`;
  }
  for (const [name, value] of Object.entries(server.env)) {
    if (value.startsWith("!") || value.includes("${")) return `pi would expand the value of ${name} as its own syntax`;
  }
  return undefined;
}

/** The refusal of a set of servers pi would not read as niwa wrote them, or nothing. */
function refuseServers(harness: HarnessId, ability: "start" | "resume" | "fork", servers: readonly McpServerSpec[]): void {
  const seen = new Map<string, string>();
  for (const server of servers) {
    const why = unliteralServer(server);
    if (why !== undefined) throw new Unsupported(harness, "control", ability, `MCP server "${server.name}": ${why}`);
    const key = server.name.replace(/-/g, "_");
    const other = seen.get(key);
    if (other !== undefined) {
      throw new Unsupported(harness, "control", ability, `MCP servers "${other}" and "${server.name}" are one server to pi: its names differ only in \`-\` and \`_\``);
    }
    seen.set(key, server.name);
  }
}

/** The extension that registers a session's servers with pi: the file pi loads with `-e`. */
const TOOLS_EXTENSION = fileURLToPath(new URL("./mcp/extension.ts", import.meta.url));

/**
 * What a pi session takes at launch: a model by `--model`, a thinking level by `--thinking`. pi has
 * no modes and never asks, which is `full`: an instance sets it as its default, since every
 * harness's default is `auto`.
 */
export const PI_LAUNCH: LaunchCapabilities = {
  model: true,
  effort: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  modes: ["full"],
};

/** What this side can do, as pi's RPC mode really is. */
export const PI_CONTROL_CAPABILITIES = {
  start: true,
  resume: true,
  send: true,
  interrupt: true,
  compact: true,
  fork: true,
  ask: true,
  structuredOutput: false,
} as const;

const PI_ATTACHMENTS = { image: true, file: false } as const;
type PiImageContent = z.output<typeof ImageContentSchema>;

function validatePiAttachments(
  harness: HarnessId,
  ability: "start" | "resume" | "send",
  attachments: readonly PromptAttachment[] | undefined,
): void {
  requireAttachments(harness, ability, PI_ATTACHMENTS, attachments);
  for (const attachment of attachments ?? []) {
    if ("artifact" in attachment.source) {
      throw new Unsupported(harness, "control", ability, "artifact attachments must be resolved to path or base64 before delivery");
    }
  }
}

async function resolvePiImages(
  harness: HarnessId,
  ability: "start" | "resume" | "send",
  cwd: string,
  attachments: readonly PromptAttachment[] | undefined,
): Promise<readonly PiImageContent[] | undefined> {
  validatePiAttachments(harness, ability, attachments);
  if (attachments === undefined || attachments.length === 0) return undefined;
  const images: PiImageContent[] = [];
  for (const attachment of attachments) {
    if ("base64" in attachment.source) {
      images.push(ImageContentSchema.parse({ type: "image", data: attachment.source.base64, mimeType: attachment.source.mime }));
    } else if ("path" in attachment.source) {
      const target = resolve(cwd, attachment.source.path);
      const { base64, mime } = await readBoundedImageFile(harness, ability, target, {
        displayPath: attachment.source.path,
      });
      images.push(
        ImageContentSchema.parse({
          type: "image",
          data: base64,
          mimeType: mime,
        }),
      );
    }
  }
  return images;
}

/** The options of the pi control side. */
export interface PiControlOptions {
  /** The harness instance id: half of a session's identity. */
  readonly harness: string;
  /** The pi to run. A bare name is resolved through PATH; the default is `pi`. */
  readonly binary?: string;
  /** The model pi is asked for, in pi's own words. */
  readonly model?: string;
  /** The thinking level, when the caller does not choose one per start. */
  readonly effort?: string;
  /** The working mode, when the caller does not choose one per start. pi has only `full`, so an instance sets it. */
  readonly mode?: SessionMode;
  /** The directory the sessions are worked in. */
  readonly cwd?: string;
  /** pi's own home: its sessions live in `<home>/sessions`. */
  readonly home?: string;
  /** How long one request waits for its answer, in milliseconds. */
  readonly callTimeoutMs?: number;
  /** How long an explicit compaction request waits for its answer, in milliseconds. */
  readonly compactTimeoutMs?: number;
  /** How long a turn waits for its end, in milliseconds. */
  readonly turnTimeoutMs?: number;
  /** How long a graceful stop waits before the hard kill, in milliseconds. */
  readonly stopGraceMs?: number;
  /**
   * How long a turn is held open after a run ends for good, in milliseconds, for pi to say that a
   * compaction is under way or that it has settled. Default: 250.
   */
  readonly settleMs?: number;
  /** The environment pi is run in, on top of niwa's own. */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Expose pi's built-in QuickJS `codemode` tool alongside served MCP tools in `niwa-only` mode
   * while keeping local file and shell built-ins disabled. Default: `false`.
   */
  readonly codemode?: boolean;
}
/** A `SessionControl` that also owns the processes it started. */
export interface PiSessionControl extends SessionControl {
  /** Stops a session and lets it go: the contract's release of one session. */
  close(id: SessionId): Promise<void>;

  /** Stops a session and the process it owns. */
  stop(id: SessionId): Promise<void>;
  /** Stops every session this control side owns. */
  dispose(): Promise<void>;
}

const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const DEFAULT_COMPACT_TIMEOUT_MS = 180_000;
const DEFAULT_STOP_GRACE_MS = 2_000;
const DEFAULT_SETTLE_MS = 250;
/** The most bytes one line of the wire may hold. */
const MAX_LINE_BYTES = 64 * 1024 * 1024;
/** How much of stderr is kept to explain a death. */
const STDERR_TAIL_CHARS = 2_000;

/** How pi is told to queue a message that comes while it works. */
/** What pi did with a prompt. */
type Disposition = "started" | "queued" | "handled";

/** What became of a message put into a session: what pi did with it, and how it was asked to queue it. */
interface Delivery {
  readonly disposition: Disposition;
  readonly turnAtReply: number;
}

interface QueuedPrompt {
  readonly turn: number;
  readonly message: string;
  readonly images?: readonly PiImageContent[];
}

/** How a request ends: pi answered it, or the process went away before it did. */
type Settled =
  | { readonly kind: "answer"; readonly incoming: Extract<PiIncoming, { kind: "response" }>; readonly turnAtReply: number }
  | { readonly kind: "gone"; readonly error: string };

/** A dialog of pi, with the line it came in as. */
interface PendingDialog {
  readonly request: DialogRequest;
  readonly raw: PiJson;
}

/**
 * How a run ended, by how its last answer stopped: pi's `stop` is a run that finished, an error, an
 * abort or a cut for length is one that did not, and a run with no answer, or one that stopped in
 * a way this snapshot does not know, proves nothing.
 */
const PI_STRUCTURED_FAILURE_TAGS: Readonly<Record<string, TurnFailureKind>> = {
  // AWS Bedrock modeled error codes (`pi-ai` bedrock-converse-stream)
  throttlingexception: "rate-limit",
  toomanyrequestsexception: "rate-limit",
  serviceunavailableexception: "overloaded",
  modelnotreadyexception: "overloaded",
  internalserverexception: "overloaded",
  modeltimeoutexception: "overloaded",
  accessdeniedexception: "auth",
  unrecognizedclientexception: "auth",
  expiredtokenexception: "auth",
  // Provider structured error/stop codes beyond @niwa-labs/harness's base tag tables
  request_too_large: "context-limit",
  model_context_window_exceeded: "context-limit",
  context_length_exceeded: "context-limit",
  max_tokens: "context-limit",
  max_output_tokens: "context-limit",
  length: "context-limit",
  insufficient_credits: "quota",
  out_of_credits: "quota",
};

const PI_CONTEXT_LIMIT_STOP_REASONS = new Set([
  "model_context_window_exceeded",
  "context_length_exceeded",
  "context_window_exceeded",
  "max_tokens",
  "max_output_tokens",
  "length",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeFailureTag(tag: string): string {
  return tag.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function extractRetryAfterMs(raw: unknown): number | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const direct = raw["retryAfterMs"];
  if (typeof direct === "number" && Number.isFinite(direct)) return Math.max(0, Math.round(direct));
  for (const nested of ["error", "data"] as const) {
    const child = raw[nested];
    if (isPlainRecord(child)) {
      const found = extractRetryAfterMs(child);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function extractRetryable(raw: unknown): boolean | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (typeof raw["retryable"] === "boolean") return raw["retryable"];
  for (const nested of ["error", "data"] as const) {
    const child = raw[nested];
    if (isPlainRecord(child)) {
      const found = extractRetryable(child);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function classifyPiHttpStatus(
  status: number,
  options?: { readonly retryable?: boolean; readonly retryAfterMs?: number; readonly code?: string },
): TurnFailure | undefined {
  if (status === 413) return turnFailure("context-limit", { code: options?.code ?? "http:413" });
  return classifyHttpStatus(status, options);
}

function classifyPiDiagnosticFields(
  raw: unknown,
  siblingRetryAfterMs?: number,
  siblingRetryable?: boolean,
): TurnFailure | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const retryAfterMs = extractRetryAfterMs(raw) ?? siblingRetryAfterMs;
  const retryable = extractRetryable(raw) ?? siblingRetryable;

  // Inspect @niwa-labs/harness's base structured fields first (quota/auth/rate-limit/overloaded/context-limit/HTTP status).
  const base = classifyStructuredError(raw);
  if (base !== undefined) {
    // Upgrade HTTP 413 (request payload / prompt too large) from generic provider to context-limit.
    if (base.kind === "provider" && base.code === "http:413") {
      return turnFailure("context-limit", { code: "http:413" });
    }
    if (base.retryAfterMs === undefined && retryAfterMs !== undefined && (base.kind === "rate-limit" || base.kind === "overloaded")) {
      return turnFailure(base.kind, { retryAfterMs, code: base.code });
    }
    return base;
  }

  // Inspect structured Pi provider fields: Bedrock errorCode/name, Anthropic stringified HTTP status in details.reason, etc.
  const structuredTags: string[] = [];
  const collectTags = (obj: Record<string, unknown>, depth: number): void => {
    if (depth > 2) return;
    for (const key of ["providerErrorCode", "errorCode", "reason", "code", "type", "name"] as const) {
      const val = obj[key];
      if (typeof val === "string" && val.trim() !== "") structuredTags.push(val.trim());
    }
    for (const nested of ["attribution", "error", "data"] as const) {
      const child = obj[nested];
      if (isPlainRecord(child)) collectTags(child, depth + 1);
    }
  };
  collectTags(raw, 0);

  for (const tag of structuredTags) {
    const kind = PI_STRUCTURED_FAILURE_TAGS[normalizeFailureTag(tag)];
    if (kind === undefined) continue;
    if ((kind === "rate-limit" || kind === "overloaded") && retryable === false) {
      return turnFailure("provider", { code: tag });
    }
    return turnFailure(kind, {
      ...(kind === "rate-limit" || kind === "overloaded" ? { retryAfterMs } : {}),
      code: tag,
    });
  }

  // Anthropic thread fallback emits `details: { reason: String(error.status) }` (e.g. "429", "529", "413").
  const reason = raw["reason"];
  if (typeof reason === "string" && /^[1-5]\d\d$/.test(reason.trim())) {
    const status = Number(reason.trim());
    const fromStatus = classifyPiHttpStatus(status, { retryable, retryAfterMs, code: `http:${status}` });
    if (fromStatus !== undefined) return fromStatus;
  }

  return undefined;
}

/** Classify a failed Pi assistant message into a structured TurnFailure without regexing error text. */
export function piTurnFailure(
  answer: z.output<typeof AssistantMessageSchema> | undefined,
  fallbackCode?: string,
): TurnFailure {
  if (answer?.stopReason === "length") return turnFailure("context-limit", { code: "length" });
  if (answer?.stopReason === "aborted") return turnFailure("harness", { code: "aborted" });
  if (answer?.stopReason === "error") {
    const diagnostics = answer.diagnostics ?? [];
    for (let i = diagnostics.length - 1; i >= 0; i -= 1) {
      const diag = diagnostics[i];
      if (diag === undefined) continue;
      const detailsRetryAfter = extractRetryAfterMs(diag.details);
      const detailsRetryable = extractRetryable(diag.details);
      const errorRetryAfter = extractRetryAfterMs(diag.error);
      const errorRetryable = extractRetryable(diag.error);
      const fromError = classifyPiDiagnosticFields(diag.error, detailsRetryAfter, detailsRetryable);
      if (fromError !== undefined) return fromError;
      const fromDetails = classifyPiDiagnosticFields(diag.details, errorRetryAfter, errorRetryable);
      if (fromDetails !== undefined) return fromDetails;
    }
    const rawStop = answer.rawStopReason?.trim();
    if (rawStop !== undefined && rawStop !== "" && PI_CONTEXT_LIMIT_STOP_REASONS.has(normalizeFailureTag(rawStop))) {
      return turnFailure("context-limit", { code: rawStop });
    }
    return turnFailure("provider", { code: "assistant_error" });
  }
  return turnFailure("harness", { code: fallbackCode });
}

function outcomeOfRun(messages: readonly { readonly role: string; readonly stopReason?: string | undefined }[]): TurnOutcome {
  const answer = messages.findLast((message) => message.role === "assistant");
  switch (answer?.stopReason) {
    case "stop":
      return "completed";
    case "error":
    case "aborted":
    case "length":
      return "failed";
    default:
      return "unknown";
  }
}

/** The model pi says it runs, as `--model` takes it: `provider/id`, or the id alone when pi names no provider. */
function runningModel(state: PiSessionState): ModelName | undefined {
  const model = state.model;
  if (model === undefined || model.id === "") return undefined;
  return modelName(model.provider === undefined || model.provider === "" ? model.id : `${model.provider}/${model.id}`);
}

function modelIdOf(provider: string | undefined, id: string | undefined): ModelName | undefined {
  if (id === undefined || id === "") return undefined;
  return modelName(provider === undefined || provider === "" ? id : `${provider}/${id}`);
}

interface PiTurnUsageAccumulator {
  input: number;
  output: number;
  cachedRead: number;
  cachedWrite: number;
  thought: number;
  hasThought: boolean;
  total: number;
  costUsd: number;
  hasCost: boolean;
  model: ModelName | undefined;
  contextWindow: number | undefined;
}

function nonnegInt(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000_000) / 1_000_000_000;
}

/** Fold Usage payloads from all assistant messages in a Pi run into a single per-turn accumulator. */
function accumulatePiUsage(
  current: PiTurnUsageAccumulator | undefined,
  messages: readonly unknown[],
  fallbackModel: ModelName | undefined,
  contextWindow: number | undefined,
): PiTurnUsageAccumulator | undefined {
  let acc = current;
  for (const raw of messages) {
    const parsed = AssistantMessageSchema.safeParse(raw);
    if (!parsed.success || parsed.data.usage === undefined) continue;
    const u = parsed.data.usage;
    acc ??= {
      input: 0,
      output: 0,
      cachedRead: 0,
      cachedWrite: 0,
      thought: 0,
      hasThought: false,
      total: 0,
      costUsd: 0,
      hasCost: false,
      model: fallbackModel,
      contextWindow,
    };
    acc.input += nonnegInt(u.input);
    acc.output += nonnegInt(u.output);
    acc.cachedRead += nonnegInt(u.cacheRead);
    acc.cachedWrite += nonnegInt(u.cacheWrite);
    if (u.reasoning !== undefined) {
      acc.thought += nonnegInt(u.reasoning);
      acc.hasThought = true;
    }
    acc.total += nonnegInt(u.totalTokens);
    if (Number.isFinite(u.cost.total) && u.cost.total >= 0) {
      acc.costUsd = roundUsd(acc.costUsd + u.cost.total);
      acc.hasCost = true;
    }
    const msgModel = modelIdOf(parsed.data.provider, parsed.data.model);
    if (msgModel !== undefined) acc.model = msgModel;
    if (acc.contextWindow === undefined && contextWindow !== undefined) acc.contextWindow = contextWindow;
  }
  return acc;
}

function finalizePiUsage(acc: PiTurnUsageAccumulator | undefined): TurnUsage | undefined {
  if (acc === undefined) return undefined;
  return {
    input: acc.input,
    output: acc.output,
    cachedRead: acc.cachedRead,
    cachedWrite: acc.cachedWrite,
    ...(acc.hasThought ? { thought: acc.thought } : {}),
    total: acc.total,
    ...(acc.contextWindow !== undefined && acc.contextWindow > 0 ? { contextWindow: Math.round(acc.contextWindow) } : {}),
    ...(acc.hasCost ? { costUsd: acc.costUsd } : {}),
    ...(acc.model === undefined ? {} : { model: acc.model }),
    scope: "turn",
  };
}

function compactionTriggerOf(reason: "manual" | "threshold" | "overflow"): CompactionTrigger {
  if (reason === "manual") return "manual";
  if (reason === "overflow") return "overflow";
  return "auto";
}

function mapPiModels(models: readonly PiModel[], defaultModelId: string | undefined): HarnessModel[] {
  const out: HarnessModel[] = [];
  for (const model of models) {
    if (model.id === "") continue;
    const provider = model.provider !== undefined && model.provider !== "" ? model.provider : undefined;
    const id = provider === undefined ? model.id : `${provider}/${model.id}`;
    const isDefault = defaultModelId !== undefined && (id === defaultModelId || model.id === defaultModelId);
    out.push({
      id,
      ...(model.name !== undefined && model.name !== "" ? { name: model.name } : {}),
      ...(provider === undefined ? {} : { provider }),
      ...(model.contextWindow !== undefined && Number.isFinite(model.contextWindow) && model.contextWindow > 0
        ? { contextWindow: Math.round(model.contextWindow) }
        : {}),
      ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
      ...(isDefault ? { default: true } : {}),
    });
  }
  return out;
}

/** The text of a prompt, in pi's own way: the sections, one after another. */
function promptText(prompt: Prompt): string {
  return prompt.sections.map((section) => section.text).join("\n\n");
}

/** The session of one pi process. */
class LiveSession {
  readonly child: AgentProcess;
  readonly cwd: string;
  readonly life = new LifeEventHub();
  /** pi's own id of the session. */
  nativeId = "";
  /** The file of the session, as pi named it. */
  sessionFile: string | null = null;
  /** The model and context window pi currently reports for this session. */
  currentModel: ModelName | undefined;
  contextWindow: number | undefined;
  /** The runs niwa has seen; the running one, if any, has this number. */
  turn = 0;
  assigned = 0;
  starting: number | undefined;
  earlyPromptEvents: PiEvent[] | undefined;
  readonly queue: QueuedPrompt[] = [];
  answer = "";
  /** Whether a run is in flight. */
  busy = false;
  /** Whether the session is on its way out. */
  stopping = false;
  /** Whether the session is lost: the process is gone, or nothing it says can be trusted any more. */
  ended = false;
  /** Whether the process has been seen to close; only then is there nothing left to kill. */
  closed = false;
  /** The stop of the process, once one has begun: every stop of the session is this one. */
  stop: Promise<void> | undefined;
  /** Whether a run ended with the word that pi will retry it: the turn is still open until the retry runs or pi settles. */
  holding = false;
  /**
   * The wait after a run that ended for good: pi may still compact its context and run again for the
   * same request (an overflow it recovers from), which is the same turn. Cleared when the turn ends,
   * a compaction begins, or the next run starts.
   */
  settling: ReturnType<typeof setTimeout> | undefined;
  /** Whether the held turn is waiting for a compaction pi began, and the run that may follow it. */
  compacting = false;
  /** How the last run of the open turn ended, as that run's last answer said; the turn ends with it. */
  runOutcome: TurnOutcome | undefined;
  runDiagnostic: string | undefined;
  runFailure: TurnFailure | undefined;
  turnUsage: PiTurnUsageAccumulator | undefined;
  lastAutoRetryError: string | undefined;
  /** What stderr said, kept for the error that explains a death. */
  stderrTail = "";
  /** What stderr said during the current turn, attached to failed turn-ended events. */
  turnStderr = "";
  /** The host-authorized systemAppend this process was launched with, if any. */
  readonly systemAppend: string | undefined;
  /** Whether this process was launched with `codemode` enabled for `niwa-only` mode. */
  readonly codemode: boolean;
  /** The answers of pi that are waited for. */
  readonly pending = new Map<RequestId, (settled: Settled) => void>();
  /** The part of the wire that has not ended in a line yet. */
  buffer = "";
  /** The number of the next request. */
  nextId = 1;
  /** Where the dialogs of pi go, when the session has been given a place for them. */
  reverse: ReverseHandler | undefined;
  /** The dialogs waiting for an answer by pi's id of them, each aborted when pi stops waiting for it. */
  readonly dialogs = new Map<DialogId, AbortController>();
  /** The dialogs pi asked before it named the session: they wait for the name. */
  early: PendingDialog[] = [];

  constructor(
    child: AgentProcess,
    cwd: string,
    reverse: ReverseHandler | undefined,
    systemAppend: string | undefined = undefined,
    codemode = false,
  ) {
    this.child = child;
    this.cwd = cwd;
    this.reverse = reverse;
    this.systemAppend = systemAppend;
    this.codemode = codemode;
  }

  /** The process is gone: nobody waits for the dialogs, and their questions are closed. */
  abortDialogs(): void {
    for (const dialog of this.dialogs.values()) dialog.abort();
    this.dialogs.clear();
  }

  /** Tells the watchers of a sign of life. */
  emit(event: LifeEvent): void {
    this.life.emit(event);
  }

  /** Ends the stream of the signs of life. */
  finish(): void {
    this.life.close();
  }
}

/** pi answered a command with a failure: it did not take it. */
class PiRefusal extends Unavailable {}

/**
 * The pi control side.
 *
 * It runs pi in its RPC mode and speaks pi's dialect to it. Every session owns one pi process,
 * and this side owns them all: they are stopped when the side is disposed.
 */
export class PiControl implements PiSessionControl {
  /** Instruction channels this adapter installs: turn context, empty start, and native --append-system-prompt on start and cold resume. */
  readonly contextChannels = {
    turnContext: true,
    emptyStart: true,
    systemAppend: { start: true, coldResume: true },
  } as const;

  readonly #harness: HarnessId;
  readonly #options: PiControlOptions;
  readonly #codemode: boolean;
  readonly #sessions = new Map<string, LiveSession>();
  /** Every process this side owns, named or not yet named. */
  readonly #owned = new Set<LiveSession>();
  /** The file of every session this side has seen, so a session can be opened again. */
  readonly #files = new Map<string, string>();
  /** Launch-level settings remembered per session id for cold resume when omitted. */
  readonly #systemAppends = new SystemAppendStore();
  readonly #efforts = new Map<string, string>();
  readonly #tools = new Map<string, ToolsMode>();
  readonly #disabledTools = new Map<string, readonly string[]>();
  readonly #codemodes = new Map<string, boolean>();
  readonly #cwds = new Map<string, string>();
  /** The starts of processes that have not returned one yet: a dispose waits for them. */
  readonly #spawning = new Set<Promise<unknown>>();
  /** The last open of each session id: opens of one id run one after another. */
  readonly #exclusiveWork = new Map<string | LiveSession, Promise<void>>();
  static readonly #MODELS_CACHE_TTL_MS = 60_000;
  #cachedModels: { readonly models: readonly HarnessModel[]; readonly expiresAt: number } | undefined;
  #inflightModels: Promise<readonly HarnessModel[]> | undefined;
  #disposed = false;

  constructor(options: PiControlOptions) {
    this.#harness = options.harness as HarnessId;
    this.#options = options;
    this.#codemode = options.codemode === true;
  }

  /** The harness this side belongs to. */
  get harness(): HarnessId {
    return this.#harness;
  }

  /** What this side can do. */
  get capabilities(): typeof PI_CONTROL_CAPABILITIES {
    return PI_CONTROL_CAPABILITIES;
  }

  // -- the side -------------------------------------------------------------

  async start(options: StartOptions): Promise<StartedSession> {
    this.#requireOpen("start");
    this.#refuseSeen("start", options.visible, options.servers);
    const disabledTools = options.visible?.disabledTools ?? [];
    const requestedBlock = piBlockOf(options.blocks);
    const codemode = requestedBlock?.codemode ?? this.#codemode;
    const toolFlags = [
      ...piToolsModeFlags(this.#harness, "start", options.tools, options.servers, { codemode }),
      ...piExcludeToolFlags(this.#harness, "start", disabledTools),
    ];
    const mode = modeOf(options.mode, this.#options.mode, PI_LAUNCH);
    requireLaunch(this.#harness, PI_LAUNCH, {
      model: options.model ?? this.#options.model,
      effort: options.effort ?? this.#options.effort,
      mode,
    });
    const cwd = resolve(options.cwd ?? this.#options.cwd ?? process.cwd());
    const images = await resolvePiImages(this.#harness, "start", cwd, options.prompt.attachments);
    const systemAppend = normalizeSystemAppend(options.systemAppend);
    const systemAppendArg = systemAppend === undefined ? undefined : piSystemAppendArg(this.#harness, "start", cwd, systemAppend);
    // pi names the session in its answer to `get_state`, before any prompt.
    const session = await this.#spawn(cwd, undefined, "start", options.model, options.effort, toolFlags, systemAppend, systemAppendArg, codemode, options);
    await this.#publish(session, "start");
    this.#rememberLaunch(session.nativeId, {
      cwd,
      effort: options.effort,
      tools: options.tools,
      disabledTools,
      systemAppend,
      codemode,
    });
    const id = makeSessionId(this.#harness, session.nativeId);
    // The caller knows the session before its prompt goes: a start cut off while its first turn is
    // on the way still finds it. A session whose name could not be kept is given no work.
    try {
      await options.named?.(id);
    } catch (error) {
      this.#unpublish(session);
      await this.#stopSession(session);
      throw error;
    }
    // The prompt is the first turn, delivered like a send: the start waits for pi to take it,
    // never for the run to end.
    const text = promptText(options.prompt);
    if (text.trim().length === 0 && (images === undefined || images.length === 0)) return { session: id, mode };
    try {
      return { session: id, first: await this.#submit(session, text, undefined, images), mode };
    } catch (error) {
      // pi refused the first message: the session was never given its work, and nobody holds
      // its id to stop it later.
      this.#unpublish(session);
      await this.#stopSession(session);
      throw error;
    }
  }

  async resume(id: SessionId, options?: ResumeOptions): Promise<void> {
    this.#requireOpen("resume");
    this.#refuseSeen("resume", options?.visible, options?.servers);
    validatePiAttachments(this.#harness, "resume", options?.prompt?.attachments);
    const text = options?.prompt === undefined ? "" : promptText(options.prompt);
    // Only the opening of the process is serialized, never the run that follows: two resumes of one
    // id find one process, and a resume with a prompt does not hold up the next for the length of a turn.
    const { session, fresh } = await this.#exclusive(id.native, () => this.#open(id, options));
    const images = await resolvePiImages(this.#harness, "resume", session.cwd, options?.prompt?.attachments);
    if (fresh) await this.#firstTurn(session, text, images);
    else if (text.trim().length > 0 || (images !== undefined && images.length > 0)) {
      // The prompt is delivered like a send, never waited for: the resume returns once pi has
      // taken it, so a reverse request of its turn is answered while the turn runs.
      await this.#submit(session, text, undefined, images);
    }
  }

  /** The process that serves a session: the one that is held, or the one that opens its file. */
  async #open(id: SessionId, options: ResumeOptions | undefined): Promise<{ session: LiveSession; fresh: boolean }> {
    this.#requireOpen("resume");
    // A session whose process ended is remembered for its file only: it is not held, and a
    // resume that took it for held would report a session nothing is running.
    const known = this.#sessions.get(id.native);
    const held = known !== undefined && !known.ended && !known.stopping ? known : undefined;
    if (held !== undefined) {
      this.#systemAppends.assertLiveUnchanged(this.#harness, options, held.systemAppend);
      const requestedBlock = piBlockOf(options?.blocks);
      if (requestedBlock?.codemode !== undefined && requestedBlock.codemode !== held.codemode) {
        throw new Unsupported(this.#harness, "control", "resume", "cannot change codemode on a running pi process");
      }
      if (
        options?.tools !== undefined ||
        options?.box !== undefined ||
        (options?.servers ?? []).length > 0 ||
        (options?.visible?.disabledTools.length ?? 0) > 0
      ) {
        throw new Unsupported(this.#harness, "control", "resume", LIVE_PROCESS_REFUSAL);
      }
      // The one who resumes names where the dialogs go from now on.
      if (options?.reverse !== undefined) held.reverse = options.reverse;
      return { session: held, fresh: false };
    }
    const tools = options?.tools ?? this.#tools.get(id.native);
    const disabledTools = options?.visible !== undefined ? options.visible.disabledTools : (this.#disabledTools.get(id.native) ?? []);
    const requestedBlock = piBlockOf(options?.blocks);
    const codemode = requestedBlock?.codemode ?? this.#codemodes.get(id.native) ?? this.#codemode;
    const toolFlags = [
      ...piToolsModeFlags(this.#harness, "resume", tools, options?.servers, { codemode }),
      ...piExcludeToolFlags(this.#harness, "resume", disabledTools),
    ];
    requireLaunch(this.#harness, PI_LAUNCH, {
      mode: modeOf(options?.mode, this.#options.mode, PI_LAUNCH),
      effort: options?.effort,
    });
    // The directory the session was started in, when the caller says it, is where its file is
    // looked for and where pi is run again.
    const cwd = resolve(options?.cwd ?? this.#cwds.get(id.native) ?? this.#options.cwd ?? process.cwd());
    const systemAppend = this.#systemAppends.resolveColdResume(id.native, options);
    const systemAppendArg = systemAppend === undefined ? undefined : piSystemAppendArg(this.#harness, "resume", cwd, systemAppend);
    // A session is opened again by its file: pi's `--session`. The file is the one pi named,
    // and it is remembered; when it is not, it is looked for in the way pi names its files.
    // pi writes no file until a turn has run, so a remembered name proves nothing: the file must
    // be there, or the session cannot be opened again and the refusal says so.
    const remembered = this.#files.get(id.native);
    const file =
      remembered !== undefined && (await stat(remembered).then(() => true, () => false))
        ? remembered
        : await this.#findFile(id.native, cwd);
    if (file === undefined) {
      throw new Unavailable(
        this.#harness,
        "control",
        "resume",
        `the session "${id.native}" has no file to be opened again by: pi writes one only after a turn has run`,
      );
    }
    const effort = options?.effort ?? this.#efforts.get(id.native);
    const session = await this.#spawn(cwd, file, "resume", options?.model, effort, toolFlags, systemAppend, systemAppendArg, codemode, options ?? {});
    // pi opened the file it was given; a session it names otherwise is not the one that was
    // asked for, and holding it under the old id would continue a conversation that is not it.
    if (session.nativeId !== id.native) {
      await this.#stopSession(session);
      throw new Unavailable(
        this.#harness,
        "control",
        "resume",
        `pi opened the session "${session.nativeId}", not the session "${id.native}" that was asked for`,
      );
    }
    await this.#publish(session, "resume");
    this.#rememberLaunch(session.nativeId, {
      cwd,
      effort,
      tools,
      disabledTools,
      systemAppend,
      codemode,
    });
    return { session, fresh: true };
  }

  #rememberLaunch(
    nativeId: string,
    launch: {
      readonly cwd: string;
      readonly effort: string | undefined;
      readonly tools: ToolsMode | undefined;
      readonly disabledTools: readonly string[];
      readonly systemAppend: string | undefined;
      readonly codemode: boolean;
    },
  ): void {
    this.#cwds.set(nativeId, launch.cwd);
    if (launch.effort !== undefined) this.#efforts.set(nativeId, launch.effort);
    if (launch.tools !== undefined) this.#tools.set(nativeId, launch.tools);
    if (launch.disabledTools.length > 0) this.#disabledTools.set(nativeId, [...launch.disabledTools]);
    else this.#disabledTools.delete(nativeId);
    this.#codemodes.set(nativeId, launch.codemode);
    this.#systemAppends.remember(nativeId, launch.systemAppend);
  }

  /**
   * A message pi refused, or one that never left, was not sent; one written whose answer never came
   * may have started a run, and is not sent again.
   */
  async send(id: SessionId, message: string, options?: SendOptions): Promise<DeliveryReceipt> {
    validatePiAttachments(this.#harness, "send", options?.attachments);
    const session = this.#sessions.get(id.native);
    if (session === undefined || session.ended) {
      throw new InputNotSent(this.#harness, "send", `the session "${id.native}" is not held, or its pi process is gone`);
    }
    const images = await resolvePiImages(this.#harness, "send", session.cwd, options?.attachments);
    try {
      return await this.#submit(session, message, options, images);
    } catch (error) {
      if (error instanceof InputNotSent) throw error;
      if (error instanceof PiRefusal) throw new InputNotSent(this.#harness, "send", error.message);
      throw new InputPossiblySent(this.#harness, "send", error instanceof Error ? error.message : String(error));
    }
  }

  /** Reserve one turn per standalone prompt, including those still in Niwa's queue. */
  #submit(
    session: LiveSession,
    message: string,
    options?: SendOptions,
    images?: readonly PiImageContent[],
  ): Promise<DeliveryReceipt> {
    return this.#exclusive(session, async () => {
      if (session.ended || session.stopping) throw new InputNotSent(this.#harness, "send", this.#deathReason(session));
      const at = Date.now();
      const running = session.starting !== undefined || session.busy;
      const steer = options?.into === "turn";
      if (running && steer) return this.#steer(session, message, at, images);
      const entry: QueuedPrompt = { turn: ++session.assigned, message, ...(images === undefined ? {} : { images }) };
      if (running || session.queue.length > 0) {
        session.queue.push(entry);
        this.#drainQueue(session);
        return { status: "queued", turn: entry.turn, at };
      }
      try {
        return await this.#launchPrompt(session, entry, at);
      } catch (error) {
        if (!isBusyRefusal(error)) throw error;
        if (steer) return this.#steer(session, message, at, images);
        if (!session.busy) throw error;
        session.queue.push(entry);
        return { status: "queued", turn: entry.turn, at };
      } finally {
        this.#drainQueue(session);
      }
    });
  }

  async #launchPrompt(session: LiveSession, entry: QueuedPrompt, at: number): Promise<DeliveryReceipt> {
    session.earlyPromptEvents = [];
    try {
      const delivery = await this.#prompt(session, entry.message, false, entry.images);
      if (delivery.disposition === "queued") {
        throw new Error("pi unexpectedly queued a standalone prompt");
      }
      if (delivery.disposition === "started") session.starting = entry.turn;
      this.#replayPromptEvents(session);
      return delivery.disposition === "started"
        ? { status: "started", turn: entry.turn, at }
        : { status: "handled", at };
    } catch (error) {
      if (error instanceof PiRefusal) this.#replayPromptEvents(session);
      else await this.#stopSession(session);
      throw error;
    }
  }

  #replayPromptEvents(session: LiveSession): void {
    const early = session.earlyPromptEvents ?? [];
    session.earlyPromptEvents = undefined;
    for (const event of early) this.#handleEvent(session, event);
  }

  async #steer(session: LiveSession, message: string, at: number, images?: readonly PiImageContent[]): Promise<DeliveryReceipt> {
    const before = session.turn;
    const starting = session.starting;
    const delivery = await this.#prompt(session, message, true, images);
    if (delivery.disposition === "handled") return { status: "handled", at };
    if (delivery.disposition === "queued") {
      const turn = starting ?? delivery.turnAtReply;
      return { status: "delivered", ...(turn > 0 ? { turn } : {}), at };
    }
    const turn = session.turn !== before ? session.turn : (session.starting ??= ++session.assigned);
    return { status: "started", turn, at };
  }

  #discardQueue(session: LiveSession): void {
    for (const { turn } of session.queue.splice(0)) session.emit({ kind: "turn-discarded", turn });
  }

  #drainQueue(session: LiveSession): void {
    if (session.busy || session.starting !== undefined || session.queue.length === 0) return;
    void this.#exclusive(session, async () => {
      while (!session.busy && session.starting === undefined && !session.stopping && !session.ended) {
        const entry = session.queue.shift();
        if (entry === undefined) return;
        try {
          const receipt = await this.#launchPrompt(session, entry, Date.now());
          if (receipt.status === "handled") session.emit({ kind: "turn-discarded", turn: entry.turn });
        } catch (error) {
          if (isBusyRefusal(error) && session.busy) {
            session.queue.unshift(entry);
            return;
          }
          if (error instanceof PiRefusal) session.emit({ kind: "turn-discarded", turn: entry.turn });
        }
      }
    });
  }

  /**
   * One `prompt`, and what pi says it did: started a run, queued the message, or handled it with no
   * run. A pi that predates the dispositions says nothing, and the side's own reading of what it
   * asked for stands in.
   */
  async #prompt(
    session: LiveSession,
    message: string,
    steer: boolean,
    images?: readonly PiImageContent[],
  ): Promise<Delivery> {
    const response = await this.#call(session, "prompt", {
      message,
      ...(images !== undefined && images.length > 0 ? { images: [...images] } : {}),
      ...(steer ? { streamingBehavior: "steer" as const } : {}),
    });
    if (response.command !== "prompt") {
      throw new Unavailable(this.#harness, "control", "prompt", `pi answered "${response.command}" to the command "prompt"`);
    }
    return {
      disposition: response.data?.disposition ?? (steer ? "queued" : "started"),
      turnAtReply: response.turnAtReply,
    };
  }

  async interrupt(id: SessionId): Promise<void> {
    const session = this.#require(id, "interrupt");
    // A run that is interrupted no longer waits for its dialogs. pi is answered for each of them at
    // once, so that what blocks the run is let go of before `abort` waits for it.
    for (const [dialog, waiting] of session.dialogs) {
      session.dialogs.delete(dialog);
      this.#write(session, uiResponse(dialog, CANCELLED));
      waiting.abort();
    }
    await this.#exclusive(session, async () => {
      this.#discardQueue(session);
      await this.#call(session, "abort");
    });
  }

  async compact(id: SessionId, options?: CompactOptions): Promise<CompactResult> {
    this.#requireOpen("compact");
    const session = this.#require(id, "compact");
    return await this.#exclusive(session, async () => {
      if (session.ended || session.stopping) {
        throw new Unavailable(this.#harness, "control", "compact", this.#deathReason(session));
      }
      if (session.busy || session.starting !== undefined || session.queue.length > 0) {
        throw new Unavailable(
          this.#harness,
          "control",
          "compact",
          "cannot compact while a turn is running or queued",
        );
      }
      const timeoutMs =
        this.#options.compactTimeoutMs ?? this.#options.callTimeoutMs ?? DEFAULT_COMPACT_TIMEOUT_MS;
      const customInstructions = options?.customInstructions?.trim();
      const fields =
        customInstructions !== undefined && customInstructions.length > 0
          ? { customInstructions }
          : undefined;
      const response = await this.#callWithTimeout(session, "compact", timeoutMs, fields);
      if (response.command !== "compact") {
        throw new Unavailable(
          this.#harness,
          "control",
          "compact",
          `pi answered "${response.command}" to the command "compact"`,
        );
      }
      const tokensBefore =
        Number.isFinite(response.data.tokensBefore) && response.data.tokensBefore >= 0
          ? Math.round(response.data.tokensBefore)
          : undefined;
      const tokensAfter =
        response.data.estimatedTokensAfter !== undefined &&
        Number.isFinite(response.data.estimatedTokensAfter) &&
        response.data.estimatedTokensAfter >= 0
          ? Math.round(response.data.estimatedTokensAfter)
          : undefined;
      const summary = response.data.summary.trim().length > 0 ? response.data.summary : undefined;
      return {
        ...(summary === undefined ? {} : { summary }),
        ...(tokensBefore === undefined ? {} : { tokensBefore }),
        ...(tokensAfter === undefined ? {} : { tokensAfter }),
      };
    });
  }

  /**
   * Forks an idle pi session into a new independent warm child session without replacing or
   * disturbing the parent's live process.
   *
   * Pi's RPC `clone` (branch at current leafId) and `fork` (branch before a user-message entryId)
   * replace the active session inside the process that receives them. Spawning a separate pi
   * process opened on the parent's saved session file keeps the parent untouched and gives the
   * child its own process, authority, MCP servers, and event stream.
   */
  async fork(id: SessionId, options?: ForkOptions): Promise<ForkResult> {
    this.#requireOpen("fork");
    this.#refuseSeen("fork", options?.visible, options?.servers);
    const parent = this.#require(id, "fork");
    if (parent.ended || parent.stopping) {
      throw new Unavailable(this.#harness, "control", "fork", this.#deathReason(parent));
    }
    if (parent.busy || parent.starting !== undefined || parent.queue.length > 0) {
      throw new Unavailable(
        this.#harness,
        "control",
        "fork",
        "cannot fork while a turn is running or queued",
      );
    }
    const mode = modeOf(options?.mode, this.#options.mode, PI_LAUNCH);
    const effort = options?.effort ?? this.#efforts.get(id.native);
    const model = options?.model ?? this.#options.model;
    requireLaunch(this.#harness, PI_LAUNCH, { model, effort, mode });
    const tools = options?.tools ?? this.#tools.get(id.native);
    const disabledTools =
      options?.visible !== undefined ? options.visible.disabledTools : (this.#disabledTools.get(id.native) ?? []);
    const requestedBlock = piBlockOf(options?.blocks);
    const codemode = requestedBlock?.codemode ?? this.#codemodes.get(id.native) ?? this.#codemode;
    const toolFlags = [
      ...piToolsModeFlags(this.#harness, "fork", tools, options?.servers, { codemode }),
      ...piExcludeToolFlags(this.#harness, "fork", disabledTools),
    ];
    const cwd = resolve(options?.cwd ?? parent.cwd ?? this.#cwds.get(id.native) ?? this.#options.cwd ?? process.cwd());
    const systemAppend =
      options?.systemAppend !== undefined
        ? normalizeSystemAppend(options.systemAppend)
        : this.#systemAppends.get(id.native);
    const systemAppendArg =
      systemAppend === undefined ? undefined : piSystemAppendArg(this.#harness, "fork", cwd, systemAppend);

    const remembered = parent.sessionFile ?? this.#files.get(id.native);
    const parentFile =
      remembered !== undefined && (await stat(remembered).then(() => true, () => false))
        ? remembered
        : await this.#findFile(id.native, parent.cwd);
    if (parentFile === undefined) {
      throw new Unavailable(
        this.#harness,
        "control",
        "fork",
        `the session "${id.native}" has no file to fork from: pi writes one only after a turn has run`,
      );
    }

    const child = await this.#spawn(
      cwd,
      parentFile,
      "fork",
      options?.model,
      effort,
      toolFlags,
      systemAppend,
      systemAppendArg,
      codemode,
      options ?? {},
    );
    try {
      if (child.nativeId !== id.native) {
        throw new Unavailable(
          this.#harness,
          "control",
          "fork",
          `pi opened the session "${child.nativeId}", not the session "${id.native}" to fork`,
        );
      }
      const entryId = options?.at;
      if (entryId !== undefined) {
        const response = await this.#call(child, "fork", { entryId });
        if (response.command !== "fork") {
          throw new Unavailable(
            this.#harness,
            "control",
            "fork",
            `pi answered "${response.command}" to the command "fork"`,
          );
        }
        if (response.data.cancelled) {
          throw new Unavailable(this.#harness, "control", "fork", "pi cancelled the fork");
        }
      } else {
        const response = await this.#call(child, "clone");
        if (response.command !== "clone") {
          throw new Unavailable(
            this.#harness,
            "control",
            "fork",
            `pi answered "${response.command}" to the command "clone"`,
          );
        }
        if (response.data.cancelled) {
          throw new Unavailable(this.#harness, "control", "fork", "pi cancelled the clone");
        }
      }
      const nextState = await this.#state(child);
      const childNativeId = nextState.sessionId;
      if (childNativeId.length === 0) {
        throw new Unavailable(this.#harness, "control", "fork", "pi did not name the forked session");
      }
      if (childNativeId === id.native) {
        throw new Unavailable(
          this.#harness,
          "control",
          "fork",
          "pi did not create a distinct session id for the fork",
        );
      }
      child.nativeId = childNativeId;
      const running = runningModel(nextState);
      if (running !== undefined) {
        child.currentModel = running;
        child.emit({ kind: "model", model: running });
      }
      if (nextState.model?.contextWindow !== undefined && nextState.model.contextWindow > 0) {
        child.contextWindow = Math.round(nextState.model.contextWindow);
      }
      child.sessionFile = nextState.sessionFile ?? null;
      if (child.sessionFile !== null) this.#files.set(childNativeId, child.sessionFile);
      await this.#publish(child, "fork");
      this.#rememberLaunch(childNativeId, {
        cwd,
        effort,
        tools,
        disabledTools,
        systemAppend,
        codemode,
      });
      const childId = makeSessionId(this.#harness, childNativeId);
      try {
        await options?.named?.(childId);
      } catch (error) {
        this.#unpublish(child);
        await this.#stopSession(child);
        throw error;
      }
      return {
        session: childId,
        mode,
        ...(entryId === undefined ? {} : { at: entryId }),
      };
    } catch (error) {
      this.#unpublish(child);
      await this.#stopSession(child);
      throw error;
    }
  }

  async ask<T>(_id: SessionId, _options: AskOptions<T>): Promise<AskAnswer<T>> {
    throw new Unsupported(
      this.#harness,
      "control",
      "ask",
      "pi has no structured output: niwa asks a pi session through a request, which the session answers with niwa's `submit-answer` action",
    );
  }

  life(id: SessionId): AsyncIterable<LifeEvent> {
    return this.#require(id, "life").life.stream();
  }

  async state(id: SessionId): Promise<SessionState> {
    const session = this.#sessions.get(id.native);
    // A session that is not held, or whose process is gone, proves nothing about now.
    if (session === undefined || session.ended || session.stopping) return "unknown";
    return session.busy || session.starting !== undefined || session.earlyPromptEvents !== undefined ? "running" : "idle";
  }

  async listModels(): Promise<readonly HarnessModel[]> {
    if (this.#disposed) {
      throw new Unavailable(this.#harness, "control", "listModels", "the control side is disposed");
    }
    if (this.#cachedModels !== undefined && Date.now() < this.#cachedModels.expiresAt) {
      return this.#cachedModels.models;
    }
    if (this.#inflightModels !== undefined) {
      return this.#inflightModels;
    }
    const request = (async (): Promise<readonly HarnessModel[]> => {
      const live = [...this.#sessions.values()].find((session) => !session.ended && !session.stopping);
      let models: readonly HarnessModel[];
      if (live !== undefined) {
        const response = await this.#call(live, "get_available_models");
        if (response.command !== "get_available_models") {
          throw new Unavailable(this.#harness, "control", "listModels", `pi answered "${response.command}"`);
        }
        models = mapPiModels(response.data.models, this.#options.model ?? live.currentModel);
      } else {
        const cwd = resolve(this.#options.cwd ?? process.cwd());
        const ephemeral = await this.#spawnEphemeral(cwd);
        try {
          const response = await this.#call(ephemeral, "get_available_models");
          if (response.command !== "get_available_models") {
            throw new Unavailable(this.#harness, "control", "listModels", `pi answered "${response.command}"`);
          }
          models = mapPiModels(response.data.models, this.#options.model ?? ephemeral.currentModel);
        } finally {
          await this.#stopSession(ephemeral);
        }
      }
      if (!this.#disposed) {
        this.#cachedModels = { models, expiresAt: Date.now() + PiControl.#MODELS_CACHE_TTL_MS };
      }
      return models;
    })();
    this.#inflightModels = request;
    try {
      return await request;
    } finally {
      if (this.#inflightModels === request) this.#inflightModels = undefined;
    }
  }

  /** The release the shared contract names: stops this session's process and no other. */
  async close(id: SessionId): Promise<void> {
    await this.stop(id);
  }

  async stop(id: SessionId): Promise<void> {
    const session = this.#sessions.get(id.native);
    if (session === undefined) return;
    this.#unpublish(session);
    await this.#stopSession(session);
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#cachedModels = undefined;
    this.#inflightModels = undefined;
    this.#sessions.clear();
    this.#codemodes.clear();
    this.#systemAppends.clear();
    // A process that is still being started stops itself the moment it is returned, and the dispose
    // does not end before that has happened.
    await Promise.allSettled([...this.#spawning]);
    for (const session of [...this.#owned]) {
      await this.#stopSession(session);
    }
  }

  // -- the owner ------------------------------------------------------------

  /** A disposed side starts and opens nothing. */
  #requireOpen(ability: "start" | "resume" | "compact" | "fork"): void {
    if (this.#disposed) {
      throw new Unavailable(this.#harness, "control", ability, "the control side is disposed");
    }
  }

  /** Runs `work` once the earlier work for the same key has ended. */
  async #exclusive<T>(key: string | LiveSession, work: () => Promise<T>): Promise<T> {
    const previous = this.#exclusiveWork.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => mine);
    this.#exclusiveWork.set(key, tail);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.#exclusiveWork.get(key) === tail) this.#exclusiveWork.delete(key);
    }
  }

  /**
   * Makes a process the holder of the id pi named for it. A process that was started is held only
   * once its id is known to be the right one, and never in the place of another that is alive.
   */
  async #publish(session: LiveSession, ability: "start" | "resume" | "fork"): Promise<void> {
    const holder = this.#sessions.get(session.nativeId);
    const refusal =
      this.#disposed
        ? "the control side is disposed"
        : holder !== undefined && holder !== session && !holder.ended && !holder.stopping
          ? `another process of this side holds the session "${session.nativeId}"`
          : undefined;
    if (refusal !== undefined) {
      await this.#stopSession(session);
      throw new Unavailable(this.#harness, "control", ability, refusal);
    }
    this.#sessions.set(session.nativeId, session);
  }

  /** Lets go of the id a process holds, when it is the holder. */
  #unpublish(session: LiveSession): void {
    if (this.#sessions.get(session.nativeId) === session) this.#sessions.delete(session.nativeId);
  }

  // -- the session ----------------------------------------------------------

  /** The environment pi is run in. */
  #env(): Record<string, string> {
    // Every process of this side is niwa's: it says so, and which installation it belongs to, to the
    // extension inside it, so a session niwa started is not reported as one opened by hand.
    const env: Record<string, string> = { ...this.#options.env, [NIWA_SESSION_ENV]: "1", [PI_INSTANCE_ENV]: this.#harness };
    const home = this.#options.home;
    if (home !== undefined) {
      // pi reads its own home from the environment: its settings, its extensions and the
      // directory it keeps its sessions in. The name is pi's own. The sessions themselves are
      // left to pi: it keeps them in a directory named after the working directory, under
      // `<home>/sessions`, which is where the reading side looks for them.
      env.PI_CODING_AGENT_DIR = home;
    }
    return env;
  }

  /** The session of an id, or a complaint that there is none. */
  #require(id: SessionId, ability: string): LiveSession {
    const session = this.#sessions.get(id.native);
    if (session === undefined) {
      throw new Unavailable(
        this.#harness,
        "control",
        ability,
        `the session "${id.native}" is not held`,
      );
    }
    return session;
  }

  /**
   * Starts pi and waits until it says what its session is.
   *
   * The first request is `get_state`: pi has no greeting, and this is the answer that names the
   * session and its file. That file is what a later start opens again. The process is owned from the
   * moment it exists, but it is held under no id yet: the caller publishes it once it is the one
   * that was asked for.
   */
  #spawn(
    cwd: string,
    file: string | undefined,
    ability: "start" | "resume" | "fork",
    model: string | undefined,
    effort: string | undefined,
    toolFlags: readonly string[],
    systemAppend: string | undefined,
    systemAppendArg: string | undefined,
    codemode: boolean,
    plan: Pick<StartOptions, "env" | "box" | "reverse" | "servers">,
  ): Promise<LiveSession> {
    const starting = this.#launch(cwd, file, ability, model, effort, toolFlags, systemAppend, systemAppendArg, codemode, plan);
    this.#spawning.add(starting);
    const done = (): void => void this.#spawning.delete(starting);
    starting.then(done, done);
    return starting;
  }

  #spawnEphemeral(cwd: string): Promise<LiveSession> {
    const starting = this.#launchProcess(cwd, ["--mode", "rpc", "--no-session"], "listModels", undefined, false, {});
    this.#spawning.add(starting);
    const done = (): void => void this.#spawning.delete(starting);
    starting.then(done, done);
    return starting;
  }

  async #launchProcess(
    cwd: string,
    args: readonly string[],
    ability: "start" | "resume" | "fork" | "listModels",
    systemAppend: string | undefined,
    codemode: boolean,
    plan: Pick<StartOptions, "env" | "box" | "reverse" | "servers">,
  ): Promise<LiveSession> {
    const binary = this.#options.binary ?? "pi";
    const servers = plan.servers ?? [];
    const child = await spawnAgent({
      harness: this.#harness,
      program: binary,
      args: [...args],
      cwd,
      env: { ...this.#env(), ...(servers.length > 0 ? { [PI_MCP_SERVERS_ENV]: encodeServers(servers) } : {}), ...plan.env },
      detached: process.platform !== "win32",
      box: plan.box,
    });
    const session = new LiveSession(child, cwd, plan.reverse, systemAppend, codemode);
    this.#owned.add(session);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.#read(session, chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      session.stderrTail = (session.stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
      session.turnStderr = (session.turnStderr + chunk).slice(-STDERR_TAIL_CHARS);
    });
    child.on("error", (error: Error) => this.#gone(session, error));
    child.on("close", (code: number | null) => {
      session.closed = true;
      this.#gone(session, new Error(`pi: the process ended with code ${String(code)}`));
    });

    // A side disposed while the process was being started does not keep it: nobody could stop it later.
    if (this.#disposed) {
      await this.#stopSession(session);
      throw new Unavailable(this.#harness, "control", ability, "the control side is disposed");
    }
    return session;
  }

  async #launch(
    cwd: string,
    file: string | undefined,
    ability: "start" | "resume" | "fork",
    model: string | undefined,
    effort: string | undefined,
    toolFlags: readonly string[],
    systemAppend: string | undefined,
    systemAppendArg: string | undefined,
    codemode: boolean,
    plan: Pick<StartOptions, "env" | "box" | "reverse" | "servers">,
  ): Promise<LiveSession> {
    const args = ["--mode", "rpc"];
    if (file !== undefined) args.push("--session", file);
    const chosen = model ?? this.#options.model;
    if (chosen !== undefined) args.push("--model", chosen);
    const chosenEffort = effort ?? this.#options.effort;
    if (chosenEffort !== undefined) args.push("--thinking", chosenEffort);
    if (systemAppendArg !== undefined) args.push("--append-system-prompt", systemAppendArg);
    args.push(...toolFlags);
    // The tools of niwa are brought into pi by an extension of this one session, which registers the servers
    // it is given through the environment.
    const servers = plan.servers ?? [];
    if (servers.length > 0) args.push("--extension", TOOLS_EXTENSION);

    const session = await this.#launchProcess(cwd, args, ability, systemAppend, codemode, plan);

    try {
      const state = await this.#state(session);
      const native = state.sessionId;
      if (native.length === 0) {
        throw new Unavailable(this.#harness, "control", ability, "pi did not name its session");
      }
      session.nativeId = native;
      const running = runningModel(state);
      if (ability !== "fork" && running !== undefined) {
        session.currentModel = running;
        session.emit({ kind: "model", model: running });
      }
      if (state.model?.contextWindow !== undefined && state.model.contextWindow > 0) {
        session.contextWindow = Math.round(state.model.contextWindow);
      }
      session.sessionFile = state.sessionFile ?? null;
      // The file is remembered, so the session can be opened again by it.
      if (ability !== "fork" && session.sessionFile !== null) this.#files.set(native, session.sessionFile);
      // The dialogs pi asked before it named the session can be handed over now.
      const early = session.early;
      session.early = [];
      if (ability !== "fork") {
        for (const dialog of early) this.#answerDialog(session, dialog);
      }
      return session;
    } catch (error) {
      // pi refused to start, and it says why on stderr. The reason is part of the error.
      const reason = session.stderrTail.trim();
      await this.#stopSession(session);
      throw error instanceof Unavailable && reason === ""
        ? error
        : new Unavailable(
            this.#harness,
            "control",
            ability,
            reason === ""
              ? error instanceof Error
                ? error.message
                : String(error)
              : reason,
          );
    }
  }

  /**
   * Reads the wire of pi.
   *
   * The framing is strict: pi writes one JSON object per line, and a line ends at a newline and
   * nowhere else. So the reader splits on the newline alone, and never on a character that may
   * legitimately be inside a JSON string.
   */
  #read(session: LiveSession, chunk: string): void {
    // A session whose wire was given up on is read no more: what it still says proves nothing.
    if (session.ended) return;
    let buffer = session.buffer + chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      this.#handleLine(session, line.endsWith("\r") ? line.slice(0, -1) : line);
      newline = buffer.indexOf("\n");
    }
    session.buffer = buffer;
    if (session.buffer.length > MAX_LINE_BYTES) {
      // A line that never ends is not pi's. The session is lost, and it is said so; what is buffered
      // is let go of, and the process is ended: nothing reads it any more, and nobody could stop it
      // once the session is gone.
      session.buffer = "";
      this.#gone(session, new Error("pi: a line of the wire did not end"));
      void this.#stopSession(session);
    }
  }

  /** One line of the wire, understood. */
  #handleLine(session: LiveSession, line: string): void {
    if (line.trim().length === 0) return;
    const incoming = parseLine(line);
    switch (incoming.kind) {
      case "response": {
        // An answer settles exactly one request, by the id of its envelope, whatever its body is.
        const id = incoming.envelope.id;
        if (id === undefined) {
          // pi answers a line it could not read without an id, since it has none to echo.
          session.emit({
            kind: "activity",
            at: Date.now(),
            detail: `pi answered without an id: ${incoming.envelope.error ?? incoming.envelope.command ?? "no command"}`,
          });
          return;
        }
        const settle = session.pending.get(id);
        if (settle === undefined) return;
        session.pending.delete(id);
        // Use the count at this line. A later line in the same chunk can begin the queued turn.
        settle({ kind: "answer", incoming, turnAtReply: session.turn });
        return;
      }
      case "dialog":
        // A question of pi's: it waits for an answer, and nothing must make it wait forever.
        this.#answerDialog(session, { request: incoming.request, raw: incoming.raw });
        return;
      case "notice":
        // A notice says something to an interface (a status line, a title, a widget): niwa has none,
        // pi waits for no answer, and it is not a sign of the run.
        return;
      case "event":
        if (session.earlyPromptEvents !== undefined) session.earlyPromptEvents.push(incoming.event);
        else this.#handleEvent(session, incoming.event);
        return;
      case "extension-error":
        session.emit({
          kind: "activity",
          at: Date.now(),
          detail: `an extension of pi failed: ${incoming.error.extensionPath} (${incoming.error.event}): ${incoming.error.error}`,
        });
        return;
      case "unknown":
        this.#emitUnknown(session, incoming.variant);
        // A request pi made that this side cannot place still waits for an answer: it is refused.
        if (incoming.requestId !== undefined) this.#write(session, uiResponse(incoming.requestId, CANCELLED));
        return;
      case "unreadable":
        // A line that is not JSON is not pi's. It is ignored, as the protocol says it must be.
        session.emit({ kind: "activity", at: Date.now(), detail: incoming.reason });
        return;
      default:
        return assertNever(incoming, "pi line");
    }
  }

  /** A line this snapshot cannot place: the typed unknown, and the words of it in the log. */
  #emitUnknown(session: LiveSession, variant: PiUnknownVariant): void {
    for (const sign of unknownVariantSigns(Date.now(), PI_PROTOCOL, unknownVariantName(variant), variant.raw, describeUnknown(variant))) {
      session.emit(sign);
    }
  }

  /** The events of pi: the run, and the steps inside it. */
  #handleEvent(session: LiveSession, event: PiEvent): void {
    switch (event.type) {
      case "agent_start": {
        // A run that begins with nothing between it and the end of the last is the run of a message
        // that was queued: its own turn, after the one that ended.
        if (session.settling !== undefined) this.#endTurn(session);
        session.busy = true;
        if (session.holding) {
          // The run pi retries, or begins again after a compaction, is the turn that is still open.
          // Reset per-attempt outcome so a subsequent abort cannot report a stale prior attempt's failure.
          session.holding = false;
          session.compacting = false;
          session.runOutcome = undefined;
          session.runDiagnostic = undefined;
          session.runFailure = undefined;
          session.emit({ kind: "activity", at: Date.now(), detail: event.type });
          return;
        }
        session.turn = session.starting ?? ++session.assigned;
        session.starting = undefined;
        session.answer = "";
        session.runOutcome = undefined;
        session.runDiagnostic = undefined;
        session.runFailure = undefined;
        session.turnUsage = undefined;
        session.lastAutoRetryError = undefined;
        session.emit({ kind: "turn-started", turn: session.turn, at: Date.now() });
        return;
      }
      case "agent_end": {
        session.runOutcome = outcomeOfRun(event.messages);
        session.turnUsage = accumulatePiUsage(
          session.turnUsage,
          event.messages,
          session.currentModel,
          session.contextWindow,
        );
        const answer = AssistantMessageSchema.safeParse(event.messages.findLast((message) => message.role === "assistant"));
        const content = answer.success ? answer.data.content : undefined;
        session.answer = typeof content === "string" ? content
          : (content ?? []).flatMap((part) => part.type === "text" ? [part.text] : []).join("");
        if (session.runOutcome === "failed") {
          const parsedAnswer = answer.success ? answer.data : undefined;
          // pi itself ended the run as failed with a terminal stop reason on the agent's message:
          // the run was taken in and it is over. A message that did not read, or an abort pi
          // announces later, is not a settled failed turn.
          const settled =
            parsedAnswer?.stopReason === "error" ||
            parsedAnswer?.stopReason === "aborted" ||
            parsedAnswer?.stopReason === "length";
          const runFailure = piTurnFailure(parsedAnswer);
          session.runFailure = settled ? deliveredFailure(runFailure) : runFailure;
          session.runDiagnostic = parsedAnswer?.errorMessage ?? session.lastAutoRetryError;
        }
        if (event.willRetry === true) {
          // pi runs the same request again by itself: the turn goes on, and the session is not idle between the tries.
          session.holding = true;
          session.emit({ kind: "activity", at: Date.now(), detail: "agent_end (pi will retry)" });
          return;
        }
        // The run is over, but pi may compact its context and run the request again as part of the same
        // turn, saying so only after this event: the turn is held open for a moment, and ends when pi
        // settles, when nothing of the kind is announced, or when the compaction it announced ends.
        this.#settle(session);
        return;
      }
      case "agent_settled": {
        // pi says nothing more is coming, or gave up the retry it announced (an abort): the turn held open ends here.
        if (session.holding || session.settling !== undefined) {
          if ((session.runOutcome === undefined || session.runOutcome === "unknown") && event.aborted) {
            session.runOutcome = "failed";
            session.runFailure = turnFailure("harness", { code: "aborted" });
          }
          this.#endTurn(session, event.aborted ? "failed" : "unknown");
        } else session.emit({ kind: "activity", at: Date.now(), detail: event.type });
        return;
      }
      case "compaction_start": {
        session.emit({ kind: "activity", at: Date.now(), detail: event.type });
        // A compaction right after a run: the turn waits for it, and for the run that may follow.
        if (session.settling !== undefined) this.#awaitCompaction(session);
        return;
      }
      case "compaction_end": {
        const at = Date.now();
        if (!event.aborted && event.errorMessage === undefined) {
          const tokensBefore =
            event.result !== undefined && Number.isFinite(event.result.tokensBefore) && event.result.tokensBefore >= 0
              ? Math.round(event.result.tokensBefore)
              : undefined;
          const tokensAfter =
            event.result?.estimatedTokensAfter !== undefined &&
            Number.isFinite(event.result.estimatedTokensAfter) &&
            event.result.estimatedTokensAfter >= 0
              ? Math.round(event.result.estimatedTokensAfter)
              : undefined;
          session.emit({
            kind: "compaction",
            at,
            trigger: compactionTriggerOf(event.reason),
            ...(event.result?.summary === undefined ? {} : { summary: event.result.summary }),
            ...(tokensBefore === undefined ? {} : { tokensBefore }),
            ...(tokensAfter === undefined ? {} : { tokensAfter }),
          });
        }
        session.emit({ kind: "activity", at, detail: event.type });
        if (session.settling !== undefined) this.#awaitCompaction(session);
        if (!session.compacting) return;
        session.compacting = false;
        // pi runs the request again after the compaction (an overflow it recovered from): the turn is
        // still open until that run ends. A compaction that does not, ends the turn it was held for.
        if (event.willRetry && !event.aborted) session.holding = true;
        else {
          if ((session.runOutcome === undefined || session.runOutcome === "unknown") && event.aborted) {
            session.runOutcome = "failed";
            session.runFailure = turnFailure("harness", { code: "aborted" });
          }
          if (event.errorMessage !== undefined) {
            session.runDiagnostic ??= event.errorMessage;
          }
          this.#endTurn(session, event.aborted ? "failed" : "unknown");
        }
        return;
      }
      case "auto_retry_end": {
        if (!event.success && event.finalError !== undefined) {
          session.lastAutoRetryError = event.finalError;
        }
        session.emit({ kind: "activity", at: Date.now(), detail: event.type });
        return;
      }
      case "tool_execution_start": {
        const at = Date.now();
        if (event.toolName === "") {
          session.emit({ kind: "activity", at, detail: event.type });
          return;
        }
        const shape = piToolShape(event.toolName, event.args);
        const input = optionalJsonOf(event.args);
        session.emit({
          kind: "tool-call",
          at,
          ...(event.toolCallId === "" ? {} : { callId: event.toolCallId }),
          name: event.toolName,
          category: shape.category,
          ...(shape.target === undefined ? {} : { target: shape.target }),
          ...(shape.paths === undefined ? {} : { paths: shape.paths }),
          ...(input === undefined ? {} : { input }),
          detail: event.type,
        });
        return;
      }
      case "tool_execution_update": {
        const category = event.toolName === "" ? undefined : piToolShape(event.toolName, undefined).category;
        session.emit({
          kind: "activity",
          at: Date.now(),
          detail: event.type,
          ...(event.toolName === "" ? {} : { tool: event.toolName }),
          ...(category === undefined ? {} : { category }),
        });
        return;
      }
      case "tool_execution_end": {
        const category = event.toolName === "" ? undefined : piToolShape(event.toolName, undefined).category;
        const output = optionalJsonOf(event.result);
        session.emit({
          kind: "tool-result",
          at: Date.now(),
          ...(event.toolCallId === "" ? {} : { callId: event.toolCallId }),
          ...(event.toolName === "" ? {} : { name: event.toolName }),
          ...(category === undefined ? {} : { category }),
          ok: !event.isError,
          ...(output === undefined ? {} : { output }),
          detail: event.type,
        });
        return;
      }
      case "entry_appended": {
        if (event.entry.type === "model_change" && event.entry.modelId !== "") {
          const changed = modelName(event.entry.provider === "" ? event.entry.modelId : `${event.entry.provider}/${event.entry.modelId}`);
          session.currentModel = changed;
          session.emit({ kind: "model", model: changed });
        }
        session.emit({ kind: "activity", at: Date.now(), detail: event.type });
        return;
      }
      // Everything else is a step of the run, or something pi says about its session. Each is a sign
      // of life, named by its type, so that a session that is only thinking is not a session that is
      // hung. None of them is a turn of niwa: `turn_start` and `turn_end` are the steps of a run.
      case "turn_start":
      case "turn_end":
      case "message_start":
      case "message_update":
      case "message_end":
      case "queue_update":
      case "session_info_changed":
      case "thinking_level_changed":
      case "auto_retry_start":
      case "summarization_retry_scheduled":
      case "summarization_retry_attempt_start":
      case "summarization_retry_finished":
      case "bash_execution_update": {
        session.emit({ kind: "activity", at: Date.now(), detail: event.type });
        return;
      }
      default:
        return assertNever(event, "pi event");
    }
  }

  /** A run ended for good: the turn is held open for a moment, then ends if pi has not said more. */
  #settle(session: LiveSession): void {
    clearTimeout(session.settling);
    session.holding = false;
    session.settling = setTimeout(() => {
      session.settling = undefined;
      if (!session.ended) this.#endTurn(session);
    }, this.#options.settleMs ?? DEFAULT_SETTLE_MS);
  }

  /** pi began a compaction after a run: the turn is held until the compaction ends, with no time limit but the turn's own. */
  #awaitCompaction(session: LiveSession): void {
    clearTimeout(session.settling);
    session.settling = undefined;
    session.holding = true;
    session.compacting = true;
  }

  /**
   * The turn that is open ends: nothing of it is in flight any more. It ended as its last run said;
   * when no run said, `unaccounted` is what pi's closing word (an abort) proves.
   */
  #endTurn(session: LiveSession, unaccounted: TurnOutcome = "unknown"): void {
    const outcome = session.runOutcome ?? unaccounted;
    const diagnostic = outcome === "failed" ? (session.runDiagnostic ?? session.lastAutoRetryError) : undefined;
    const failure = outcome === "failed" ? session.runFailure : undefined;
    const usage = finalizePiUsage(session.turnUsage);
    const turnStderr = outcome === "failed" ? session.turnStderr.trim() : "";
    session.runOutcome = undefined;
    session.runDiagnostic = undefined;
    session.runFailure = undefined;
    session.turnUsage = undefined;
    session.lastAutoRetryError = undefined;
    session.turnStderr = "";
    clearTimeout(session.settling);
    session.settling = undefined;
    session.compacting = false;
    session.holding = false;
    session.busy = false;
    session.emit({
      kind: "turn-ended",
      turn: session.turn,
      at: Date.now(),
      outcome,
      answer: session.answer,
      ...(diagnostic === undefined ? {} : { diagnostic }),
      ...(failure === undefined ? {} : { failure }),
      ...(usage === undefined ? {} : { usage }),
      ...(turnStderr === "" ? {} : { stderr: turnStderr }),
    });
    this.#drainQueue(session);
  }

  /**
   * Answers a question of pi's.
   *
   * pi asks through its extension protocol: a dialog — a choice, a confirmation, a line of text —
   * waits for an answer, and a session that waits forever is a hung session. A session with a
   * place for its reverse requests hands the dialog over as a question and sends pi the answer;
   * a session without one has the dialog declined at once, said out loud as an activity with the
   * raw request kept in the detail.
   */
  #answerDialog(session: LiveSession, pending: PendingDialog): void {
    const { request, raw } = pending;
    const handler = session.reverse;
    if (handler === undefined) {
      session.emit({
        kind: "activity",
        at: Date.now(),
        detail: `pi asked: ${JSON.stringify(raw)}`,
      });
      // The answer is the one pi understands as a refusal: the dialog is cancelled.
      this.#write(session, uiResponse(request.id, CANCELLED));
      return;
    }
    if (session.nativeId === "") {
      session.early.push(pending);
      return;
    }
    void this.#routeDialog(session, handler, pending);
  }

  /** A dialog handed to the place the session's reverse requests go, and its answer sent to pi. */
  async #routeDialog(session: LiveSession, handler: ReverseHandler, pending: PendingDialog): Promise<void> {
    const { request, raw } = pending;
    const id = request.id;
    const dialog = dialogQuestion(request);
    if (dialog === undefined) {
      this.#write(session, uiResponse(id, CANCELLED));
      return;
    }
    const waiting = new AbortController();
    session.dialogs.set(id, waiting);
    // pi resolves a dialog with a timeout by itself: when it does, nobody waits for the answer, and
    // there is no answer to send.
    const timeout = dialogTimeout(request);
    const timer =
      timeout === undefined
        ? undefined
        : setTimeout(() => {
            session.dialogs.delete(id);
            waiting.abort();
          }, timeout);
    let answer: Answer;
    try {
      answer = await handler(makeSessionId(this.#harness, session.nativeId), {
        question: dialog.question,
        raw: { method: request.method, params: raw },
        signal: waiting.signal,
      });
    } catch {
      answer = { cancelled: true };
    } finally {
      clearTimeout(timer);
    }
    // A dialog that is no longer open was answered already (an interrupt) or pi gave it up (its timeout).
    if (session.ended || session.dialogs.get(id) !== waiting) return;
    session.dialogs.delete(id);
    this.#write(session, uiResponse(id, dialog.reply(answer)));
  }

  /** Writes a frame to pi. */
  #write(session: LiveSession, frame: PiOutgoing): void {
    session.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  /**
   * Asks pi to do something, and waits for its answer.
   *
   * pi answers a request with a response frame. A refusal is an outcome, not a crash: the answer
   * says so, and the side says so too. So is an answer this side cannot read: the request it
   * answers is settled by its id, and fails with the reason, instead of waiting for a timeout.
   */
  async #call<C extends PiCommandName & ResponseCommand>(
    session: LiveSession,
    command: C,
    ...args: {} extends PiCommandFields<C> ? [fields?: PiCommandFields<C>] : [fields: PiCommandFields<C>]
  ): Promise<SuccessResponse & { turnAtReply: number }> {
    return await this.#callWithTimeout(
      session,
      command,
      this.#options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
      args[0],
    );
  }

  async #callWithTimeout<C extends PiCommandName & ResponseCommand>(
    session: LiveSession,
    command: C,
    timeoutMs: number,
    fields?: PiCommandFields<C>,
  ): Promise<SuccessResponse & { turnAtReply: number }> {
    if (session.ended) {
      throw new Unavailable(this.#harness, "control", command, "the pi process is gone");
    }
    const id = RequestIdSchema.parse(String(session.nextId));
    session.nextId += 1;
    const answered = new Promise<Settled>((resolve) => {
      session.pending.set(id, resolve);
    });
    // What is written is checked against the commands pi has, so a frame that pi would not take does not leave.
    this.#write(session, PiCommandSchema.parse({ ...fields, type: command, id }));
    let settled: Settled;
    try {
      settled = await withTimeout(
        answered,
        timeoutMs,
        `pi: the command "${command}" took too long`,
      );
    } catch (error) {
      session.pending.delete(id);
      throw error;
    }
    if (settled.kind === "gone") {
      throw new Unavailable(this.#harness, "control", command, settled.error);
    }
    const { response, variant } = settled.incoming;
    if (response === undefined) {
      const detail = variant === undefined ? "an answer this side cannot read" : describeUnknown(variant);
      if (variant === undefined) session.emit({ kind: "activity", at: Date.now(), detail });
      else this.#emitUnknown(session, variant);
      throw new Unavailable(this.#harness, "control", command, detail);
    }
    // An answer to another command is neither this command's success nor its refusal.
    if (response.command !== command) {
      throw new Unavailable(
        this.#harness,
        "control",
        command,
        `pi answered "${response.command}" to the command "${command}"`,
      );
    }
    if (!response.success) {
      throw new PiRefusal(this.#harness, "control", command, response.error);
    }
    return { ...response, turnAtReply: settled.turnAtReply };
  }

  /** What pi says about its session: the identity of it is the id and the file. */
  async #state(session: LiveSession): Promise<PiSessionState> {
    const response = await this.#call(session, "get_state");
    if (response.command !== "get_state") {
      throw new Unavailable(this.#harness, "control", "get_state", `pi answered "${response.command}"`);
    }
    return response.data;
  }

  /** Why the process is gone, with what it said on stderr. */
  #deathReason(session: LiveSession): string {
    const tail = session.stderrTail.trim();
    return tail === "" ? "the pi process is gone" : `the pi process is gone: ${tail}`;
  }

  /** The process is gone: the session proves nothing about now. */
  #gone(session: LiveSession, reason: Error): void {
    if (session.ended) return;
    session.ended = true;
    session.busy = false;
    session.starting = undefined;
    session.earlyPromptEvents = undefined;
    session.holding = false;
    session.compacting = false;
    clearTimeout(session.settling);
    session.settling = undefined;
    session.abortDialogs();
    this.#discardQueue(session);
    for (const settle of session.pending.values()) {
      const tail = session.stderrTail.trim();
      settle({ kind: "gone", error: tail === "" ? reason.message : `${reason.message}: ${tail}` });
    }
    session.pending.clear();
    session.finish();
  }

  /**
   * What a request asks of the session's tools that pi cannot do is refused before a process is
   * started: a session promised niwa actions that no server brings would wait for a call that never
   * comes, a disabled tool name pi would read as a pattern is refused, and a server pi would read
   * otherwise than niwa wrote it would give the session other tools than it was promised.
   */
  #refuseSeen(
    ability: "start" | "resume" | "fork",
    visible: VisibleActions | undefined,
    servers: readonly McpServerSpec[] | undefined,
  ): void {
    if (visible !== undefined && visible.disabledTools.length > 0) {
      piExcludeToolFlags(this.#harness, ability, visible.disabledTools);
    }
    if (visible !== undefined && visible.actions.length > 0 && (servers ?? []).length === 0) {
      throw new Unsupported(this.#harness, "control", ability, "the session is to see niwa actions, but no MCP server was given to bring them into pi");
    }
    refuseServers(this.#harness, ability, servers ?? []);
  }

  /**
   * The prompt a resume carries into a session just opened, delivered like a send: the resume
   * returns once pi has taken it, never once its turn has ended, so a reverse request of that
   * turn raised while it runs is answered by the caller the resume returned to.
   */
  async #firstTurn(session: LiveSession, text: string, images?: readonly PiImageContent[]): Promise<void> {
    if (text.trim().length === 0 && (images === undefined || images.length === 0)) return;
    try {
      await this.#submit(session, text, undefined, images);
    } catch (error) {
      this.#unpublish(session);
      await this.#stopSession(session);
      throw error;
    }
  }

  /**
   * Stops a session and the process it owns.
   *
   * A session that is lost (its wire could not be trusted) still has a process, and it is ended
   * here: only a process seen to close, or one that exited, has nothing left to kill. Every stop of
   * a session is the same stop.
   */
  #stopSession(session: LiveSession): Promise<void> {
    this.#owned.delete(session);
    session.stop ??= this.#terminate(session);
    return session.stop;
  }

  async #terminate(session: LiveSession): Promise<void> {
    session.stopping = true;
    await stopProcessGroup(session.child, {
      graceMs: this.#options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS,
      closed: session.closed,
    });
    this.#gone(session, new Error("pi: the process was stopped"));
  }

  /**
   * The file of a session, looked for the way pi names its files.
   *
   * pi names a session file `<time>_<id>.jsonl` in the directory of the project, and the
   * directory is named after the working directory.
   */
  async #findFile(native: string, cwd: string): Promise<string | undefined> {
    const candidates = [cwd];
    const canonical = await realpath(cwd).catch(() => undefined);
    if (canonical !== undefined && canonical !== cwd) candidates.push(canonical);
    for (const candidate of candidates) {
      const directory = this.#sessionDirectory(candidate);
      const names = await readdir(directory).catch(() => [] as string[]);
      for (const name of names.sort().reverse()) {
        if (!name.endsWith(".jsonl")) continue;
        const at = name.indexOf("_");
        if (at < 0) continue;
        if (name.slice(at + 1, name.length - ".jsonl".length) === native) {
          return join(directory, name);
        }
      }
    }
    return undefined;
  }

  /** The directory pi keeps the sessions of a working directory in. */
  #sessionDirectory(cwd: string): string {
    const home = this.#options.home ?? join(homedir(), ".pi", "agent");
    return join(home, "sessions", projectOf(cwd));
  }
}

/** A dialog of pi as a common question, and how an answer to it goes back to pi. */
interface Dialog {
  readonly question: Question;
  /** The fields of the `extension_ui_response` for an answer; anything that does not answer the dialog cancels it. */
  reply(answer: Answer): PiUiReply;
}

const CANCELLED: PiUiReply = { cancelled: true };

/** The answer to a dialog, addressed to it. */
function uiResponse(id: DialogId, reply: PiUiReply): PiUiResponse {
  return { type: "extension_ui_response", id, ...reply };
}

/** The option ids pi's dialogs are given: pi has none of its own, so they are numbered. */
function optionOf(position: number, label: string): QuestionOption {
  return { id: OptionIdSchema.parse(`option-${position}`), label: label === "" ? `option ${position}` : label, flavor: "plain" };
}

/** How long pi waits for a dialog before it resolves it itself, in milliseconds; the editor has no timeout. */
function dialogTimeout(request: DialogRequest): number | undefined {
  switch (request.method) {
    case "select":
    case "confirm":
    case "input":
      return request.timeout !== undefined && request.timeout > 0 ? request.timeout : undefined;
    case "editor":
      return undefined;
    default:
      return assertNever(request, "pi dialog");
  }
}

/**
 * The question a dialog of pi is: `select` a choice, `confirm` a yes or no, `input` and `editor` a
 * free text. A `select` with nothing to choose has no question and is cancelled.
 */
function dialogQuestion(request: DialogRequest): Dialog | undefined {
  const text = (value: string | undefined): string | undefined => (value !== undefined && value !== "" ? value : undefined);
  const title = text(request.title) ?? request.method;
  switch (request.method) {
    case "select": {
      const labels = request.options;
      if (labels.length === 0) return undefined;
      const options = labels.map((label, index) => optionOf(index + 1, label));
      const question: Question = { kind: "choice", title, options, allowOther: false };
      return {
        question,
        reply: (answer) => {
          const picked = pickedOptions(question, answer)[0];
          // The value is pi's own option string, which the option's label is.
          const label = picked === undefined ? undefined : labels[options.indexOf(picked)];
          return label === undefined ? CANCELLED : { value: label };
        },
      };
    }
    case "confirm": {
      const options = [optionOf(1, "Yes"), optionOf(2, "No")];
      const detail = text(request.message);
      const question: Question = { kind: "confirm", title, ...(detail === undefined ? {} : { detail }), options, allowOther: false };
      return {
        question,
        reply: (answer) => {
          const picked = pickedOptions(question, answer)[0];
          return picked === undefined ? CANCELLED : { confirmed: picked === options[0] };
        },
      };
    }
    case "input":
    case "editor": {
      // What pi suggests (a placeholder, the text to edit) is shown with the question.
      const detail = text(request.method === "input" ? request.placeholder : request.prefill);
      const question: Question = { kind: "text", title, ...(detail === undefined ? {} : { detail }) };
      return { question, reply: (answer) => ("text" in answer ? { value: answer.text } : CANCELLED) };
    }
    default:
      return assertNever(request, "pi dialog");
  }
}

/**
 * The directory pi keeps the sessions of a working directory in.
 *
 * pi encodes the working directory into a name of its own: the path without its leading slash,
 * with the separators turned into dashes.
 */
function projectOf(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/**
 * Whether pi refused a prompt because it was working: its answer to that prompt was a failure that
 * says so. A line this side could not read, or an answer it does not know, may say the same words
 * and is no refusal: the prompt may have been taken.
 */
function isBusyRefusal(error: unknown): boolean {
  return error instanceof PiRefusal && error.message.includes("already processing");
}

/** Waits for a promise, or gives up on it. */
async function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
