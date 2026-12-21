/**
 * The control side for Ncode (the owner's fork of MiniMax Code).
 *
 * Delegates the shared ACP wire, turn accounting, queue, attachments, and delegation transport
 * to `@niwa-labs/harness-mcode/shared`, adding only the fork-specific capabilities:
 * - tool isolation launcher flags (`--no-builtin-tools`, `--session-mcp-only`), `--ptc`, `--profile`
 * - per-session `_meta["minimax-code/permissionMode"]` and `_meta["minimax-code/toolPolicy"]`
 * - `mcode/session/tools` inspection and enforcement
 * - `mcode/session/turn_status` and `mcode/session/turn_result` detached/foreign turn recovery
 * - tool permission marks and structured busy/queue-paused error classification
 */

import { Unsupported, deliveredFailure, describeToolsMode, turnFailure } from "@niwa-labs/harness";
import type {
  AttachmentCapabilities,
  LaunchCapabilities,
  McpServerSpec,
  PermissionMark,
  SessionId,
  ToolsMode,
} from "@niwa-labs/harness";
import {
  AgentRefusal,
  MCODE_ATTACHMENTS,
  MCODE_LAUNCH,
  NCODE_BUILTIN_MODELS,
  STOP_TURN,
  createMinimaxAcpControl,
  mcodeModelOptionValue,
  minimaxReplyIdentity,
  servesExtensionMethod,
  servesSteer,
} from "@niwa-labs/harness-mcode/shared";
import type {
  McodeControlOptions,
  McodeSessionControl,
  MinimaxAcpDialect,
  MinimaxAcpSession,
  MinimaxDialectHelpers,
  PermissionDecision,
  PermissionPolicy,
  PermissionRequest,
} from "@niwa-labs/harness-mcode/shared";

import {
  NCODE_ACP_PROTOCOL,
  NativeTurnFailure,
  NativeTurnResult,
  PERMISSION_MODE_META,
  SESSION_TOOLS,
  SessionToolsResult as SessionToolsResultSchema,
  TOOL_POLICY_META,
  TURN_ID_META,
  TURN_RESULT,
  TURN_STATUS,
  TurnStatusResult,
  classifyNcodeRpcError,
  isSteerNotTakenError,
  ncodeMarks,
  ncodeSessionErrorDiagnostic,
  ncodeSessionErrorFailure,
  parseNcodeSessionError,
  refusesSessionMode,
  refusesToolPolicy,
} from "./protocol.ts";
import type {
  NcodePermissionMark,
  NcodeSessionMeta,
  SessionToolsResult,
  TurnStatusResult as TurnStatus,
} from "./protocol.ts";
import { externalToolsProgram, NCODE_EXTERNAL_TOOL_FLAGS, ncodeLauncher } from "./launcher.ts";
import { NCODE_OPTION_KEYS, NcodeSessionOptions, mergeNcodeOptions, ncodeBlockOf, ncodeOptionFlags } from "./options.ts";
import { resolveNcodeLocation } from "./paths.ts";

export { servesSteer, mcodeModelOptionValue as ncodeModelOptionValue };
export type { PermissionDecision, PermissionPolicy, PermissionRequest };

export const NCODE_LAUNCH: LaunchCapabilities = MCODE_LAUNCH;
export const NCODE_ATTACHMENTS: AttachmentCapabilities = MCODE_ATTACHMENTS;

/** The default Ncode program when the caller names none: a bare name, resolved through PATH. */
export const DEFAULT_BINARY = "ncode";

export interface NcodeControlOptions extends McodeControlOptions {
  /** The account profile (`default` when omitted). Each profile lives at `<NCODE_HOME>/profiles/<profile>`. */
  readonly profile?: string;
  /** Root Ncode directory (`NCODE_HOME`, default `~/.ncode`). Forwarded to the launched process when configured. */
  readonly ncodeHome?: string;
  /** Default Ncode-specific session options (e.g. `{ ptc: true }`). */
  readonly ncode?: NcodeSessionOptions;
}

/** A `SessionControl` for Ncode with tool-surface inspection and explicit lifecycle controls. */
export interface NcodeSessionControl extends McodeSessionControl {
  /**
   * The built-in tool surface of one running ncode session, as `mcode/session/tools`
   * answers it: the policy, the stable catalog and the session's effective set.
   */
  toolsOf(id: SessionId): Promise<SessionToolsResult>;
}

