/**
 * The control side for Claude Code: how niwa starts, steers and stops Claude Code sessions.
 *
 * Backed directly by `@anthropic-ai/claude-agent-sdk` (`ClaudeSdkControl`), running the owner's
 * own `claude` executable in its own process group.
 */

import type { ContextMode, HarnessModel, SessionControl, SessionId, SessionMode } from "@niwa-labs/harness";

import type { ClaudeBoxedApiKey } from "./needs.ts";
import type { ClaudeOptions } from "./options.ts";
import {
  ClaudeSdkControl,
  type PermissionDecision,
  type PermissionPolicy,
  type PermissionRequest,
  type SdkQuery,
} from "../sdk/control.ts";

export type { PermissionDecision, PermissionPolicy, PermissionRequest };

/**
 * How the control side is set up.
 */
export interface ClaudeCodeControlOptions {
  /** Existing host secret for direct Anthropic API access in a box. */
  readonly boxedApiKey?: ClaudeBoxedApiKey;
  /** The harness instance id: half of a session's identity. */
  readonly harness: string;
  /** Claude Code's own options: `advisor: false` switches its advisor off; left out, the owner's config stands. */
  readonly claude?: ClaudeOptions;
  /**
   * The directory of the Claude Code installation the instance reads. Its processes are bound to
   * it, so the sessions they write are the ones the reading side finds. The kind gives it.
   */
  readonly home?: string;
  /** The model, when the caller does not choose one per start. */
  readonly model?: string;
  /** The effort level, when the caller does not choose one per start (low, medium, high, xhigh, max). */
  readonly effort?: string;
  /**
   * The Claude Code program the SDK runs, as a path.
   *
   * It defaults to the `claude` on the PATH: the owner's own Claude Code, never a copy niwa
   * carries. A start with neither this nor a `claude` on the PATH fails and says so.
   */
  readonly executable?: string;
  /** What happens when a tool asks for permission, in the modes that can ask. */
  readonly permissions?: PermissionPolicy;
  /** The working mode, when the caller does not choose one per start. Default: `auto`. */
  readonly mode?: SessionMode;
  /** How much ambient user and workspace configuration a session reads when the caller does not choose per start. Default: `isolated`. */
  readonly context?: ContextMode;
  /** How long a start waits for initialization, in milliseconds. */
  readonly startTimeoutMs?: number;
  /** Legacy alias for `startTimeoutMs`, kept for callers that pass `callTimeoutMs`. */
  readonly callTimeoutMs?: number;
  /** How long a turn waits for its answer, in milliseconds. */
  readonly turnTimeoutMs?: number;
  /** How long a graceful stop waits before the hard kill, in milliseconds. */
  readonly stopGraceMs?: number;
  /** The SDK's `query`. Default: the real one, over the executable; a test gives a fake that runs no process. */
  readonly query?: SdkQuery;
}

/**
 * A `SessionControl` that can also stop what it started.
 */
export interface ClaudeCodeSessionControl extends SessionControl {
  /** Models offered by a live SDK query, else cached or canonical selectable Claude models. */
  listModels(): Promise<readonly HarnessModel[]>;

  /** Stops a session and lets it go: the contract's release of one session. */
  close(id: SessionId): Promise<void>;

  /** Stops a session and the process group it owns. */
  stop(id: SessionId): Promise<void>;

  /** Stops every process this control side started, including a start still in progress. */
  dispose(): Promise<void>;
}

/**
 * The owner's own Claude Code: the `claude` on the PATH. niwa does not fall back to a copy it
 * carries: a machine without one is told so.
 */
export function localClaude(): string {
  const found = Bun.which("claude", { PATH: process.env.PATH ?? "" });
  if (found === null) {
    throw new Error('there is no `claude` on the PATH: install Claude Code, or give the instance "control.executable"');
  }
  return found;
}

/**
 * Build the control side for Claude Code over the direct Claude Agent SDK.
 */
export function claudeCodeControl(options: ClaudeCodeControlOptions): ClaudeCodeSessionControl {
  const startTimeoutMs = options.startTimeoutMs ?? options.callTimeoutMs;
  return new ClaudeSdkControl({
    harness: options.harness,
    ...(options.boxedApiKey === undefined ? {} : { boxedApiKey: options.boxedApiKey }),
    ...(options.claude === undefined ? {} : { claude: options.claude }),
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.effort === undefined ? {} : { effort: options.effort }),
    ...(options.executable === undefined ? {} : { executable: options.executable }),
    ...(options.permissions === undefined ? {} : { permissions: options.permissions }),
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.context === undefined ? {} : { context: options.context }),
    ...(startTimeoutMs === undefined ? {} : { startTimeoutMs }),
    ...(options.turnTimeoutMs === undefined ? {} : { turnTimeoutMs: options.turnTimeoutMs }),
    ...(options.stopGraceMs === undefined ? {} : { stopGraceMs: options.stopGraceMs }),
    ...(options.query === undefined ? {} : { query: options.query }),
  });
}
