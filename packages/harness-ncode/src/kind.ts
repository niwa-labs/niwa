/**
 * The `ncode` harness kind: the owner's fork of MiniMax Code.
 *
 * It serves the reading side (per-session durable SQLite stores, legacy shared durable history,
 * journals and ledgers) and the control side (`ncode acp`), with per-session permission modes,
 * tool isolation flags, ACP tool policies, account profiles, and tool permission marks.
 */

import { ADMITTED, NO_INSERT, UNSUPPORTED, VERIFIED, defineHarnessKind } from "@niwa-labs/harness";
import type { HarnessBinding, InstanceOptions, KindCapabilities, SideCapabilities } from "@niwa-labs/harness";

import { DEFAULT_BINARY, NCODE_ATTACHMENTS, NCODE_LAUNCH, ncodeControl } from "./control.ts";
import type { NcodeControlOptions } from "./control.ts";
import { distributionPrograms, externalToolsProgram, ncodeLauncher, versionedPrograms } from "./launcher.ts";
import { NCODE_OPTIONS, mergeNcodeOptions } from "./options.ts";
import type { NcodeSessionOptions } from "./options.ts";
import { DEFAULT_PROFILE, NCODE_HOME_ENV, NCODE_PROFILES_DIR, resolveNcodeLocation } from "./paths.ts";
import { NcodeReading } from "./reading.ts";

/**
 * The sides an Ncode instance has, with tool isolation only after launcher detection.
 */
function buildNcodeSides(niwaOnly = false, allow = true): SideCapabilities {
  return {
    reading: { list: true, read: true, watch: false },
    control: {
      start: true,
      resume: true,
      send: true,
      interrupt: true,
      ask: true,
      structuredOutput: true,
      launch: NCODE_LAUNCH,
      tools: { niwaOnly, allow },
      attachments: NCODE_ATTACHMENTS,
      delegation: true,
      goal: true,
    },
  };
}

/**
 * The sides an Ncode instance has by default: tool isolation only after the launcher proves it,
 * the exact per-session tool set through Ncode's ACP capability (a binary too old for it is
 * refused by name when a session asks for one).
 */
export const ncodeSides: SideCapabilities = buildNcodeSides(false, true);

/**
 * What the `ncode` kind declares it can serve. Tool isolation is available when the selected
 * launcher advertises both ACP options, and an exact per-session tool set rides Ncode's ACP
 * capability (`minimax-code/toolPolicy`).
 */
export function ncodeCapabilities(): KindCapabilities {
  return {
    reading: { list: VERIFIED, read: VERIFIED, watch: UNSUPPORTED },
    control: {
      start: VERIFIED,
      resume: ADMITTED,
      send: ADMITTED,
      interrupt: ADMITTED,
      ask: ADMITTED,
      structuredOutput: ADMITTED,
      launch: { model: ADMITTED, effort: NCODE_LAUNCH.effort, modes: NCODE_LAUNCH.modes },
      tools: {
        niwaOnly: ADMITTED,
        allow: ADMITTED,
      },
      attachments: { image: ADMITTED, file: UNSUPPORTED },
      delegation: ADMITTED,
      goal: ADMITTED,
    },
    insert: NO_INSERT,
  };
}

/** What an installation of `ncode` is given: its id, profile, ncodeHome/home, model, and control options. */
export interface NcodeInstanceOptions extends InstanceOptions {
  /**
   * The account profile the installation belongs to (`default` when omitted).
   * The profile directory is `<NCODE_HOME || ~/.ncode>/profiles/<profile || default>` unless an
   * explicit `home` is provided. Launch always passes explicit `--profile <profile|default>`.
   */
  readonly profile?: string;
  /**
   * Root Ncode directory (`NCODE_HOME`, default `~/.ncode`). Forwarded to the launched process as
   * `NCODE_HOME` when configured so launch, resume, reading, and sandbox target the exact same root.
   */
  readonly ncodeHome?: string;
  /** Default Ncode-specific session options (e.g. `{ ptc: true }`) applied unless overridden per session. */
  readonly ncode?: NcodeSessionOptions;
  /**
   * How the control side is set up: the binary, account profile, and permission policy.
   * Its own defaults are used when it is absent.
   */
  readonly control?: Omit<NcodeControlOptions, "harness" | "home" | "model">;
}

/** What the caller names of one Ncode installation: every part has a default. */
export type NcodeOptions = Partial<NcodeInstanceOptions>;

/** The profile an installation names, in its own options or its control side's. */
const profileNamed = (options: NcodeInstanceOptions): string | undefined => options.profile ?? options.control?.profile;