/** How often a turn this side did not send is asked about, in milliseconds. */
const FOREIGN_TURN_POLL_MS = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The fork's decision on a tool call, as niwa records it: without the fork's free-text reason. */
function permissionMarkOf(mark: NcodePermissionMark): PermissionMark {
  return { decision: mark.decision, decidedBy: mark.decidedBy, ruleKind: mark.ruleKind, mode: mark.mode };
}

/** Whether a live session already runs in this tool mode: the isolation flag and the allow-list as a set. */
function sameToolMode(mode: ToolsMode, session: MinimaxAcpSession): boolean {
  if ((mode === "niwa-only") !== session.niwaOnly) return false;
  if (typeof mode !== "object") return session.toolAllow === undefined;
  if (session.toolAllow === undefined) return false;
  const wanted = [...mode.allow].sort().join("\u0000");
  const held = [...session.toolAllow].sort().join("\u0000");
  return wanted === held;
}

/** Whether two tool modes name the same allowance, order aside. */
function sameToolAllowance(a: ToolsMode | undefined, b: ToolsMode | undefined): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object") return false;
  return a.allow.length === b.allow.length && [...a.allow].every((name) => b.allow.includes(name));
}

/** The refusal of an old daemon, which cannot take the mode or the tool policy of a session. */
function withModeSupport(error: unknown, method: string): unknown {
  if (error instanceof AgentRefusal && refusesSessionMode(error.code, error.message)) {
    return new Error(
      `${method} was refused: the running mcode daemon cannot take a permission mode per session; restart mcoded (the agent said: ${error.message})`,
    );
  }
  if (error instanceof AgentRefusal && refusesToolPolicy(error.code, error.message)) {
    return new Error(
      `${method} was refused: the running mcode daemon cannot take a tool policy per session; restart mcoded (the agent said: ${error.message})`,
    );
  }
  return error;
}

