/**
 * OpenCode ACP permission handling and working-mode policy (`session/request_permission`).
 *
 * Only once-only options (`allow_once`, `reject_once`) are offered to a human reviewer so Niwa
 * owns durable permission grants and never installs persistent harness-side approvals. When no
 * `reverse` handler is configured, an explicit fallback policy (`"allow"` or `"deny"`, defaulting
 * to `"deny"`) picks the matching once-only option or cancels safely.
 */

import { z } from "zod";

import { ACP_PERMISSION_CANCELLED, acpPermissionAsk, pickPermissionOption } from "@niwa-labs/acp";
import type { AcpPermissionAsk, AcpPermissionOption, AcpPermissionOutcome } from "@niwa-labs/acp";

/**
 * Working modes supported by OpenCode ACP (`auto`, `full`).
 *
 * Strict `ask` mode is refused because OpenCode can reuse saved project-wide approvals from its
 * own permission store before emitting an ACP permission request.
 */
export const OPENCODE_MODES = ["auto", "full"] as const;
export type OpenCodeMode = (typeof OPENCODE_MODES)[number];

/** What an answer to `session/request_permission` is, in ACP's wire shape. */
export type PermissionOutcome = AcpPermissionOutcome;

/** Fallback permission policy when no `reverse` handler is installed on the session. */
export type OpenCodePermissionPolicy = "allow" | "deny";

/** A permission request, as a question, and how an answer to it goes back. */
export type PermissionAsk = AcpPermissionAsk;

/** The outcome of a permission request that ends without an answer. */
export const CANCELLED: PermissionOutcome = ACP_PERMISSION_CANCELLED;

/**
 * Environment-level OpenCode permission rules for each supported working mode.
 *
 * Passed via `OPENCODE_PERMISSION` so `auto` permits built-in file tools and asks on everything
 * else (such as shell execution and external directory access), while `full` permits all tools.
 */
export const OPENCODE_MODE_PERMISSIONS: Readonly<Record<OpenCodeMode, Readonly<Record<string, "allow" | "ask">>>> = {
  auto: {
    "*": "ask",
    read: "allow",
    edit: "allow",
    glob: "allow",
    grep: "allow",
  },
  full: {
    "*": "allow",
  },
};

/** Serialized `OPENCODE_PERMISSION` environment value for a working mode. */
export function opencodePermissionEnv(mode: OpenCodeMode): string {
  return JSON.stringify(OPENCODE_MODE_PERMISSIONS[mode]);
}

const OfferedSchema = z.object({
  optionId: z.string().min(1),
  name: z.string().optional(),
  kind: z.string().optional(),
});

const OptionsOnlySchema = z.object({
  options: z.array(z.unknown()).default([]),
});

/** Map a `session/request_permission` payload into a Niwa `Question` and outcome resolver. */
export function permissionAsk(params: unknown): PermissionAsk {
  return acpPermissionAsk(params);
}

/** Choose a permission outcome directly under a static fallback policy when no `reverse` handler is set. */
export function policyOutcome(params: unknown, policy: OpenCodePermissionPolicy): PermissionOutcome {
  const parsed = OptionsOnlySchema.safeParse(params);
  const raw = parsed.success ? parsed.data.options : [];
  const once: AcpPermissionOption[] = raw.flatMap((entry) => {
    const option = OfferedSchema.safeParse(entry);
    return option.success && (option.data.kind === "allow_once" || option.data.kind === "reject_once")
      ? [option.data]
      : [];
  });
  const picked = pickPermissionOption(once, policy);
  return picked === undefined ? CANCELLED : { outcome: "selected", optionId: picked };
}
