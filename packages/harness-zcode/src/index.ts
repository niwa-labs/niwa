/**
 * The ZCode harness kind.
 *
 * It serves the reading side and the control side. The reading side reads the SQLite database
 * ZCode writes; the control side drives ZCode over `zcode app-server --stdio`. It has no insert
 * side.
 */

import { homedir } from "node:os";
import { join } from "node:path";

import { ADMITTED, NO_INSERT, UNSUPPORTED, VERIFIED, defineHarnessKind, kindOptions } from "@niwa-labs/harness";
import type { HarnessBinding, InstanceOptions, KindCapabilities, SideCapabilities } from "@niwa-labs/harness";
import { z } from "zod";

import { ZCODE_LAUNCH, zcodeControl } from "./control.ts";
import type { ZcodeControlOptions } from "./control.ts";
import { ZcodeReading } from "./reading.ts";
import { installationWrites } from "./storage.ts";

export { ZcodeReading } from "./reading.ts";
export type { ZcodeReadingOptions } from "./reading.ts";
export { zcodeControl } from "./control.ts";
export type { ZcodeControlOptions, ZcodeMcpOptions, ZcodePermissionPolicy, ZcodeSessionControl } from "./control.ts";
export {
  ZCODE_BUILTIN_PROVIDER_CONFIG_FILE_ENV,
  extractZcodeLiveModels,
  readZcodeConfiguredModels,
  resolveZcodeBuiltinConfigPath,
} from "./models.ts";

/**
 * The sides a ZCode instance has by default.
 *
 * The reading side lists and reads the sessions in the database; it does not follow a session
 * while it grows. The control side starts, resumes, sends, interrupts and asks; the session is
 * asked for JSON that matches the schema and the control side validates the answer: `ask` returns
 * a value that passed the schema.
 */
export const zcodeSides: SideCapabilities = {
  reading: { list: true, read: true, watch: false },
  control: {
    start: true,
    resume: true,
    send: true,
    interrupt: true,
    fork: false,
    ask: true,
    structuredOutput: true,
    launch: ZCODE_LAUNCH,
    tools: { niwaOnly: true, allow: true },
    attachments: { image: true, file: true },
  },
};

/** What the kind declares it can serve, proved against a live ZCode. */
export const ZCODE_CAPABILITIES: KindCapabilities = {
  reading: { list: VERIFIED, read: VERIFIED, watch: UNSUPPORTED },
  control: {
    start: VERIFIED,
    resume: VERIFIED,
    send: VERIFIED,
    interrupt: VERIFIED,
    fork: UNSUPPORTED,
    ask: VERIFIED,
    structuredOutput: VERIFIED,
    launch: { model: VERIFIED, effort: ZCODE_LAUNCH.effort, modes: ZCODE_LAUNCH.modes },
    tools: { niwaOnly: VERIFIED, allow: VERIFIED },
    attachments: { image: ADMITTED, file: ADMITTED },
  },
  insert: NO_INSERT,
};

/** The options accepted in a `zcode` block at session start and resume. */
export const ZcodeOptionsSchema = z.strictObject({
  /** Enable ZCode's built-in dynamic workflow tools (`create_workflow`, etc.) on this session. */
  dynamicWorkflow: z.union([z.boolean(), z.enum(["alwaysOn", "onDemand"])]).optional(),
});

/** The block a ZCode session takes at its start: `zcode`. */
export const ZCODE_OPTIONS = kindOptions("zcode", ZcodeOptionsSchema);

/** How a ZCode installation is found: the program that runs it, and the directory it keeps its sessions in. */
const ZCODE_DETECTION = {
  binary: "zcode",
  home: "~/.zcode",
} as const;

/** What an installation of ZCode is given: its id, home and model, and how its control side is set up. */
export interface ZcodeInstanceOptions extends InstanceOptions {
  /**
   * How the control side is set up: the reasoning level, what it does with a permission request,
   * the binary it drives and the ZCode fields of its MCP servers. Its own defaults are used when it
   * is absent. The model of the installation (`model`) is a `providerId/modelId`.
   */
  readonly control?: Omit<ZcodeControlOptions, "harness" | "home" | "model">;
}

/** What the caller names of one installation: every part has a default. */
export type ZcodeOptions = Partial<ZcodeInstanceOptions>;

/** Default ZCode / Z.ai and BigModel Coding Plan subscription, API, and OAuth endpoints. */
export const ZCODE_API_HOSTS = [
  "api.z.ai",
  "zcode.z.ai",
  "open.bigmodel.cn",
  "bigmodel.cn",
] as const;

/**
 * The kind "zcode". Each installation is bound to its own home (default `~/.zcode`): its sessions
 * are read from the database there, and its processes keep their sessions there.
 */
export const zcodeKind = defineHarnessKind<ZcodeInstanceOptions>({
  name: "zcode",
  capabilities: ZCODE_CAPABILITIES,
  implements: ["reading", "control"],
  sides: zcodeSides,
  detect: ZCODE_DETECTION,
  options: ZCODE_OPTIONS,
  home: () => join(homedir(), ".zcode"),
  // Its launcher, the runtime it runs on (the `node` profile), its home (sessions, their database,
  // sign-in and configuration), and its standard Z.ai / BigModel subscription and OAuth endpoints.
  // Installations using the browser broker opt in to binding in their private session temp.
  profile: {
    status: "admitted",
    of: ({ home, control }) => ({ bin }) => ({
      use: ["node"],
      read: bin(control?.binary ?? "zcode"),
      write: installationWrites(home),
      net: [...ZCODE_API_HOSTS],
    }),
  },
  bind: ({ id, home, model, effort, control }) => ({
    reading: new ZcodeReading({ harness: id, home }),
    control: zcodeControl({
      harness: id,
      home,
      ...(control ?? {}),
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
    }),
  }),
});

/** One installation of ZCode: `zcode` at `~/.zcode` unless the options say otherwise. */
export function zcode(options: ZcodeOptions = {}): HarnessBinding {
  return zcodeKind.bind({ ...options, id: options.id ?? "zcode" });
}

export { zcodeSkills } from "./skills.ts";