export function ncodeControl(options: NcodeControlOptions): NcodeSessionControl {
  const binary = options.binary ?? DEFAULT_BINARY;
  const launcher = ncodeLauncher(binary);
  const location = resolveNcodeLocation({
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(options.ncodeHome === undefined ? {} : { ncodeHome: options.ncodeHome }),
    ...(options.profile === undefined ? {} : { profile: options.profile }),
  });
  const defaultNcode = options.ncode === undefined ? {} : NcodeSessionOptions.parse(options.ncode);
  const rememberedTools = new Map<string, ToolsMode>();
  const rememberedNcode = new Map<string, NcodeSessionOptions>();

  async function turnStatus(session: MinimaxAcpSession, helpers: MinimaxDialectHelpers): Promise<TurnStatus> {
    return TurnStatusResult.parse(
      await helpers.request(session, TURN_STATUS, { sessionId: session.nativeId }, "the turn status"),
    );
  }

  async function confirmIdle(session: MinimaxAcpSession, helpers: MinimaxDialectHelpers): Promise<void> {
    const status = await turnStatus(session, helpers);
    if (status.activeTurn !== null || status.queue.pendingCount > 0 || status.queue.paused) {
      throw helpers.unavailable("resume", "the exact native session could not be confirmed idle");
    }
  }

  async function followNativeTurn(
    session: MinimaxAcpSession,
    turn: number,
    nativeTurnId: string,
    helpers: MinimaxDialectHelpers,
  ): Promise<void> {
    if (session.recoveringNativeTurn) return;
    session.recoveringNativeTurn = true;
    let deadline = Date.now() + helpers.turnTimeoutMs + helpers.cancelGraceMs;
    const current = () => !session.ended && !session.stopping && session.running && session.current === turn;
    while (current()) {
      let result: ReturnType<typeof NativeTurnResult.parse> | undefined;
      try {
        result = NativeTurnResult.parse(
          await helpers.request(
            session,
            TURN_RESULT,
            { sessionId: session.nativeId, turnId: nativeTurnId },
            "the native turn result",
          ),
        );
      } catch {
        // The query can fail while the original turn still runs.
      }
      if (!current()) return;
      if (session.overdue !== undefined) {
        // This side already gave up on the turn: the record is a timeout now, never a settled turn.
        session.failTurn(session.overdue, "The turn timed out", "failed", undefined, turnFailure("harness", { code: "timeout" }));
        return;
      }
      if (result?.status === "completed") {
        if (result.answer === null) {
          session.failTurn(
            new Error("Ncode recorded no final answer"),
            "Ncode recorded no final answer",
            "failed",
            undefined,
            // Ncode answered the turn result and it holds no final answer: the turn is over.
            session.resolveFailure(deliveredFailure(turnFailure("harness", { code: "missing_answer" }))),
          );
        } else {
          session.endTurn({ stopReason: STOP_TURN, text: result.answer, chunks: 1, messages: 1 });
        }
        return;
      }
      if (result?.status === "failed" || result?.status === "aborted") {
        const reason =
          (result.status === "failed" ? result.reason : undefined) ?? `Ncode recorded the turn as ${result.status}`;
        session.failTurn(
          new Error(reason),
          reason,
          "failed",
          undefined,
          // Ncode's own turn result settled the turn as failed or aborted: it ran and it is over.
          session.resolveFailure(
            deliveredFailure(turnFailure("harness", { code: result.status === "aborted" ? "aborted" : "turn_failed" })),
          ),
        );
        return;
      }
      if (session.hasActiveGoal()) {
        deadline = Date.now() + helpers.turnTimeoutMs + helpers.cancelGraceMs;
      }
      if (Date.now() >= deadline) {
        const reason = "Ncode did not confirm the result of the original turn";
        session.failTurn(new Error(reason), reason, "unknown", reason);
        return;
      }
      await helpers.sleep(FOREIGN_TURN_POLL_MS);
    }
  }

  async function followForeignTurn(
    session: MinimaxAcpSession,
    turn: number,
    helpers: MinimaxDialectHelpers,
    cancelledAt?: number,
  ): Promise<void> {
    let deadline = Date.now() + helpers.turnTimeoutMs;
    let cancelled = cancelledAt;
    let dropped = false;
    const mine = (): boolean => !session.ended && !session.stopping && session.running && session.current === turn;
    for (;;) {
      await helpers.sleep(FOREIGN_TURN_POLL_MS);
      if (!mine()) return;
      let status: TurnStatus;
      try {
        status = await turnStatus(session, helpers);
      } catch (error) {
        if (!mine()) return;
        session.failTurn(
          new Error(`the turn status could not be read: ${error instanceof Error ? error.message : String(error)}`),
          "ACP could not report the status of the turn",
          "unknown",
        );
        return;
      }
      if (!mine()) return;
      if (status.activeTurn === null) {
        if (cancelled !== undefined) {
          session.failTurn(
            new Error("the turn did not end in time"),
            "The turn timed out",
            "failed",
            undefined,
            turnFailure("harness", { code: "timeout" }),
          );
        } else {
          session.endTurn({ stopReason: STOP_TURN, text: "", chunks: 0, messages: 0 });
        }
        return;
      }
      if (session.hasActiveGoal()) deadline = Date.now() + helpers.turnTimeoutMs;
      if (cancelled === undefined && Date.now() >= deadline) {
        cancelled = Date.now();
        session.notify("session/cancel", { sessionId: session.nativeId });
        session.emit({ kind: "activity", at: Date.now(), detail: "the turn did not end in time: it was cancelled" });
      }
      if (!dropped && cancelled !== undefined && Date.now() >= cancelled + helpers.cancelGraceMs) {
        dropped = true;
        const reason = `the agent holds turn "${status.activeTurn.turnId}" of the session and did not let it go after it was cancelled`;
        session.emit({ kind: "activity", at: Date.now(), detail: reason });
        session.held = reason;
        session.dropQueue(reason);
      }
    }
  }

  async function adoptActiveTurn(session: MinimaxAcpSession, helpers: MinimaxDialectHelpers): Promise<void> {
    if (!session.statusable) return;
    let status: TurnStatus;
    try {
      status = await turnStatus(session, helpers);
    } catch (error) {
      if (session.ended || session.stopping || session.recoverDetached !== undefined) throw error;
      session.emit({
        kind: "activity",
        at: Date.now(),
        detail: `the turn status could not be read, so no active turn is assumed: ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }
    if (status.activeTurn === null) return;
    const turn = session.reserveTurn();
    session.beginTurn(turn);
    if (session.recoverDetached && status.activeTurn.busyReason === "turn") {
      session.nativeTurnId = status.activeTurn.turnId;
      session.recoverDetached(turn, status.activeTurn.turnId);
    } else {
      session.nativeTurnId = undefined;
      void followForeignTurn(session, turn, helpers);
    }
  }

  async function verifyToolPolicyHeld(
    session: MinimaxAcpSession,
    allow: readonly string[],
    ability: "start" | "resume",
    servers: readonly McpServerSpec[] | undefined,
    helpers: MinimaxDialectHelpers,
  ): Promise<void> {
    const result = await helpers.request(session, SESSION_TOOLS, { sessionId: session.nativeId }, SESSION_TOOLS);
    const parsed = SessionToolsResultSchema.safeParse(result);
    const held = parsed.success && parsed.data.policy.mode === "allow" ? parsed.data.policy.allow : undefined;
    const progressiveMcp = (servers?.length ?? 0) > 0;
    if (
      !parsed.success ||
      held === undefined ||
      held.some((name) => !allow.includes(name)) ||
      parsed.data.policy.mode !== "allow" ||
      parsed.data.policy.servers === undefined ||
      parsed.data.policy.servers.some((name) => !servers?.some((server) => server.name === name)) ||
      parsed.data.effective.some((name) => !held.includes(name) && !(progressiveMcp && name === "tool_search"))
    ) {
      throw helpers.unavailable(ability, "the agent did not hold the session to its tool policy");
    }
    session.toolAllow = held;
    rememberedTools.set(session.nativeId, { allow: held });
  }

  const dialect: MinimaxAcpDialect = {
    protocol: NCODE_ACP_PROTOCOL,
    defaultBinary: DEFAULT_BINARY,
    harnessLabel: "ncode",
    artifactLabel: "Ncode",
    stopMarkedAlways: false,
    turnIdMetaKey: TURN_ID_META,
    builtinModels: NCODE_BUILTIN_MODELS,
    checkTools(harnessId, ability, visible) {
      const disabled = visible?.disabledTools ?? [];
      if (disabled.length > 0) {
        throw new Unsupported(
          harnessId,
          "control",
          ability,
          `ncode cannot switch off its tools (${disabled.map((tool) => `"${tool}"`).join(", ")})`,
        );
      }
    },
    defersModelDefaults(_ability, plan, nativeId) {
      const effectiveNcode = mergeNcodeOptions(
        defaultNcode,
        nativeId !== undefined ? rememberedNcode.get(nativeId) : undefined,
        ncodeBlockOf(plan.blocks),
      );
      return effectiveNcode.mode !== undefined;
    },
    prepareLaunch(harnessId, ability, resolvedBinary, plan, nativeId) {
      const args = ["acp"];
      const niwaOnly = plan.tools === "niwa-only";
      const requestedNcode = ncodeBlockOf(plan.blocks);
      const effectiveNcode = mergeNcodeOptions(
        defaultNcode,
        nativeId !== undefined ? rememberedNcode.get(nativeId) : undefined,
        requestedNcode,
      );
      let program = resolvedBinary;
      const env: Record<string, string> = {
        NCODE_DISABLE_TELEMETRY: "1",
        NCODE_SERVER_MODE: "off",
        ...(location.ncodeHome === undefined ? {} : { NCODE_HOME: location.ncodeHome }),
        ...plan.env,
      };
      if (niwaOnly) {
        const isolated = launcher === undefined ? undefined : externalToolsProgram(launcher);
        if (launcher === undefined || isolated === undefined) {
          throw new Unsupported(
            harnessId,
            "control",
            ability,
            "niwa-only requires an Ncode executable with both --no-builtin-tools and --session-mcp-only",
          );
        }
        program = isolated;
        env.PATH = launcher.searchPath;
        env.NCODE_SERVER_MODE = "off";
        args.push(...NCODE_EXTERNAL_TOOL_FLAGS);
      }
      args.push(...ncodeOptionFlags(effectiveNcode));
      if (plan.systemAppend !== undefined && plan.systemAppend.length > 0) {
        args.push("--append-system-prompt", plan.systemAppend);
      }
      args.push("--profile", location.profile);
      return { program, args, env, niwaOnly, ptc: effectiveNcode.ptc === true, dialectState: effectiveNcode };
    },
    verifyInitialize(harnessId, resolvedBinary, ability, initialized, session, tools, requireIdle, helpers) {
      const answered = minimaxReplyIdentity(initialized);
      if (answered !== "ncode") {
        throw helpers.unavailable(
          ability,
          `${resolvedBinary} answered as ${answered === undefined ? "a build that names no lineage" : "the published build"}, and this side speaks to the fork`,
        );
      }
      session.statusable = servesExtensionMethod(initialized, TURN_STATUS);
      if (requireIdle && !session.statusable) {
        throw helpers.unavailable("resume", "the exact native session could not be confirmed idle");
      }
      if (servesExtensionMethod(initialized, TURN_RESULT)) {
        session.recoverDetached = (turn, nativeTurnId) => void followNativeTurn(session, turn, nativeTurnId, helpers);
      }
      if (session.statusable) {
        session.follow = (turn, cancelledAt) => {
          if (session.recoverDetached && session.nativeTurnId) {
            session.recoverDetached(turn, session.nativeTurnId);
          } else {
            void followForeignTurn(session, turn, helpers, cancelledAt);
          }
        };
      }
      if (typeof tools === "object" && !servesExtensionMethod(initialized, SESSION_TOOLS)) {
        throw new Unsupported(
          harnessId,
          "control",
          ability,
          `${describeToolsMode(tools)}: this ncode build advertises no ${SESSION_TOOLS}, so it cannot hold a session to an exact tool set`,
        );
      }
    },
    sessionOpenMeta(permissionMode, tools) {
      const toolAllow = typeof tools === "object" ? [...tools.allow] : undefined;
      return {
        [PERMISSION_MODE_META]: permissionMode,
        ...(toolAllow === undefined ? {} : { [TOOL_POLICY_META]: { allow: toolAllow } }),
      } satisfies NcodeSessionMeta;
    },
    mapSessionOpenError: withModeSupport,
    async afterSessionNamed(harnessId, session, initialized, existing, tools, requireIdle, helpers) {
      if (requireIdle) await confirmIdle(session, helpers);
      const toolAllow = typeof tools === "object" ? [...tools.allow] : undefined;
      session.toolAllow = toolAllow;
      if (existing !== undefined && toolAllow === undefined && servesExtensionMethod(initialized, SESSION_TOOLS)) {
        const listing = SessionToolsResultSchema.parse(
          await helpers.request(session, SESSION_TOOLS, { sessionId: session.nativeId }, SESSION_TOOLS),
        );
        if (listing.policy.mode === "allow") {
          if (tools !== undefined) {
            throw new Unsupported(harnessId, "control", "resume", "the session holds a persisted exact tool set");
          }
          session.toolAllow = listing.policy.allow;
        }
      }
      if (session.toolAllow !== undefined) rememberedTools.set(session.nativeId, { allow: session.toolAllow });
      else if (tools === "niwa-only") rememberedTools.set(session.nativeId, tools);
      else rememberedTools.delete(session.nativeId);
    },
    async afterHandshake(_harnessId, ability, session, tools, servers, requireIdle, helpers) {
      if (typeof tools === "object") {
        await verifyToolPolicyHeld(session, tools.allow, ability, servers, helpers);
      }
      if (ability === "resume") {
        if (requireIdle) await confirmIdle(session, helpers);
        else await adoptActiveTurn(session, helpers);
      }
    },
    checkLiveResume(harnessId, session, resumeOptions) {
      const requested = resumeOptions?.tools;
      if (requested !== undefined && !sameToolMode(requested, session)) {
        throw new Unsupported(harnessId, "control", "resume", "cannot change the tool mode of a running Ncode process");
      }
      const requestedNcode = ncodeBlockOf(resumeOptions?.blocks);
      if (requestedNcode !== undefined) {
        const liveNcode = (session.dialectState as NcodeSessionOptions | undefined) ?? {};
        const changed = NCODE_OPTION_KEYS.filter(
          (key) => requestedNcode[key] !== undefined && requestedNcode[key] !== liveNcode[key],
        );
        if (changed.length > 0) {
          throw new Unsupported(
            harnessId,
            "control",
            "resume",
            `cannot change ncode ${changed.join(", ")} on a running Ncode process`,
          );
        }
      }
    },
    resolveColdResumeTools(harnessId, nativeId, resumeOptions) {
      const remembered = rememberedTools.get(nativeId);
      const tools = resumeOptions?.tools ?? remembered;
      if (remembered !== undefined && typeof remembered === "object" && !sameToolAllowance(tools, remembered)) {
        throw new Unsupported(
          harnessId,
          "control",
          "resume",
          "cannot change the tool mode of a session on resume: it was started with an exact tool set",
        );
      }
      return tools;
    },
    rememberStart(nativeId, session) {
      rememberedNcode.set(nativeId, (session.dialectState as NcodeSessionOptions | undefined) ?? {});
    },
    clearRemembered() {
      rememberedTools.clear();
      rememberedNcode.clear();
    },
    updateMarks(update) {
      const marks = ncodeMarks(update);
      return {
        informational: marks.informational,
        ...(marks.permission === undefined ? {} : { permission: permissionMarkOf(marks.permission) }),
        ...(marks.compactionStage === undefined ? {} : { compactionStage: marks.compactionStage }),
        ...(marks.subscription === undefined ? {} : { subscription: marks.subscription }),
      };
    },
    handlePromptError(session, outcome) {
      const data = outcome.data;
      if (isRecord(data) && data["code"] === "turn_detached" && session.recoverDetached && session.nativeTurnId !== undefined) {
        if (data["turnId"] !== session.nativeTurnId) {
          const reason = "Ncode detached a different turn than the one Niwa sent";
          session.failTurn(new Error(reason), reason, "unknown", reason);
        } else {
          session.recoverDetached(session.current, session.nativeTurnId);
        }
        return true;
      }
      if (session.nativeTurnId !== undefined) {
        const failure = NativeTurnFailure.safeParse(data);
        if (failure.success && failure.data.turnId === session.nativeTurnId) {
          const diagnostic = failure.data.reason ?? "Ncode recorded the turn as failed";
          // An answer that arrives after this side gave up on the turn is the timeout it already
          // reported, never a settled turn: only a turn that ended in time is delivered.
          const timedOut = session.overdue !== undefined;
          // The prompt's error answer names this turn's native failure (`terminal_empty` and the
          // like): the turn ran and Ncode settled it, so nothing is left to reconcile.
          const settled = timedOut
            ? turnFailure("harness", { code: "timeout" })
            : session.resolveFailure(deliveredFailure(turnFailure("harness", { code: "turn_failed" })));
          session.failTurn(
            new Error(diagnostic),
            timedOut ? "The turn timed out" : diagnostic,
            "failed",
            undefined,
            settled,
          );
          return true;
        }
        // Active-turn structured quota settlement (`usage_limit` / `subscription_exhausted` carrying
        // this turn's `turnId`): Ncode ran and settled this exact turn, so mark `delivery: "delivered"`
        // to update the shared account quota gate and release the pool charge without parking `uncertain`.
        if (isRecord(data) && data["turnId"] === session.nativeTurnId && outcome.code !== -32000) {
          const classified = classifyNcodeRpcError(data);
          if (classified !== undefined && classified.kind === "quota") {
            const timedOut = session.overdue !== undefined;
            const diagnostic =
              typeof data["reason"] === "string" && data["reason"].trim() !== ""
                ? data["reason"]
                : outcome.error || "Ncode recorded the turn as failed";
            const delivered = deliveredFailure(classified);
            const settled = timedOut
              ? turnFailure("harness", { code: "timeout" })
              : delivered.limit?.resetAtMs !== undefined || session.subscriptionResetAtMs === undefined
                ? delivered
                : session.resolveFailure(delivered);
            session.failTurn(
              new Error(diagnostic),
              timedOut ? "The turn timed out" : diagnostic,
              "failed",
              undefined,
              settled,
            );
            return true;
          }
        }
      }
      const sessionError = parseNcodeSessionError(outcome.code, outcome.data);
      if (sessionError !== undefined) {
        session.failTurn(
          new AgentRefusal(outcome.error, outcome.code, outcome.dispatch, outcome.data),
          ncodeSessionErrorDiagnostic(sessionError),
          "failed",
          undefined,
          ncodeSessionErrorFailure(sessionError),
        );
        return true;
      }
      return false;
    },
    classifyRpcError: classifyNcodeRpcError,
    isSteerNotTaken: (code, data) => isSteerNotTakenError(parseNcodeSessionError(code, data)),
  };

  const base = createMinimaxAcpControl({ ...options, home: location.home }, dialect);

  return {
    ...base.control,
    attachIdle: base.attachIdle,
    async toolsOf(id: SessionId): Promise<SessionToolsResult> {
      const session = base.sessionOf(id, "toolsOf");
      const result = await base.request(session, SESSION_TOOLS, { sessionId: id.native }, SESSION_TOOLS);
      const parsed = SessionToolsResultSchema.safeParse(result);
      if (!parsed.success) {
        throw base.unavailable("toolsOf", `${SESSION_TOOLS} answered a shape this side cannot read`);
      }
      return parsed.data;
    },
  };
}
