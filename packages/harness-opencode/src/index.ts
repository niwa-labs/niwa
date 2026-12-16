/**
 * The OpenCode harness kind (`@niwa-labs/harness-opencode`).
 *
 * OpenCode (`opencode`) speaks native Agent Client Protocol v1 over stdio via
 * `opencode acp --cwd <cwd>`, registering `initialize`, `session/new`, `session/resume` /
 * `session/load`, `session/prompt`, `session/cancel`, `session/close`, and
 * `session/set_config_option` (`model` and `effort`).
 *
 * The kind serves both a control side (`opencodeControl`) and a read-only SQLite reading side
 * (`OpenCodeReading`) over `$XDG_DATA_HOME/opencode/opencode.db`. It has no insert side.
 *
 * Capabilities not enforced fail-closed over `opencode acp` — specifically `tools: "niwa-only"`,
 * `tools: { allow }`, `mode: "ask"`, native `structuredOutput`, and native `systemAppend` — are
 * declared unsupported and refused before launch.
 */

import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { ADMITTED, NO_INSERT, NoOptions, UNSUPPORTED, defineHarnessKind, kindOptions } from "@niwa-labs/harness";
import type { HarnessBinding, InstanceOptions, KindCapabilities, SideCapabilities } from "@niwa-labs/harness";

import { opencodeConfinement, xdgRootsOf } from "./box.ts";
import {
  OPENCODE_ATTACHMENTS,
  OPENCODE_EFFORTS,
  OPENCODE_LAUNCH,
  OPENCODE_TOOLS,
  opencodeControl,
} from "./control.ts";
import type { OpenCodeControlOptions } from "./control.ts";
import { OpenCodeReading } from "./reading.ts";
import { OPENCODE_BIN_ENV, defaultOpenCodeHome, installationHome } from "./storage.ts";

export { boxedEnvironment, boxedPosture, opencodeConfinement, xdgRootsOf } from "./box.ts";
export {
  OPENCODE_ATTACHMENTS,
  OPENCODE_EFFORTS,
  OPENCODE_LAUNCH,
  OPENCODE_TOOLS,
  opencodeControl,
  opencodeProgram,
} from "./control.ts";
export type { OpenCodeControlOptions, OpenCodePermissionPolicy, OpenCodeSessionControl } from "./control.ts";
export { opencodeRpcFailure, opencodeTurnFailure } from "./failure.ts";
export {
  CANCELLED,
  OPENCODE_MODES,
  OPENCODE_MODE_PERMISSIONS,
  opencodePermissionEnv,
  permissionAsk,
  policyOutcome,
} from "./permission.ts";
export type { OpenCodeMode, PermissionAsk, PermissionOutcome } from "./permission.ts";
export {
  OPENCODE_ACP_ARGS,
  OPENCODE_ACP_VERSION,
  OpenCodeAcpSession,
  OpenCodeAcpTransport,
  OpenCodeIncompatible,
  OpenCodeRequestFailed,
  configOptionsOf,
  effortOptionOf,
  extractTurnUsage,
  mcpServersOf,
  modelOptionOf,
  openOpenCode,
  promptBlocksOf,
} from "./protocol.ts";
export type { ConfigOption, OpenCodeAcpOptions, OpenCodeConnection, OpenCodeTurnOutcome } from "./protocol.ts";
export { OpenCodeReading, itemsOf, recordsOfMessage } from "./reading.ts";
export type { LoadedSession, OpenCodeReadingOptions } from "./reading.ts";
export { opencodeSkills } from "./skills.ts";
export { OPENCODE_BIN_ENV, STORAGE_ENV_NAMES, defaultOpenCodeHome, installationHome } from "./storage.ts";
export { OPENCODE_TOOLS as OPENCODE_TOOL_TABLE, opencodeToolShape } from "./tools.ts";

/** The program that runs OpenCode. */
export const OPENCODE_BINARY = "opencode";

/**
 * The sides an OpenCode installation offers by default: SQLite history reading and native ACP
 * control over `opencode acp`.
 *
 * `ask` is declared and `structuredOutput` is false: OpenCode ACP has no native structured output
 * schema, so niwa asks a session through a request answered with niwa's `submit-answer` action.
 */
export const opencodeSides: SideCapabilities = {
  reading: { list: true, read: true, watch: false },
  control: {
    start: true,
    resume: true,
    send: true,
    interrupt: true,
    ask: true,
    structuredOutput: false,
    launch: OPENCODE_LAUNCH,
    tools: OPENCODE_TOOLS,
    attachments: OPENCODE_ATTACHMENTS,
  },
};

/** What the OpenCode kind declares it can serve. */
export const OPENCODE_CAPABILITIES: KindCapabilities = {
  reading: { list: ADMITTED, read: ADMITTED, watch: UNSUPPORTED },
  control: {
    start: ADMITTED,
    resume: ADMITTED,
    send: ADMITTED,
    interrupt: ADMITTED,
    ask: ADMITTED,
    structuredOutput: UNSUPPORTED,
    launch: { model: ADMITTED, effort: OPENCODE_LAUNCH.effort, modes: OPENCODE_LAUNCH.modes },
    tools: { niwaOnly: UNSUPPORTED, allow: UNSUPPORTED },
    attachments: { image: ADMITTED, file: ADMITTED },
  },
  insert: NO_INSERT,
};

