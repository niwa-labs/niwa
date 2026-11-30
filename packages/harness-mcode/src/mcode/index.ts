/**
 * The MiniMax Code harness kind: the published `@minimax-ai/code`.
 *
 * It serves the reading side and the control side. The reading side reads the files MiniMax Code
 * writes; the control side drives MiniMax Code over the Agent Client Protocol (`mcode acp`). It
 * has no insert side.
 */

export { mcode, mcodeKind, mcodeSides } from "./kind.ts";
export type { McodeInstanceOptions, McodeOptions } from "./kind.ts";
export { McodeReading } from "./reading.ts";
export type { McodeReadingOptions } from "./reading.ts";
export { mcodeControl } from "./control.ts";
export type {
  McodeControlOptions,
  McodeSessionControl,
  PermissionDecision,
  PermissionPolicy,
  PermissionRequest,
} from "./control.ts";
export { mcodeSkills } from "./skills.ts";
