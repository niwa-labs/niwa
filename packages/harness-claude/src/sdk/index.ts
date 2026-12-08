/**
 * The Claude Agent SDK harness kind: the reading side of Claude
 * Code, which reads the files the SDK writes, and the control side over the SDK. No insert side.
 * The SDK drives the owner's own Claude Code, the `claude` on the PATH, not a copy it carries.
 */

import { homedir } from "node:os";
import { join } from "node:path";

import { ADMITTED, NO_INSERT, UNSUPPORTED, VERIFIED, defineHarnessKind } from "@niwa-labs/harness";
import type { HarnessBinding, InstanceOptions, KindCapabilities, SideCapabilities } from "@niwa-labs/harness";

import { claudeConfinement } from "../confinement.ts";
import { CLAUDE_OPTIONS } from "../code/options.ts";
import { claudeProfile } from "../code/needs.ts";
import { ClaudeCodeReading } from "../code/reading.ts";
import { CLAUDE_SDK_LAUNCH, ClaudeSdkControl } from "./control.ts";
import type { ClaudeSdkControlOptions } from "./control.ts";

export { ClaudeSdkControl } from "./control.ts";
export type {
  ClaudeSdkControlOptions,
  PermissionDecision,
  PermissionPolicy,
  PermissionRequest,
  SdkQuery,
} from "./control.ts";

export { MessageStream } from "./stream.ts";
export { signsOf } from "./messages.ts";

/**
 * The sides a Claude Agent SDK instance has by default.
 *
 * The reading side is the reading side of Claude Code: it lists and reads the files the SDK
 * writes; it does not follow a session while it grows. The control side starts, resumes, sends,
 * interrupts and asks; the SDK answers a question with a value that passed the schema, by itself.
 */
export const claudeSdkSides: SideCapabilities = {
  reading: { list: true, read: true, watch: false },
  control: {
    start: true,
    resume: true,
    send: true,
    interrupt: true,
    ask: true,
    structuredOutput: true,
    launch: CLAUDE_SDK_LAUNCH,
    tools: { niwaOnly: true, allow: true },
    attachments: { image: true, file: false },
  },
};

/** What the kind declares it can serve, proved against a live Claude Agent SDK. */
export const CLAUDE_SDK_CAPABILITIES: KindCapabilities = {
  reading: { list: VERIFIED, read: VERIFIED, watch: UNSUPPORTED },
  control: {
    start: VERIFIED,
    resume: VERIFIED,
    send: VERIFIED,
    interrupt: VERIFIED,
    ask: VERIFIED,
    structuredOutput: VERIFIED,
    launch: { model: VERIFIED, effort: CLAUDE_SDK_LAUNCH.effort, modes: CLAUDE_SDK_LAUNCH.modes },
    tools: { niwaOnly: ADMITTED, allow: ADMITTED },
    attachments: { image: ADMITTED, file: UNSUPPORTED },
  },
  insert: NO_INSERT,
};

/**
 * How a Claude Agent SDK installation is found.
 *
 * The SDK is a library, not a program: there is no binary to look for, and the directory the
 * Claude Code files are in is all there is.
 */
const CLAUDE_SDK_DETECTION = {
  home: "~/.claude",
} as const;

/** What an installation of the SDK is given: its id, home and model, and how its control side is set up. */
export interface ClaudeSdkInstanceOptions extends InstanceOptions {
  /** Existing host secret for direct Anthropic API access in a box. */
  readonly boxedApiKey?: ClaudeSdkControlOptions["boxedApiKey"];
  /** The effort, when the caller does not choose one per start. */
  readonly effort?: string;
  /** The Claude Code program the SDK runs, as a path. Default: the `claude` on the PATH. */
  readonly executable?: string;
  /** The working mode, when the caller does not choose one per start. Default: `auto`. */
  readonly mode?: ClaudeSdkControlOptions["mode"];
  /** How much ambient user and workspace configuration a session reads when the caller does not choose per start. Default: `isolated`. */
  readonly context?: ClaudeSdkControlOptions["context"];
  /** What happens when a tool asks for permission, in the modes that can ask. */
  readonly permissions?: ClaudeSdkControlOptions["permissions"];
  /** The options of the Claude kind, when the caller does not give them per start. */
  readonly claude?: ClaudeSdkControlOptions["claude"];
  /** How long a turn waits for its result, in milliseconds. */
  readonly turnTimeoutMs?: number;
  /** How long a start waits for the SDK to name the session, in milliseconds. */
  readonly startTimeoutMs?: number;
}

/** What the caller names of one installation: every part has a default. */
export type ClaudeSdkOptions = Partial<ClaudeSdkInstanceOptions>;

/**
 * The kind "claude-sdk". Each installation is bound to its own home (default `~/.claude`): its
 * sessions are read from there and its processes write there.
 */
export const claudeSdkKind = defineHarnessKind<ClaudeSdkInstanceOptions>({
  name: "claude-sdk",
  capabilities: CLAUDE_SDK_CAPABILITIES,
  implements: ["reading", "control"],
  sides: claudeSdkSides,
  detect: CLAUDE_SDK_DETECTION,
  options: CLAUDE_OPTIONS,
  home: () => join(homedir(), ".claude"),
  profile: { status: "admitted", of: ({ home, executable }) => claudeProfile(home, executable) },
  confinement: claudeConfinement,
  bind: ({ id, home, model, effort, executable, mode, context, permissions, claude, boxedApiKey, turnTimeoutMs, startTimeoutMs }) => ({
    reading: new ClaudeCodeReading({ harness: id, home }),
    control: new ClaudeSdkControl({
      harness: id,
      home,
      ...(boxedApiKey === undefined ? {} : { boxedApiKey }),
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      ...(executable === undefined ? {} : { executable }),
      ...(mode === undefined ? {} : { mode }),
      ...(context === undefined ? {} : { context }),
      ...(permissions === undefined ? {} : { permissions }),
      ...(claude === undefined ? {} : { claude }),
      ...(turnTimeoutMs === undefined ? {} : { turnTimeoutMs }),
      ...(startTimeoutMs === undefined ? {} : { startTimeoutMs }),
    }),
  }),
});

/** One installation of the SDK: `claude-sdk` at `~/.claude` unless the options say otherwise. */
export function claudeSdk(options: ClaudeSdkOptions = {}): HarnessBinding {
  return claudeSdkKind.bind({ ...options, id: options.id ?? "claude-sdk" });
}
