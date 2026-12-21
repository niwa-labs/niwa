/**
 * The `mcode` harness kind: the published `@minimax-ai/code`.
 *
 * It reads the files MiniMax Code writes and drives `mcode acp` over the Agent Client Protocol.
 */

import { homedir } from "node:os";
import { join } from "node:path";

import { ADMITTED, NO_INSERT, NoOptions, UNSUPPORTED, VERIFIED, defineHarnessKind, kindOptions } from "@niwa-labs/harness";
import type { HarnessBinding, InstanceOptions, KindCapabilities, SideCapabilities } from "@niwa-labs/harness";

import { DEFAULT_BINARY, MCODE_ATTACHMENTS, MCODE_LAUNCH, mcodeControl } from "./control.ts";
import type { McodeControlOptions } from "./control.ts";
import { McodeReading } from "./reading.ts";

/**
 * The sides an upstream MiniMax Code instance has by default.
 *
 * The reading side lists and reads the files MiniMax Code writes; it does not follow a session
 * while it grows. The control side starts, resumes, sends, interrupts and asks; the agent is
 * asked for JSON that matches the schema and the control side validates the answer: `ask` returns
 * a value that passed the schema.
 */
export const mcodeSides: SideCapabilities = {
  reading: { list: true, read: true, watch: false },
  control: {
    start: true,
    resume: true,
    send: true,
    interrupt: true,
    ask: true,
    structuredOutput: true,
    launch: MCODE_LAUNCH,
    tools: { niwaOnly: false, allow: false },
    attachments: MCODE_ATTACHMENTS,
    delegation: true,
    goal: true,
  },
};

/** What the `mcode` kind declares it can serve. */
export function mcodeCapabilities(): KindCapabilities {
  return {
    reading: { list: VERIFIED, read: VERIFIED, watch: UNSUPPORTED },
    control: {
      start: VERIFIED,
      resume: VERIFIED,
      send: VERIFIED,
      interrupt: VERIFIED,
      ask: VERIFIED,
      structuredOutput: VERIFIED,
      launch: { model: VERIFIED, effort: MCODE_LAUNCH.effort, modes: MCODE_LAUNCH.modes },
      tools: { niwaOnly: UNSUPPORTED, allow: UNSUPPORTED },
      attachments: { image: ADMITTED, file: UNSUPPORTED },
      delegation: ADMITTED,
      goal: ADMITTED,
    },
    insert: NO_INSERT,
  };
}

/** What an installation of `mcode` is given: its id, home and model, and how its control side is set up. */
export interface McodeInstanceOptions extends InstanceOptions {
  /**
   * How the control side is set up: the binary, mode, model, effort and permission policy.
   * Its own defaults are used when it is absent.
   */
  readonly control?: Omit<McodeControlOptions, "harness" | "home" | "model">;
}

/** What the caller names of one `mcode` installation: every part has a default. */
export type McodeOptions = Partial<McodeInstanceOptions>;

const binaryOf = (options: McodeInstanceOptions): string =>
  options.control?.binary ?? options.binary?.path ?? DEFAULT_BINARY;

/** Default MiniMax Code subscription, API, and OAuth endpoints (global and China regions). */
export const MCODE_API_HOSTS = [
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

/** The kind "mcode". */
export const mcodeKind = defineHarnessKind<McodeInstanceOptions>({
  name: "mcode",
  capabilities: mcodeCapabilities(),
  implements: ["reading", "control"],
  sides: mcodeSides,
  detect: { binary: "mcode", home: "~/.minimax" },
  options: kindOptions("mcode", NoOptions),
  home: () => join(homedir(), ".minimax"),
  // Its program, the runtime the program runs on, its home directory (sign-in, sessions,
  // logs, configuration), and its standard MiniMax subscription and OAuth endpoints.
  profile: {
    status: "admitted",
    of: (options) => (context) => ({
      use: ["node"],
      read: context.bin(binaryOf(options)),
      write: [options.home],
      net: [...MCODE_API_HOSTS],
    }),
  },
  bind: (options) => ({
    reading: new McodeReading({ harness: options.id, home: options.home }),
    control: mcodeControl({
      harness: options.id,
      ...(options.control ?? {}),
      binary: binaryOf(options),
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.effort === undefined ? {} : { effort: options.effort }),
      home: options.home,
    }),
  }),
});

/** One installation of the published build: `mcode` at `~/.minimax` unless the options say otherwise. */
export function mcode(options: McodeOptions = {}): HarnessBinding {
  return mcodeKind.bind({ ...options, id: options.id ?? "mcode" });
}
