/**
 * What Grok Build does inside niwa's box and in `box: "harness"` mode.
 *
 * Grok Build ships an optional OS command sandbox (`xai-grok-sandbox`, Seatbelt on macOS and
 * Landlock on Linux) controlled by `GROK_SANDBOX` (`off`, `workspace`, `read-only`, `strict`).
 * Because macOS refuses nested Seatbelt sandboxes inside niwa's outer box, boxed sessions pin
 * `GROK_SANDBOX=off` so the outer box is the sole confinement layer. In `box: "harness"` mode
 * (`confinement.inner === "required"`), niwa pins `GROK_SANDBOX=workspace`. Unboxed without an
 * inner requirement, Grok keeps the owner's configured sandbox setting.
 */

import { approvalOf } from "@niwa-labs/harness";
import type { HarnessConfinement, Posture, SessionMode } from "@niwa-labs/harness";

/** The environment variable Grok Build reads to choose its OS sandbox profile. */
export const GROK_SANDBOX_ENV = "GROK_SANDBOX";

/** The posture of a Grok session running inside niwa's outer box. */
export function boxedPosture(mode: SessionMode = "auto"): Posture {
  return {
    inner: "off",
    approval: approvalOf(mode),
    launch: { env: { [GROK_SANDBOX_ENV]: "off" } },
    enforcedBy: { reach: "box", approval: "harness" },
  };
}

/** The posture of a Grok session confined by Grok's own OS sandbox (`box: "harness"`). */
export function harnessBoxPosture(mode: SessionMode = "auto"): Posture {
  return {
    inner: "on",
    approval: approvalOf(mode),
    launch: { env: { [GROK_SANDBOX_ENV]: "workspace" } },
    enforcedBy: { reach: "harness", approval: "harness" },
  };
}

/** Grok's sandbox is optional: boxed, pinned off; `box: "harness"`, pinned to `workspace`; unboxed, left to the owner. */
export const grokConfinement: HarnessConfinement = {
  inner: "os-optional",
  scope: "shell-only",
  note: "Confines shell commands with Seatbelt/Landlock via GROK_SANDBOX (workspace profile).",
  resolve: ({ mode, confinement }) =>
    confinement.boxed
      ? boxedPosture(mode)
      : confinement.inner === "required"
        ? harnessBoxPosture(mode)
        : {
            inner: "none",
            approval: approvalOf(mode),
            launch: {},
            enforcedBy: { reach: "nobody", approval: "harness" },
          },
};
