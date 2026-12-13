/**
 * The harness instance: one concrete installation of a harness kind on one machine
 *. The id belongs to the instance, not to the kind.
 */

import { z } from "zod";

import { SideCapabilitiesSchema } from "./capabilities.ts";

/** The id of a harness instance: "claude-personal", "mcode-work". */
export const HarnessIdSchema = z
  .string()
  .regex(/^\S+$/, "a harness id must be non-empty and contain no whitespace")
  .brand<"HarnessId">();
export type HarnessId = z.output<typeof HarnessIdSchema>;

/** The id of a harness kind: the code that serves an instance. */
export const HarnessKindSchema = z
  .string()
  .regex(/^\S+$/, "a harness kind must be non-empty and contain no whitespace")
  .brand<"HarnessKind">();
export type HarnessKind = z.output<typeof HarnessKindSchema>;

/** The id of a machine: where an instance lives. */
export const MachineIdSchema = z
  .string()
  .regex(/^\S+$/, "a machine id must be non-empty and contain no whitespace")
  .brand<"MachineId">();
export type MachineId = z.output<typeof MachineIdSchema>;

/** The binary of an installation; an SDK has none. */
export const HarnessBinarySchema = z.object({
  path: z.string().min(1),
  version: z.string().min(1),
});
export type HarnessBinary = z.output<typeof HarnessBinarySchema>;

/** Which sides an installation has and what each can do. */
export const HarnessSidesSchema = SideCapabilitiesSchema;
export type HarnessSides = z.output<typeof HarnessSidesSchema>;

/** The id of a subscription quota pool: "openai-main", "anthropic-main". */
export const QuotaPoolIdSchema = z
  .string()
  .regex(/^\S+$/, "a quota pool id must be non-empty and contain no whitespace");
export type QuotaPoolId = z.output<typeof QuotaPoolIdSchema>;

/** A harness instance, as it is declared. */
export const HarnessSchema = z.object({
  id: HarnessIdSchema,
  kind: HarnessKindSchema,
  machine: MachineIdSchema,
  binary: HarnessBinarySchema.optional(),
  /** The directory of its settings and sessions. */
  home: z.string().min(1),
  /** The model each of its sessions runs unless the start names another; absent, the harness's own. */
  model: z.string().min(1).optional(),
  /** The default reasoning effort each of its sessions runs unless the start names another; absent, the harness's own. */
  effort: z.string().min(1).optional(),
  /** Optional host-configured default subscription quota pool id for this installation. */
  quotaPool: QuotaPoolIdSchema.optional(),
  sides: HarnessSidesSchema,
});
export type Harness = z.output<typeof HarnessSchema>;

export function harnessId(value: string): HarnessId {
  return HarnessIdSchema.parse(value);
}

export function harnessKind(value: string): HarnessKind {
  return HarnessKindSchema.parse(value);
}

export function machineId(value: string): MachineId {
  return MachineIdSchema.parse(value);
}