/** The Ncode root an installation names, in its own options or its control side's. */
const ncodeHomeNamed = (options: NcodeInstanceOptions): string | undefined => options.ncodeHome ?? options.control?.ncodeHome;

const binaryOf = (options: NcodeInstanceOptions): string =>
  options.control?.binary ?? options.binary?.path ?? DEFAULT_BINARY;

const locationOf = (options: NcodeInstanceOptions) =>
  resolveNcodeLocation({
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(ncodeHomeNamed(options) === undefined ? {} : { ncodeHome: ncodeHomeNamed(options) }),
    ...(profileNamed(options) === undefined ? {} : { profile: profileNamed(options) }),
  });

/** Default Ncode / MiniMax subscription, API, and OAuth endpoints (global and China regions). */
export const NCODE_API_HOSTS = [
  "agent.minimax.io",
  "account.minimax.io",
  "api.minimax.io",
  "platform.minimax.io",
  "agent.minimax.cn",
  "account.minimax.cn",
  "api.minimax.cn",
  "agent.minimaxi.com",
  "api.minimaxi.com",
  "www.minimaxi.com",
] as const;

const baseKind = defineHarnessKind<NcodeInstanceOptions>({
  name: "ncode",
  capabilities: ncodeCapabilities(),
  implements: ["reading", "control"],
  sides: buildNcodeSides(false, true),
  detect: {
    binary: "ncode",
    home: "~/.ncode/profiles/default",
    homeFromEnv: { variable: NCODE_HOME_ENV, subdirectory: `${NCODE_PROFILES_DIR}/${DEFAULT_PROFILE}` },
  },
  options: NCODE_OPTIONS,
  home: (options) => locationOf(options).home,
  // Its program, the runtime the program runs on, the active profile directory alone
  // (`<NCODE_HOME || ~/.ncode>/profiles/<profile || default>` — never the parent root or sibling
  // profiles), and its standard MiniMax subscription and OAuth endpoints.
  profile: {
    status: "verified",
    of: (options) => (context) => {
      const launcher = context.bin(binaryOf(options));
      const versioned = launcher[0] !== undefined ? versionedPrograms(launcher[0], context) : undefined;
      const distribution =
        launcher[0] !== undefined && versioned === undefined ? distributionPrograms(launcher[0], context) : [];
      // A versioned distribution carries its own runtime; any other runs on the `node` profile.
      return {
        ...(versioned === undefined ? { use: ["node"] } : {}),
        read: [...launcher, ...(versioned ?? distribution)],
        write: [options.home],
        net: [...NCODE_API_HOSTS],
      };
    },
  },
  bind: (options) => {
    const location = locationOf(options);
    return {
      reading: new NcodeReading({ harness: options.id, home: location.home }),
      control: ncodeControl({
        harness: options.id,
        ...(options.control ?? {}),
        ...(options.ncode === undefined && options.control?.ncode === undefined
          ? {}
          : { ncode: mergeNcodeOptions(options.ncode, options.control?.ncode) }),
        binary: binaryOf(options),
        ...(options.model === undefined ? {} : { model: options.model }),
        ...(options.effort === undefined ? {} : { effort: options.effort }),
        home: location.home,
        profile: location.profile,
        ...(location.ncodeHome === undefined ? {} : { ncodeHome: location.ncodeHome }),
      }),
    };
  },
});

/** The kind "ncode". */
export const ncodeKind = {
  ...baseKind,
  bind(options: NcodeInstanceOptions): HarnessBinding {
    const location = locationOf(options);
    const launcher = ncodeLauncher(binaryOf(options));
    const supported = launcher !== undefined && externalToolsProgram(launcher) !== undefined;
    // Ncode's control side speaks the ACP tool policy whatever the launcher probes: a binary too
    // old for it is refused by name when a session asks for an exact tool set, never left with
    // tools on silently.
    const sides = options.sides ?? buildNcodeSides(supported, true);
    const control = sides.control;
    return baseKind.bind({
      ...options,
      home: location.home,
      profile: location.profile,
      ...(location.ncodeHome === undefined ? {} : { ncodeHome: location.ncodeHome }),
      ...(launcher === undefined ? {} : { control: { ...options.control, binary: launcher.path } }),
      sides:
        !supported && control?.tools?.niwaOnly === true
          ? { ...sides, control: { ...control, tools: { ...control.tools, niwaOnly: false } } }
          : sides,
    });
  },
};

/** One installation of Ncode: `ncode` at `<NCODE_HOME || ~/.ncode>/profiles/<profile || default>` unless options say otherwise. */
export function ncode(options: NcodeOptions = {}): HarnessBinding {
  return ncodeKind.bind({ ...options, id: options.id ?? "ncode" });
}
