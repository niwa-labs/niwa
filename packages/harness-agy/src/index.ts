import {
  ADMITTED,
  NO_INSERT,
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

import { agyConfinement } from "./confinement.ts";
import {
  AGY_ATTACHMENTS,
  AGY_LAUNCH,
  AGY_TOOLS,
  agyControl,
  agyProgram,
} from "./control.ts";
import type { AgyControlOptions } from "./control.ts";
import { AGY_BIN_ENV, AGY_HOME_ENV, agyHome, agyProfile } from "./profile.ts";
import { AgySessionOptionsSchema } from "./protocol.ts";
import { AgyReading } from "./reading.ts";
import type { AgyReadingOptions } from "./reading.ts";

export { boxedPosture, agyConfinement, acpModeFor, harnessBoxPosture } from "./confinement.ts";
export {
  AGY_ATTACHMENTS,
  AGY_EFFORTS,
  AGY_LAUNCH,
  AGY_MODES,
  AGY_TOOLS,
  agyControl,
  agyProgram,
} from "./control.ts";
export type { AgyControlOptions, AgySessionControl } from "./control.ts";
export { agyRpcFailure, agyTurnFailure } from "./failure.ts";
export { AGY_HARNESS, FAKE_AGY, writeAgyFixtures } from "./fixtures.ts";
export { CANCELLED, permissionAsk, policyOutcome } from "./permission.ts";
export type { AgyPermissionPolicy, PermissionAsk, PermissionOutcome } from "./permission.ts";
export {
  DEFAULT_AGY_HOME,
  AGY_API_HOSTS,
  AGY_BIN_ENV,
  AGY_HOME_ENV,
  AGY_KEYCHAIN_SERVICE,
  agyHomeFlags,
  agyHome,
  agyProfile,
} from "./profile.ts";
export {
  AGY_ACP_ARGS,
  AGY_ACP_VERSION,
  AgySessionOptionsSchema,
  AgyAcpSession,
  AgyAcpTransport,
  AgyIncompatible,
  AgyRequestFailed,
  configOptionsOf,
  effortOptionOf,
  extractTurnUsage,
  mcpServersOf,
  modelOptionOf,
  openAgy,
  scrubAgyEnv,
} from "./protocol.ts";
export type { AgyAcpOptions, AgyConnection, AgySessionOptions, AgyTurnOutcome } from "./protocol.ts";
export { AGY_RAW_SCHEMA, AgyReading } from "./reading.ts";
export type { AgyReadingOptions } from "./reading.ts";
export { agySkills } from "./skills.ts";
export { agyToolShape } from "./tools.ts";

/** The program that runs Antigravity. */
export const AGY_BINARY = "agy";

/** The sides an Antigravity installation offers by default: reading and native ACP control. */
export const agySides: SideCapabilities = {
  reading: { list: true, read: true, watch: false },
  control: {
    start: true,
    resume: true,
    send: true,
    interrupt: true,
    ask: true,
    structuredOutput: false,
    launch: AGY_LAUNCH,
    tools: AGY_TOOLS,
    attachments: AGY_ATTACHMENTS,
  },
};

/** What the Antigravity kind declares it can serve. */
export const AGY_CAPABILITIES: KindCapabilities = {
  reading: { list: ADMITTED, read: ADMITTED, watch: UNSUPPORTED },
  control: {
    start: ADMITTED,
    resume: ADMITTED,
    send: ADMITTED,
    interrupt: ADMITTED,
    ask: ADMITTED,
    structuredOutput: UNSUPPORTED,
    launch: { model: ADMITTED, effort: AGY_LAUNCH.effort, modes: AGY_LAUNCH.modes },
    tools: { niwaOnly: UNSUPPORTED, allow: UNSUPPORTED },
    attachments: { image: ADMITTED, file: ADMITTED },
  },
  insert: NO_INSERT,
};

export const AGY_OPTIONS = kindOptions("agy", AgySessionOptionsSchema);

const AGY_DETECTION = {
  binary: AGY_BINARY,
  envVar: AGY_BIN_ENV,
  home: "~/.gemini/antigravity-cli",
  homeFromEnv: { variable: AGY_HOME_ENV, subdirectory: "." },
} as const;

export interface AgyInstanceOptions extends InstanceOptions {
  readonly control?: AgyControlOptions;
  readonly reading?: AgyReadingOptions;
}

export type AgyOptions = Partial<Omit<AgyInstanceOptions, "binary">> & {
  readonly binary?: string | AgyInstanceOptions["binary"];
};

/** The kind `"agy"`. */
export const agyKind = defineHarnessKind<AgyInstanceOptions>({
  name: "agy",
  capabilities: AGY_CAPABILITIES,
  implements: ["reading", "control"],
  sides: agySides,
  detect: AGY_DETECTION,
  options: AGY_OPTIONS,
  home: (options) => agyHome(options.home),
  profile: {
    status: "admitted",
    of: (options) => agyProfile(agyHome(options.home), agyProgram(options, options.control)[0]),
  },
  confinement: agyConfinement,
  bind: (options) => {
    const id = harnessId(options.id);
    return {
      reading: new AgyReading(id, { home: options.reading?.home ?? options.home }),
      control: agyControl(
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

/** One installation of Antigravity: `agy` at its default home unless the options say otherwise. */
export function agy(options: AgyOptions = {}): HarnessBinding {
  const { binary, ...rest } = options;
  const id = options.id ?? "agy";
  if (typeof binary === "string") {
    return agyKind.bind({
      ...rest,
      id,
      control: { ...rest.control, binary },
    });
  }
  return agyKind.bind({ ...rest, id, binary });
}
