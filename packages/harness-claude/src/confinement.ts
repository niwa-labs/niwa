/**
 * What Claude Code does inside niwa's box.
 *
 * Claude Code may confine its Bash commands with a sandbox of its own (`sandbox.enabled` in its
 * settings, off by default, so an owner's or a project's settings can turn it on), and macOS
 * refuses a sandbox nested in niwa's box. Boxed, the box is the confinement: the session is
 * launched with `sandbox: { enabled: false }`, which the SDK delivers as the flag settings of the
 * process (`--settings`). That layer stands over the user, project and local settings and merges
 * with whatever else the SDK puts in it, so nothing the owner configured is replaced but the sandbox.
 * Unboxed, the settings stay the owner's.
 *
 * The approval is the permission mode, which `SessionMode` already is for Claude Code (`ask` is
 * `default`, `auto` accepts edits, `full` bypasses), boxed or not.
 */

import { approvalOf } from "@niwa-labs/harness";
import type { HarnessConfinement, Posture } from "@niwa-labs/harness";

/** The sandbox settings of a session in a box: Claude Code's own sandbox pinned off. */
export const BOXED_SANDBOX = { enabled: false } as const;

/** The sandbox settings of a `box: "harness"` session: Claude Code's own sandbox pinned on. */
export const HARNESS_SANDBOX = { enabled: true } as const;

/** The SDK option (also `_meta.claudeCode.options` of the ACP adapter) a posture asks for: the sandbox pinned off, pinned on, or untouched. */
export function sandboxOptionOf(
  posture: Posture | undefined,
): { readonly sandbox: typeof BOXED_SANDBOX | typeof HARNESS_SANDBOX } | Record<string, never> {
  if (posture?.inner === "off") return { sandbox: BOXED_SANDBOX };
  if (posture?.inner === "on") return { sandbox: HARNESS_SANDBOX };
  return {};
}

/** Claude Code's sandbox is optional: boxed, it is pinned off; `box: "harness"`, it is pinned on; unboxed, it stays the owner's. */
export const claudeConfinement: HarnessConfinement = {
  inner: "os-optional",
  scope: "shell-only",
  note: "Confines Bash commands with Claude's built-in sandbox; built-in file tools stay governed by permissions.",
  resolve: ({ mode, confinement }) =>
    confinement.boxed
      ? { inner: "off", approval: approvalOf(mode), launch: {}, enforcedBy: { reach: "box", approval: "harness" } }
      : confinement.inner === "required"
        ? { inner: "on", approval: approvalOf(mode), launch: {}, enforcedBy: { reach: "harness", approval: "harness" } }
        : { inner: "none", approval: approvalOf(mode), launch: {}, enforcedBy: { reach: "nobody", approval: "harness" } },
};
