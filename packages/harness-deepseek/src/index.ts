/**
 * The DeepSeek Harness harness kind.
 *
 * DeepSeek Harness (`dsh`, `@deepseek-ai/dsh`) is an external agent that speaks the Agent Client
 * Protocol v1 over the lines of its stdio: `dsh --profile acp` boots the `acp` profile, whose
 * patch (`packages/bundle/acp-app/cordis.patch.yml`) mounts the bridge of `@deepseek-ai/dsh-acp`.
 * The bridge registers `initialize`, `session/new`, `session/resume`, `session/prompt`,
 * `session/cancel`, `session/close` and `session/set_config_option`.
 *
 * The kind has a control side only: DeepSeek keeps the history in its own journal and restores it
 * by its native id, so niwa holds the binding of that id, the parameters of the launch, the
 * receipts of the turns and the outcome of a turn, and never reads the journal itself.
 *
 * What the bridge does not serve is named rather than emulated: reading the history, inserting a
 * prompt, a native structured answer and a hold on the tool set are all unsupported. Model and
 * reasoning effort (`off`, `low`, `high`, `max`) are set through ACP `session/set_config_option`
 * against the values the bridge advertises. A question is still asked: with no structured output
 * of its own, a session is asked by a request and answers through niwa's `submit-answer` action,
 * as pi's does.
 *
 * The compatibility of an installation is settled by the handshake, not by a version: the version
 * of the CLI and the version of the protocol are two different things, and only the handshake says
 * which protocol a build speaks.
 */

import { ADMITTED, NO_INSERT, NoOptions, UNSUPPORTED, defineHarnessKind, harnessId, kindOptions } from "@niwa-labs/harness";
import type { HarnessBinding, InstanceOptions, KindCapabilities, LaunchCapabilities, SideCapabilities } from "@niwa-labs/harness";

import { deepseekConfinement } from "./confinement.ts";
import {
  DEEPSEEK_ATTACHMENTS,
  DEEPSEEK_LAUNCH,
  DEEPSEEK_MODES,
  DEEPSEEK_TOOLS,
  deepseekControl,
  deepseekProgram,
} from "./control.ts";
import type { DeepSeekControlOptions, DeepSeekSessionControl } from "./control.ts";
import { DSH_BIN_ENV, DSH_HOME_ENV, deepseekProfile, dshHome } from "./profile.ts";
import { DEEPSEEK_ACP_ARGS } from "./protocol.ts";

export { boxedPosture, deepseekConfinement } from "./confinement.ts";
export { DEEPSEEK_ATTACHMENTS, DEEPSEEK_EFFORTS, DEEPSEEK_LAUNCH, DEEPSEEK_MODES, deepseekControl } from "./control.ts";
export type { DeepSeekControlOptions, DeepSeekSessionControl } from "./control.ts";
export { deepseekRpcFailure, deepseekTurnFailure } from "./failure.ts";
export {
  DEEPSEEK_OFFICIAL_MODELS,
  deepseekModelValue,
  mapDeepSeekConfigOptionsModels,
  parseDeepSeekDumpConfig,
  parseDeepSeekModelTuple,
  readDeepSeekFallbackModels,
} from "./models.ts";

export {
  DEFAULT_DSH_HOME,
  DEEPSEEK_API_HOST,
  DEEPSEEK_API_HOSTS,
  DSH_BIN_ENV,
  DSH_HOME_ENV,
  DSH_HOME_ENV as DEEPSEEK_HOME_ENV,
  deepseekProfile,
  dshHome,
} from "./profile.ts";

/** The program that runs the DeepSeek Harness. */
export const DSH_BINARY = "dsh";

/**
 * DeepSeek provides direct session control over ACP.
 *
 * `ask` is declared and `structuredOutput` is not: a turn ends with a stop reason, never with a value
 * that passed a schema, so niwa asks a session by a request, and the session answers it through the
 * `submit-answer` action of the niwa MCP server it is given.
 */
export const deepseekSides: SideCapabilities = {
  control: {
    start: true,
    resume: true,
    send: true,
    interrupt: true,
    ask: true,
    structuredOutput: false,
    launch: DEEPSEEK_LAUNCH,
    tools: DEEPSEEK_TOOLS,
    attachments: DEEPSEEK_ATTACHMENTS,
  },
};

