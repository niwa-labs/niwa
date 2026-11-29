/**
 * What the DeepSeek Harness does inside niwa's box.
 *
 * The harness always confines each command with its own `sandbox-exec`, and macOS refuses a sandbox
 * nested in niwa's box: every command ended `spawn EPERM`. Boxed, the box is the confinement, so a
 * session boots with an overlay (`--patch`) that turns the harness's sandbox off and keeps its
 * approvals: it still asks before it acts. The overlay is written under the harness home, the one
 * place a boxed session reads and writes.
 */

import { join } from "node:path";

import type { HarnessConfinement, Posture } from "@niwa-labs/harness";

/** The overlay: no sandbox of the harness's own, approval `ask` kept. */
const BOXED_PATCH = `# Written by niwa for boxed sessions: niwa's box confines the harness.
- id: sandbox-policy
  config:
    mode: danger-full-access
- id: permission
  config:
    defaultPreset: boxed
    presets:
      read-only:
        sandbox: read-only
        approval: ask
      workspace-write:
        sandbox: workspace-write
        approval: ask
      danger-full-access:
        sandbox: danger-full-access
        approval: never
      boxed:
        sandbox: danger-full-access
        approval: ask
`;

/** The posture of a session in a box: the harness's sandbox off through the overlay, approvals kept. */
export function boxedPosture(home: string): Posture {
  const path = join(home, "niwa", "boxed.patch.yml");
  return {
    inner: "off",
    approval: "ask",
    launch: { args: ["--patch", path], files: [{ path, content: BOXED_PATCH }] },
    enforcedBy: { reach: "box", approval: "harness" },
  };
}

/** The harness pins its own approval: `ask` is the one mode it serves, boxed or not. */
export const deepseekConfinement: HarnessConfinement = {
  inner: "os-always",
  scope: "shell-only",
  note: "Confines shell commands with sandbox-exec and asks approval before acting.",
  resolve: ({ confinement, home }) =>
    confinement.boxed
      ? boxedPosture(home)
      : { inner: "on", approval: "ask", launch: {}, enforcedBy: { reach: "harness", approval: "harness" } },
};
