/**
 * The options block of the `ncode` kind: what a session of Ncode takes at its start besides the
 * model, the effort and the mode, under the name `ncode`.
 */

import { z } from "zod";

import { kindOptions } from "@niwa-labs/harness";
import type { OptionBlocks } from "@niwa-labs/harness";

/** The options of an Ncode session. */
export const NcodeSessionOptions = z.strictObject({
  /** True passes `--ptc` to `ncode acp`, enabling Programmatic Tool Calling (`run_code`) for this process. */
  ptc: z.boolean().optional(),
});
export type NcodeSessionOptions = z.infer<typeof NcodeSessionOptions>;

/** The block the `ncode` kind declares: `ncode`, checked by `NcodeSessionOptions`. */
export const NCODE_OPTIONS = kindOptions("ncode", NcodeSessionOptions);

/** The `ncode` block of a start or resume, when it carries one. */
export function ncodeBlockOf(blocks: OptionBlocks | undefined): NcodeSessionOptions | undefined {
  const block = blocks?.[NCODE_OPTIONS.block];
  return block === undefined ? undefined : NcodeSessionOptions.parse(block);
}
