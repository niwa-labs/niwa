/**
 * The harness kinds niwa serves.
 *
 * Each kind is code with the sides it has: the kind itself, whose `bind` makes one installation of it
 * with its own id, home, model and options, a shorthand for one installation with every default, and
 * the sides the kind offers by default. Several installations of one kind are several binds.
 *
 * The kinds:
 *
 * - `agy` — Antigravity CLI, over `agy acp` (Agent Client Protocol);
 * - `claude-code` — Claude Code, over the Agent Client Protocol, with an insert side;
 * - `claude-sdk` — the Claude Agent SDK, over the SDK itself;
 * - `codex` — Codex, over `codex app-server`;
 * - `deepseek` — the DeepSeek Harness, over the Agent Client Protocol;
 * - `grok` — Grok Build, over `grok agent --no-leader stdio` (Agent Client Protocol);
 * - `mcode` — MiniMax Code (the published build), over the Agent Client Protocol;
 * - `ncode` — the owner's fork of MiniMax Code, over the same protocol and the same files;
 * - `opencode` — OpenCode, over the external `opencode acp` CLI binary (Agent Client Protocol);
 * - `pi` — pi, read from its files, with an insert side and no control side;
 * - `zcode` — ZCode, read from its SQLite database and driven over `zcode app-server`.
 */

import type { AgySessionOptions } from "@niwa-labs/harness-agy";
import type { ClaudeOptions } from "@niwa-labs/harness-claude";
import type { NcodeSessionOptions } from "@niwa-labs/harness-ncode";
import type { PiSessionOptions } from "@niwa-labs/harness-pi";

export { AGY_OPTIONS, agy, agyKind, agySides } from "@niwa-labs/harness-agy";
export type { AgyControlOptions, AgyInstanceOptions, AgyOptions, AgyReadingOptions, AgySessionOptions } from "@niwa-labs/harness-agy";

export { CLAUDE_OPTIONS, ClaudeOptions, claudeCode, claudeCodeKind, claudeCodeSides } from "@niwa-labs/harness-claude";
export type { ClaudeCodeInstanceOptions, ClaudeCodeOptions, ClaudeCodeReadingOptions } from "@niwa-labs/harness-claude";

export { claudeSdk, claudeSdkKind, claudeSdkSides } from "@niwa-labs/harness-claude";
export type { ClaudeSdkInstanceOptions, ClaudeSdkOptions } from "@niwa-labs/harness-claude";

export { CODEX_OPTIONS, codex, codexKind, codexSides } from "@niwa-labs/harness-codex";
export type { CodexInstanceOptions, CodexOptions, CodexReadingOptions } from "@niwa-labs/harness-codex";

export { DEEPSEEK_OPTIONS, deepseek, deepseekKind, deepseekSides } from "@niwa-labs/harness-deepseek";
export type { DeepSeekInstanceOptions, DeepSeekOptions } from "@niwa-labs/harness-deepseek";

export { GROK_OPTIONS, grok, grokKind, grokSides } from "@niwa-labs/harness-grok";
export type { GrokControlOptions, GrokInstanceOptions, GrokOptions, GrokReadingOptions } from "@niwa-labs/harness-grok";

export { mcode, mcodeKind, mcodeSides } from "@niwa-labs/harness-mcode";
export type { McodeInstanceOptions, McodeOptions, McodeReadingOptions } from "@niwa-labs/harness-mcode";

export { NCODE_OPTIONS, NcodeSessionOptions, ncode, ncodeKind, ncodeSides } from "@niwa-labs/harness-ncode";
export type { NcodeControlOptions, NcodeInstanceOptions, NcodeOptions, NcodeReadingOptions } from "@niwa-labs/harness-ncode";

export { PI_KIND, PI_OPTIONS, PiSessionOptions, pi, piBlockOf, piKind, piSides } from "@niwa-labs/harness-pi";
export type { PiInstanceOptions, PiOptions, PiReadingOptions } from "@niwa-labs/harness-pi";

/** Typed harness-kind session option blocks for the kinds shipped by niwa. */
export interface KnownHarnessBlocks {
  readonly agy?: AgySessionOptions;
  readonly claude?: ClaudeOptions;
  readonly ncode?: NcodeSessionOptions;
  readonly pi?: PiSessionOptions;
}

export { ZCODE_OPTIONS, zcode, zcodeKind, zcodeSides } from "@niwa-labs/harness-zcode";
export type { ZcodeInstanceOptions, ZcodeMcpOptions, ZcodeOptions, ZcodePermissionPolicy, ZcodeReadingOptions } from "@niwa-labs/harness-zcode";

export { OPENCODE_OPTIONS, opencode, opencodeKind, opencodeSides } from "@niwa-labs/harness-opencode";
export type { OpenCodeControlOptions, OpenCodeInstanceOptions, OpenCodeOptions, OpenCodePermissionPolicy, OpenCodeReadingOptions } from "@niwa-labs/harness-opencode";

export { KINDS_WITH_SKILLS } from "./skills.ts";