/**
 * What the kind declares it can serve.
 *
 * What the bridge of the harness serves is admitted, as its own sources say: start, resume, send,
 * interrupt, ask (through `submit-answer`) and the choice of a model. Nothing is verified live, and
 * no broader installation and approval matrix has been verified. The rest is declared unsupported.
 */
export const DEEPSEEK_CAPABILITIES: KindCapabilities = {
  reading: { list: UNSUPPORTED, read: UNSUPPORTED, watch: UNSUPPORTED },
  control: {
    start: ADMITTED,
    resume: ADMITTED,
    send: ADMITTED,
    interrupt: ADMITTED,
    ask: ADMITTED,
    structuredOutput: UNSUPPORTED,
    launch: { model: ADMITTED, effort: DEEPSEEK_LAUNCH.effort, modes: DEEPSEEK_LAUNCH.modes },
    tools: { niwaOnly: UNSUPPORTED, allow: UNSUPPORTED },
    attachments: { image: UNSUPPORTED, file: UNSUPPORTED },
  },
  insert: NO_INSERT,
};

/** The block a DeepSeek session takes at its start: `deepseek`, with no option of its own yet. */
export const DEEPSEEK_OPTIONS = kindOptions("deepseek", NoOptions);

/**
 * How a DeepSeek Harness installation is found: the program that runs it, and the directory it
 * keeps its state in.
 *
 * The binary is `dsh`, and `DSH_BIN` points at it when the environment says so — the name of the
 * kind in capitals with `_BIN`, which the finding uses by itself.
 *
 * The home is `$DSH_HOME` when the environment names one, else `~/.dsh`: the two are the whole of
 * what the harness itself resolves its home from.
 */
const DEEPSEEK_DETECTION = {
  binary: DSH_BINARY,
  envVar: DSH_BIN_ENV,
  home: "~/.dsh",
  homeFromEnv: { variable: DSH_HOME_ENV, subdirectory: "." },
} as const;

/** What an installation of the DeepSeek Harness is given: its id, home, model and control side. */
export interface DeepSeekInstanceOptions extends InstanceOptions {
  /**
   * How the control side is set up: the program it runs, the home it works in and the model it
   * starts with. Its own defaults are used when it is absent.
   */
  readonly control?: DeepSeekControlOptions;
}

/** What the caller names of one installation: every part has a default. */
export type DeepSeekOptions = Partial<Omit<DeepSeekInstanceOptions, "binary">> & {
  readonly binary?: string | DeepSeekInstanceOptions["binary"];
};

/**
 * The kind "deepseek".
 *
 * Each installation is bound to its own home (default `$DSH_HOME`, else `~/.dsh`), and its
 * processes are started with it, so the sessions they write are the ones the harness itself keeps.
 */
export const deepseekKind = defineHarnessKind<DeepSeekInstanceOptions>({
  name: "deepseek",
  capabilities: DEEPSEEK_CAPABILITIES,
  implements: ["control"],
  sides: deepseekSides,
  detect: DEEPSEEK_DETECTION,
  options: DEEPSEEK_OPTIONS,
  home: (options) => dshHome(options.home),
  // Its program (the `dsh` launcher), the runtime that program runs on, the package it was
  // installed in and its home (profiles, sessions, cache, credentials). Its model endpoint is the
  // official one; a deployment that names another says so itself (`net`). Nothing of the user's own
  // home is given: the home of the harness is its own directory, not the user's.
  profile: {
    status: "admitted",
    of: (options) => deepseekProfile(dshHome(options.home), deepseekProgram(options, options.control)[0]),
  },
  // Always sandboxed by itself; boxed, an overlay turns that off and the box confines it.
  confinement: deepseekConfinement,
  bind: (options) => ({
    control: deepseekControl({
      id: harnessId(options.id),
      home: options.home,
      binary: options.binary,
      model: options.model,
      ...(options.effort === undefined ? {} : { effort: options.effort }),
    }, options.control),
  }),
});

/** One installation of the DeepSeek Harness: `dsh` at its default home unless the options say otherwise. */
export function deepseek(options: DeepSeekOptions = {}): HarnessBinding {
  const { binary, ...rest } = options;
  const id = options.id ?? "deepseek";
  if (typeof binary === "string") {
    return deepseekKind.bind({ ...rest, id, control: { ...rest.control, program: [binary, ...DEEPSEEK_ACP_ARGS] } });
  }
  return deepseekKind.bind({ ...rest, id, binary });
}
