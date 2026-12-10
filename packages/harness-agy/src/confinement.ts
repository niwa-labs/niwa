import { approvalOf } from "@niwa-labs/harness";
import type { HarnessConfinement, Posture, SessionMode } from "@niwa-labs/harness";

export function boxedPosture(mode: SessionMode = "auto"): Posture {
  return {
    inner: "off",
    approval: approvalOf(mode),
    launch: {},
    enforcedBy: { reach: "box", approval: "harness" },
  };
}

export function harnessBoxPosture(mode: SessionMode = "auto"): Posture {
  return {
    inner: "on",
    approval: approvalOf(mode),
    launch: { args: ["--sandbox"] },
    enforcedBy: { reach: "harness", approval: "harness" },
  };
}

export const agyConfinement: HarnessConfinement = {
  inner: "os-optional",
  scope: "shell-only",
  note: "Confines shell commands with Antigravity's OS terminal sandbox (--sandbox / auto mode).",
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

export function acpModeFor(mode: SessionMode, posture: Posture | undefined, availableModes: readonly string[]): string {
  if (mode !== "auto") return "default";
  return posture?.inner !== "off" && availableModes.includes("auto") ? "auto" : "accept-edits";
}
