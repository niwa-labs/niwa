/**
 * The Grok Build harness kind (`@niwa-labs/harness-grok`).
 *
 * Grok Build (`grok`) speaks native Agent Client Protocol v1 over stdio via
 * `grok agent --no-leader stdio`, registering `initialize`, `session/new`, `session/resume`,
 * `session/prompt` (with native `_meta.outputSchema` structured output and per-turn `usage`),
 * `session/cancel`, `session/close`, and `session/set_config_option` (`model` and
 * `reasoning_effort`).
 *
 * The kind serves both a control side (`grokControl`) and a read-only reading side (`GrokReading`)
 * over `$GROK_HOME/sessions/<encoded-cwd>/<id>/{summary.json,updates.jsonl}`.
 *
 * Capabilities not enforced fail-closed by `grok agent stdio` — specifically `tools: "niwa-only"`
 * and `tools: { allow }` — are declared unsupported and refused before launch.
 */

import {
  ADMITTED,
  NO_INSERT,
  NoOptions,
  UNSUPPORTED,
  defineHarnessKind,
  harnessId,
  kindOptions,
} from "@niwa-labs/harness";
import type {
  HarnessBinding,
  InstanceOptions,
  KindCapabilities,
  SideCapabilities,
} from "@niwa-labs/harness";

import { boxedPosture, grokConfinement, harnessBoxPosture } from "./confinement.ts";
import {
  GROK_ATTACHMENTS,
  GROK_EFFORTS,
  GROK_LAUNCH,
  GROK_MODES,
  GROK_TOOLS,
  grokControl,
  grokProgram,
} from "./control.ts";
import type { GrokControlOptions, GrokSessionControl } from "./control.ts";
import { GROK_BIN_ENV, GROK_HOME_ENV, grokHome, grokProfile } from "./profile.ts";
import { GROK_ACP_ARGS } from "./protocol.ts";
import { GrokReading } from "./reading.ts";
import type { GrokReadingOptions } from "./reading.ts";

export { boxedPosture, grokConfinement, GROK_SANDBOX_ENV, harnessBoxPosture } from "./confinement.ts";
export {
  GROK_ATTACHMENTS,
  GROK_EFFORTS,
  GROK_LAUNCH,
  GROK_MODES,
  GROK_TOOLS,
  grokControl,
  grokOutputSchema,
  grokProgram,
  parseAnswerJson,
  parseGrokModelsOutput,
} from "./control.ts";
export type { GrokControlOptions, GrokSessionControl } from "./control.ts";
export {
  FREE_USAGE_EXHAUSTED_CODE,
  GROK_OVERLOADED_MESSAGE,
  GROK_RATE_LIMITED_CODE,
  grokRpcFailure,
  grokTurnFailure,
} from "./failure.ts";
export { GROK_HARNESS, writeGrokFixtures } from "./fixtures.ts";
export { CANCELLED, permissionAsk, policyOutcome } from "./permission.ts";
export type { GrokPermissionPolicy, PermissionAsk, PermissionOutcome } from "./permission.ts";
export {
  DEFAULT_GROK_HOME,
  GROK_API_HOSTS,
  GROK_BIN_ENV,
  GROK_HOME_ENV,
  grokHome,
  grokProfile,
} from "./profile.ts";
export {
  GROK_ACP_ARGS,
  GROK_ACP_VERSION,
  GrokAcpSession,
  GrokAcpTransport,
  GrokIncompatible,
  GrokRefused,
  GrokRequestFailed,
  belongsToSession,
  configOptionsOf,
  effortOptionOf,
  extractTurnUsage,
  mcpServersOf,
  modelOptionOf,
  openGrok,
} from "./protocol.ts";
export type { GrokAcpOptions, GrokConnection, GrokTurnOutcome } from "./protocol.ts";
export { GROK_RAW_SCHEMA, GrokReading } from "./reading.ts";
export type { GrokReadingOptions } from "./reading.ts";
export { grokToolShape } from "./tools.ts";

/** The program that runs Grok Build. */
export const GROK_BINARY = "grok";

/** The sides a Grok Build installation offers by default: reading and native ACP control. */
export const grokSides: SideCapabilities = {
  reading: { list: true, read: true, watch: false },
  control: {
    start: true,
    resume: true,
    send: true,
    interrupt: true,
    ask: true,
    structuredOutput: true,
    launch: GROK_LAUNCH,
    tools: GROK_TOOLS,
    attachments: GROK_ATTACHMENTS,
  },
};

/** What the Grok Build kind declares it can serve. */
export const GROK_CAPABILITIES: KindCapabilities = {
  reading: { list: ADMITTED, read: ADMITTED, watch: UNSUPPORTED },
  control: {
    start: ADMITTED,
    resume: ADMITTED,
    send: ADMITTED,
    interrupt: ADMITTED,
    ask: ADMITTED,
    structuredOutput: ADMITTED,
    launch: { model: ADMITTED, effort: GROK_LAUNCH.effort, modes: GROK_LAUNCH.modes },
    tools: { niwaOnly: UNSUPPORTED, allow: UNSUPPORTED },
    attachments: { image: ADMITTED, file: UNSUPPORTED },
  },
  insert: NO_INSERT,
};

/** The options block a Grok session takes at its start: `grok`, with no kind-specific options yet. */
export const GROK_OPTIONS = kindOptions("grok", NoOptions);

const GROK_DETECTION = {
  binary: GROK_BINARY,
  envVar: GROK_BIN_ENV,
  home: "~/.grok",
  homeFromEnv: { variable: GROK_HOME_ENV, subdirectory: "." },
} as const;

export interface GrokInstanceOptions extends InstanceOptions {
  readonly control?: GrokControlOptions;
  readonly reading?: GrokReadingOptions;
}

export type GrokOptions = Partial<Omit<GrokInstanceOptions, "binary">> & {
  readonly binary?: string | GrokInstanceOptions["binary"];
};

/** The kind `"grok"`. */
export const grokKind = defineHarnessKind<GrokInstanceOptions>({
  name: "grok",
  capabilities: GROK_CAPABILITIES,
  implements: ["reading", "control"],
  sides: grokSides,
  detect: GROK_DETECTION,
  options: GROK_OPTIONS,
  home: (options) => grokHome(options.home),
  profile: {
    status: "admitted",
    of: (options) => grokProfile(grokHome(options.home), grokProgram(options, options.control)[0]),
  },
  confinement: grokConfinement,
  bind: (options) => {
    const id = harnessId(options.id);
    return {
      reading: new GrokReading(id, { home: options.reading?.home ?? options.home }),
      control: grokControl(
        {
          id,
          home: options.home,
          binary: options.binary,
          model: options.model,
          ...(options.effort === undefined ? {} : { effort: options.effort }),
        },
        options.control,
      ),
    };
  },
});

/** One installation of Grok Build: `grok` at its default home unless the options say otherwise. */
export function grok(options: GrokOptions = {}): HarnessBinding {
  const { binary, ...rest } = options;
  const id = options.id ?? "grok";
  if (typeof binary === "string") {
    return grokKind.bind({
      ...rest,
      id,
      control: { ...rest.control, program: [binary, ...GROK_ACP_ARGS] },
    });
  }
  return grokKind.bind({ ...rest, id, binary });
}
