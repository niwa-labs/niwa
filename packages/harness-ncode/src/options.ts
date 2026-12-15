/**
 * The options block of the `ncode` kind: what a session of Ncode takes at its start besides the
 * model, the effort and the mode, under the name `ncode`.
 */

import { z } from "zod";

import { kindOptions } from "@niwa-labs/harness";
import type { OptionBlocks } from "@niwa-labs/harness";

import { NcodeTaskMode, NcodePromptTier } from "./protocol.ts";

/** The options of an Ncode session. */
export const NcodeSessionOptions = z.strictObject({
  mode: NcodeTaskMode.optional().describe("Ncode task mode (--mode): default, build, deep, explore, fast, or custom config.yaml mode"),
  prompt: NcodePromptTier.optional().describe("Ncode system prompt tier (--prompt)"),
  /** True passes `--ptc`, false passes `--no-ptc`; omitted leaves Ncode's mode/smart-PTC default. */
  ptc: z.boolean().optional().describe("Enable (--ptc) or disable (--no-ptc) Programmatic Tool Calling"),
  /** Advisor model selector (`"off"` or `"provider/model"`, `--advisor <val>`). */
  advisor: z.string().min(1).optional().describe('Advisor model ("off" or "provider/model", --advisor)'),
  /** Advisor invocation mode (`--advisor-mode <val>`). */
  advisorMode: z
    .enum(["off", "tool", "proactive", "guarded", "adaptive"])
    .optional()
    .describe("Advisor invocation mode (--advisor-mode)"),
  /** Advisor thinking effort (`--advisor-effort <val>`). */
  advisorEffort: z
    .enum(["minimal", "low", "medium", "high", "xhigh", "max"])
    .optional()
    .describe("Advisor thinking effort (--advisor-effort)"),
  /** Stream inspected by the Advisor (`--advisor-source <val>`). */
  advisorSource: z
    .enum(["auto", "worker", "thinker_raw", "evidence"])
    .optional()
    .describe("Advisor stream source (--advisor-source)"),
  /** Context preset (`--context-preset <val>`). */
  contextPreset: z
    .enum(["standard", "guarded", "distilled"])
    .optional()
    .describe("Context preset (--context-preset)"),
  /** Context representation mode (`--context-mode <val>`). */
  contextMode: z.enum(["raw", "graph", "fold", "tail"]).optional().describe("Context mode (--context-mode)"),
  /** Companion stage progress & steering (`--stages <val>`). */
  stages: z.enum(["off", "track", "steer"]).optional().describe("Stage tracking & steering mode (--stages)"),
  /** Tool output rendering mode (`--tool-output-mode <val>`). */
  toolOutputMode: z.enum(["raw", "stub", "filter"]).optional().describe("Tool output mode (--tool-output-mode)"),
  /** True passes `--structural-guards`, false passes `--no-structural-guards`. */
  structuralGuards: z
    .boolean()
    .optional()
    .describe("Enable (--structural-guards) or disable (--no-structural-guards) structural guards"),
  /** Compaction strategy (`--compaction <val>`). */
  compaction: z
    .enum(["wire_verbatim", "structured_graph", "structured_fold", "structured_tail", "off"])
    .optional()
    .describe("Compaction strategy (--compaction)"),
});
export type NcodeSessionOptions = z.infer<typeof NcodeSessionOptions>;

/** Every key of `NcodeSessionOptions`, in deterministic CLI flag order. */
export const NCODE_OPTION_KEYS = [
  "mode",
  "prompt",
  "ptc",
  "advisor",
  "advisorMode",
  "advisorEffort",
  "advisorSource",
  "contextPreset",
  "contextMode",
  "stages",
  "toolOutputMode",
  "structuralGuards",
  "compaction",
] as const satisfies ReadonlyArray<keyof NcodeSessionOptions>;

/** The block the `ncode` kind declares: `ncode`, checked by `NcodeSessionOptions`. */
export const NCODE_OPTIONS = kindOptions("ncode", NcodeSessionOptions);

/** The `ncode` block of a start or resume, when it carries one. */
export function ncodeBlockOf(blocks: OptionBlocks | undefined): NcodeSessionOptions | undefined {
  const block = blocks?.[NCODE_OPTIONS.block];
  return block === undefined ? undefined : NcodeSessionOptions.parse(block);
}

/** Merge `NcodeSessionOptions` layers left-to-right, ignoring keys whose value is `undefined`. */
export function mergeNcodeOptions(...layers: ReadonlyArray<NcodeSessionOptions | undefined>): NcodeSessionOptions {
  const merged: Record<string, unknown> = {};
  for (const layer of layers) {
    if (layer === undefined) continue;
    for (const key of NCODE_OPTION_KEYS) {
      const value = layer[key];
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged as NcodeSessionOptions;
}

/** CLI flags for `ncode acp` derived from resolved `NcodeSessionOptions`. */
export function ncodeOptionFlags(options: NcodeSessionOptions | undefined): string[] {
  if (options === undefined) return [];
  const flags: string[] = [];
  if (options.mode !== undefined) flags.push("--mode", options.mode);
  if (options.prompt !== undefined) flags.push("--prompt", options.prompt);
  if (options.ptc === true) flags.push("--ptc");
  else if (options.ptc === false) flags.push("--no-ptc");
  if (options.advisor !== undefined) flags.push("--advisor", options.advisor);
  if (options.advisorMode !== undefined) flags.push("--advisor-mode", options.advisorMode);
  if (options.advisorEffort !== undefined) flags.push("--advisor-effort", options.advisorEffort);
  if (options.advisorSource !== undefined) flags.push("--advisor-source", options.advisorSource);
  if (options.contextPreset !== undefined) flags.push("--context-preset", options.contextPreset);
  if (options.contextMode !== undefined) flags.push("--context-mode", options.contextMode);
  if (options.stages !== undefined) flags.push("--stages", options.stages);
  if (options.toolOutputMode !== undefined) flags.push("--tool-output-mode", options.toolOutputMode);
  if (options.structuralGuards === true) flags.push("--structural-guards");
  else if (options.structuralGuards === false) flags.push("--no-structural-guards");
  if (options.compaction !== undefined) flags.push("--compaction", options.compaction);
  return flags;
}
