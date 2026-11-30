/**
 * What Grok Build's ACP server asks of its client during a turn, mapped to Niwa's reverse
 * permission questions (`session/request_permission`).
 *
 * Only once-only options (`allow_once`, `reject_once`) are offered to a human reviewer so Niwa
 * never silently installs durable harness-side permission grants outside its own control. When no
 * `reverse` handler is provided, an explicit fallback policy (`"allow"` or `"deny"`, defaulting to
 * `"deny"`) selects the matching option or cancels safely.
 */

import { ACP_PERMISSION_CANCELLED, acpPermissionAsk, pickPermissionOption } from "@niwa-labs/acp";
import type { AcpPermissionAsk, AcpPermissionOption, AcpPermissionOutcome } from "@niwa-labs/acp";
import { z } from "zod";

/** What an answer to `session/request_permission` is, in ACP's wire shape. */
export type PermissionOutcome = AcpPermissionOutcome;

/** Fallback permission policy when no `reverse` handler is installed on the session. */
export type GrokPermissionPolicy = "allow" | "deny";

/** A permission request, as a question, and how an answer to it goes back. */
export type PermissionAsk = AcpPermissionAsk;

/** The outcome of a permission request that ends without an answer. */
export const CANCELLED: PermissionOutcome = ACP_PERMISSION_CANCELLED;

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
export function policyOutcome(params: unknown, policy: GrokPermissionPolicy): PermissionOutcome {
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
