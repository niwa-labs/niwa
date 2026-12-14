/**
 * The options block of the `pi` kind: what a session of pi takes at its start besides the
 * model, the effort and the mode, under the name `pi`.
 */

import { z } from "zod";

import { kindOptions } from "@niwa-labs/harness";
import type { OptionBlocks } from "@niwa-labs/harness";

/** The options of a pi session. */
export const PiSessionOptions = z.strictObject({
  /** True exposes pi's built-in QuickJS `codemode` tool alongside served MCP tools in `niwa-only` mode. */
  codemode: z
    .boolean()
    .optional()
    .describe("Expose pi's built-in QuickJS codemode tool alongside served MCP tools in niwa-only mode"),
});
export type PiSessionOptions = z.infer<typeof PiSessionOptions>;

/** The block the `pi` kind declares: `pi`, checked by `PiSessionOptions`. */
export const PI_OPTIONS = kindOptions("pi", PiSessionOptions);

/** The `pi` block of a start or resume, when it carries one. */
export function piBlockOf(blocks: OptionBlocks | undefined): PiSessionOptions | undefined {
  const block = blocks?.[PI_OPTIONS.block];
  return block === undefined ? undefined : PiSessionOptions.parse(block);
}
