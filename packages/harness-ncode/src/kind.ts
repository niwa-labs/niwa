/**
 * The `ncode` harness kind: the owner's fork of MiniMax Code.
 *
 * It serves the reading side (per-session durable SQLite stores, legacy shared durable history,
 * journals and ledgers) and the control side (`ncode acp`), with per-session permission modes,
 * tool isolation flags, ACP tool policies, account profiles, and tool permission marks.
 */

import { existsSync } from "node:fs";

import { ADMITTED, NO_INSERT, UNSUPPORTED, VERIFIED, defineHarnessKind } from "@niwa-labs/harness";
import type { HarnessBinding, InstanceOptions, KindCapabilities, SideCapabilities } from "@niwa-labs/harness";

import { DEFAULT_BINARY, NCODE_ATTACHMENTS, NCODE_LAUNCH, ncodeControl } from "./control.ts";
import type { NcodeControlOptions } from "./control.ts";
import { DEFAULT_PROFILE, durablePathOf, homeOfProfile } from "@niwa-labs/harness-mcode/shared";
import { distributionPrograms, externalToolsProgram, ncodeLauncher, versionedPrograms } from "./launcher.ts";
import { NCODE_OPTIONS, mergeNcodeOptions } from "./options.ts";
import type { NcodeSessionOptions } from "./options.ts";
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
    },
    insert: NO_INSERT,
  };
}

/** What an installation of `ncode` is given: its id, profile, home, model, and control options. */
export interface NcodeInstanceOptions extends InstanceOptions {
  /**
   * The account profile the installation belongs to. The control side is started with it, and the
   * home is derived from it (`default` is `~/.minimax`, any other `~/.minimax-<profile>`) when no
   * home is given. Without a profile the control side is started with `--profile default` when the
   * home holds a durable history (whose wrapper has a default profile of its own that could move
   * sessions to another home), and without one otherwise.
   */
  readonly profile?: string;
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

const binaryOf = (options: NcodeInstanceOptions): string =>
  options.control?.binary ?? options.binary?.path ?? DEFAULT_BINARY;

/**
 * The profile the control side is started with. A profile that is named is passed. Without one,
 * a home with a durable history is started with `--profile default`, so that the default profile
 * of the launcher wrapper cannot move sessions to another home.
 */
function profileOf(options: NcodeInstanceOptions & { readonly home: string }): { profile?: string } {
  const named = profileNamed(options);
  if (named !== undefined) return { profile: named };
  return existsSync(durablePathOf(options.home)) ? { profile: DEFAULT_PROFILE } : {};
}

const baseKind = defineHarnessKind<NcodeInstanceOptions>({
  name: "ncode",
  capabilities: ncodeCapabilities(),
  implements: ["reading", "control"],
  sides: buildNcodeSides(false, true),
  detect: { binary: "ncode", home: "~/.minimax" },
  options: NCODE_OPTIONS,
  home: (options) => homeOfProfile(profileNamed(options)),
  // Its program, the runtime the program runs on, and the home of its profile (sign-in, sessions,
  // logs, configuration). Its model endpoint depends on the profile: the installation names it (`net`).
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
      };
    },
  },
  bind: (options) => ({
    reading: new NcodeReading({ harness: options.id, home: options.home }),
    control: ncodeControl({
      harness: options.id,
      ...(options.control ?? {}),
      ...(options.ncode === undefined && options.control?.ncode === undefined
        ? {}
        : { ncode: mergeNcodeOptions(options.ncode, options.control?.ncode) }),
      binary: binaryOf(options),
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.effort === undefined ? {} : { effort: options.effort }),
      home: options.home,
      ...profileOf(options),
    }),
  }),
});

/** The kind "ncode". */
export const ncodeKind = {
  ...baseKind,
  bind(options: NcodeInstanceOptions): HarnessBinding {
    const launcher = ncodeLauncher(binaryOf(options));
    const supported = launcher !== undefined && externalToolsProgram(launcher) !== undefined;
    // Ncode's control side speaks the ACP tool policy whatever the launcher probes: a binary too
    // old for it is refused by name when a session asks for an exact tool set, never left with
    // tools on silently.
    const sides = options.sides ?? buildNcodeSides(supported, true);
    const control = sides.control;
    return baseKind.bind({
      ...options,
      ...(launcher === undefined ? {} : { control: { ...options.control, binary: launcher.path } }),
      sides:
        !supported && control?.tools?.niwaOnly === true
          ? { ...sides, control: { ...control, tools: { ...control.tools, niwaOnly: false } } }
          : sides,
    });
  },
};

/** One installation of Ncode: `ncode` at the home of its profile (`~/.minimax`) unless the options say otherwise. */
export function ncode(options: NcodeOptions = {}): HarnessBinding {
  return ncodeKind.bind({ ...options, id: options.id ?? "ncode" });
}