/** The block an OpenCode session takes at its start: `opencode`, with no option of its own yet. */
export const OPENCODE_OPTIONS = kindOptions("opencode", NoOptions);

/** How an OpenCode installation is found: the `opencode` binary and its `$XDG_DATA_HOME/opencode` home. */
const OPENCODE_DETECTION = {
  binary: OPENCODE_BINARY,
  envVar: OPENCODE_BIN_ENV,
  home: "~/.local/share/opencode",
  homeFromEnv: { variable: "XDG_DATA_HOME", subdirectory: "opencode" },
} as const;

/** What an installation of OpenCode is given: its id, home and model, and how its control side is set up. */
export interface OpenCodeInstanceOptions extends InstanceOptions {
  /** The state directory, ending in `opencode`. Defaults to `$XDG_DATA_HOME/opencode`. */
  readonly home?: string;
  /**
   * Launch settings for this installation. Both sides use the same data directory and database
   * selection. The model of the installation (`model`) is a `providerId/modelId`.
   */
  readonly control?: Omit<OpenCodeControlOptions, "harness" | "home" | "model">;
}

/** What the caller names of one installation: every part has a default. */
export type OpenCodeOptions = Partial<Omit<OpenCodeInstanceOptions, "binary">> & {
  readonly binary?: string | OpenCodeInstanceOptions["binary"];
};

function binaryOf({ binary, control }: OpenCodeOptions): string {
  const fromBinary = typeof binary === "string" ? binary : binary?.path;
  const named = control?.binary ?? fromBinary ?? (process.env[OPENCODE_BIN_ENV]?.trim() || OPENCODE_BINARY);
  // The executable must resolve before a session changes the working directory.
  if (/[\\/]/.test(named)) return resolve(named.startsWith("~/") ? join(homedir(), named.slice(2)) : named);
  return Bun.which(named, { PATH: control?.env?.["PATH"] ?? process.env["PATH"] }) ?? named;
}

function defaultHome({ control }: OpenCodeInstanceOptions): string {
  return defaultOpenCodeHome(control?.env);
}

/** Default OpenCode Zen, catalog, and standard model/subscription provider endpoints. */
export const OPENCODE_API_HOSTS = [
  "opencode.ai",
  "api.opencode.ai",
  "models.dev",
  "api.anthropic.com",
  "platform.claude.com",
  "api.openai.com",
  "chatgpt.com",
  "auth.openai.com",
  "generativelanguage.googleapis.com",
  "oauth2.googleapis.com",
  "api.deepseek.com",
  "api.x.ai",
  "auth.x.ai",
  "api.z.ai",
  "open.bigmodel.cn",
  "api.minimax.io",
  "agent.minimax.io",
  "openrouter.ai",
  "api.githubcopilot.com",
] as const;

/**
 * The kind `"opencode"`. Both sides share the installation's data directory (`$XDG_DATA_HOME/opencode`,
 * defaulting to `~/.local/share/opencode`).
 */
export const opencodeKind = defineHarnessKind<OpenCodeInstanceOptions>({
  name: "opencode",
  capabilities: OPENCODE_CAPABILITIES,
  implements: ["reading", "control"],
  sides: opencodeSides,
  detect: OPENCODE_DETECTION,
  options: OPENCODE_OPTIONS,
  home: defaultHome,
  confinement: opencodeConfinement,
  profile: {
    status: "admitted",
    of: (options) => {
      const data = installationHome(options.home);
      const configured = options.control?.env;
      const cli = binaryOf(options);
      return ({ home, env, bin }) => {
        const roots = xdgRootsOf({ ...env, ...configured }, home, process.cwd());
        return {
          read: [...bin(cli)],
          write: [
            data,
            join(roots.XDG_CONFIG_HOME, "opencode"),
            join(roots.XDG_STATE_HOME, "opencode"),
            join(roots.XDG_CACHE_HOME, "opencode"),
          ],
          net: [...OPENCODE_API_HOSTS],
        };
      };
    },
  },
  bind: (options) => {
    const { id, home, model, effort, control } = options;
    const shared = {
      harness: id,
      home,
      ...(control?.env === undefined ? {} : { env: control.env }),
    };
    return {
      reading: new OpenCodeReading(shared),
      control: opencodeControl({
        ...control,
        ...shared,
        binary: binaryOf(options),
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
      }),
    };
  },
});

/** One OpenCode installation, with the default id `opencode`. */
export function opencode(options: OpenCodeOptions = {}): HarnessBinding {
  const { binary, ...rest } = options;
  const id = options.id ?? "opencode";
  if (typeof binary === "string") {
    return opencodeKind.bind({
      ...rest,
      id,
      control: { ...rest.control, binary },
    });
  }
  return opencodeKind.bind({ ...rest, id, binary });
}
