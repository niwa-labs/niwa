/**
 * The records entry of the proc module: the two actions that run a command, the record that says
 * how a command ended, and the schemas they share. It needs the contracts of core, the box schemas
 * of the sandbox and zod, so a script or another plugin can name the actions.
 *
 * - `proc.run` always runs in a box: it writes its working directory and what its box takes, it
 *   has no network and no credentials. The box is what makes its class honest, so the class is
 *   `write` in `local`.
 * - `proc.exec` runs without a box, so nothing limits what it reaches. It is `irreversible` in
 *   `external`, and a grant has to name it.
 *
 * Output is never a field of a record beyond a bounded tail: the whole output is an artifact of the
 * host the record points at. A secret an environment variable takes is a reference, `secret("name")`
 * from core; the host resolves the value where the command starts, and it is never written down.
 */

import { ArtifactRefSchema, SecretName, SecretRef, actionRef, record } from "@niwa-labs/core";
import { BoxAccessSchema, BoxManifestSchema } from "@niwa-labs/sandbox";
import { z } from "zod";

/**
 * An absolute path as the target of a call, the form a rule names: a segment of a target holds no
 * whitespace, `*`, `@`, `:` or brace, so each such character, and `%`, is written as `%` and its
 * hex code (the bytes of its UTF-8, for one that has more than one). A path of plain segments is
 * its own target, so a rule written for it stays valid; one with a space is named as
 * `/work/My%20Project`. `%` is encoded too, so two paths never share a target.
 */
export function fileTarget(path: string): string {
  const escaped = (char: string): string =>
    [...new TextEncoder().encode(char)].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("");
  return path.replace(/[\s*@:{}%]/g, escaped);
}

/** The most a command may be given to finish, in milliseconds: an hour. */
export const MAX_TIMEOUT_MS = 3_600_000;

/** The minimum per-call tail size a caller may ask for, in bytes. */
export const MIN_TAIL_BYTES = 256;

/** The default bytes of output a result carries as its tail (2 KiB). */
export const DEFAULT_TAIL_BYTES = 2048;

/** The maximum per-call tail size a caller may ask for, in bytes (32 KiB). */
export const MAX_CALL_TAIL_BYTES = 32 * 1024;

/** The most bytes of output a host option may configure as its tail (64 KiB). */
export const MAX_TAIL_BYTES = 64 * 1024;

/** The longest working directory or program a call may name: what a path may be, so the record that names them stays small. */
const MAX_NAMED = 4096;

/** The name of an environment variable (the sandbox has its own, for its spec). */
const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "not a valid environment variable name");

/** The program and its arguments, as they are run. Nothing interprets them: a shell is `["sh", "-c", "…"]`. */
const Cmd = z
  .array(z.string())
  .min(1)
  .refine((argv) => argv[0] !== undefined && argv[0].length > 0, "the program must not be empty")
  .refine((argv) => argv[0] === undefined || argv[0].length <= MAX_NAMED, `the program must not be longer than ${String(MAX_NAMED)} characters`);

const Cwd = z
  .string()
  .max(MAX_NAMED, `the working directory must not be longer than ${String(MAX_NAMED)} characters`)
  .regex(/^\//, "the working directory must be an absolute path");

const Timeout = z.number().int().min(1).max(MAX_TIMEOUT_MS);

const TailBytes = z.number().int().min(MIN_TAIL_BYTES).max(MAX_CALL_TAIL_BYTES);

/**
 * How a command ended: it exited on its own, it was stopped for running out of time, or it was
 * stopped because the call was cancelled.
 */
export const ProcOutcome = z.enum(["exited", "timed-out", "cancelled"]);
export type ProcOutcome = z.infer<typeof ProcOutcome>;

/**
 * What a command did, as returned by `proc.run` and `proc.exec`. A command that exits with a
 * failure is a result, not a failed action: the caller reads `exit`.
 */
export const ProcResult = z.strictObject({
  outcome: ProcOutcome,
  /** The exit code; 128 and more is a signal. Null when the command was stopped, for its time or by a cancel. */
  exit: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
  /** The end of the output, bounded. The rest is in `output`. */
  tail: z.string(),
  /** Present and true when `tail` is shorter than the full output. */
  truncated: z.literal(true).optional(),
  /** Present and true when the stored output artifact was cut off by the capture limit or an unclosed pipe. */
  outputCut: z.literal(true).optional(),
  /** The output, stdout and stderr in the order they came, as an artifact of the host. */
  output: ArtifactRefSchema,
  /** Journal record id of the full `proc.finished` record (including sandbox manifest for `proc.run`). */
  record: z.string().min(1),
});
export type ProcResult = z.infer<typeof ProcResult>;

/** Canonical `proc.finished` record payload stored in the journal. */
const ProcRecordResult = z.strictObject({
  outcome: ProcOutcome,
  exit: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
  tail: z.string(),
  truncated: z.boolean(),
  outputCut: z.boolean(),
  output: ArtifactRefSchema,
});

export const procRun = actionRef("proc.run", {
  description:
    "Run a command in a local sandbox with writable cwd and no network or credentials. Omits box manifest by default (pass includeBox); use proc.exec when network or secrets are needed.",
  input: z.strictObject({
    cmd: Cmd.describe("Program and arguments argv array (no implicit shell)"),
    cwd: Cwd.describe("Working directory (writable, with isolated per-run TMPDIR)"),
    timeout: Timeout.describe("Timeout in ms before killing process group (1-3600000)"),
    env: z.record(EnvName, z.string()).optional().describe("Extra environment variables (besides PATH, HOME, TMPDIR)"),
    box: BoxAccessSchema.optional().describe("Sandbox profile/path rules ({ allow } or { only })"),
    tailBytes: TailBytes.optional().describe("Max output tail bytes returned (default 2048, max 32768)"),
    includeBox: z.boolean().optional().describe("Include full resolved sandbox manifest in response"),
  }),
  output: ProcResult.extend({ box: BoxManifestSchema.optional() }),
});

export const procExec = actionRef("proc.exec", {
  description:
    "Run an unsandboxed command with full filesystem/network access and host-resolved secret env vars (irreversible; redacts known secrets from output).",
  input: z.strictObject({
    cmd: Cmd.describe("Program and arguments argv array (never inline secrets here)"),
    cwd: Cwd.describe("Working directory path (grant target proc.exec@<cwd>)"),
    timeout: Timeout.describe("Timeout in ms before killing process group (1-3600000)"),
    env: z
      .record(EnvName, z.union([z.string(), SecretRef]))
      .optional()
      .describe("Environment map (values may be strings or secret(\"name\") refs)"),
    net: z.boolean().optional().describe("Declare network intent for owner approval prompts"),
    secrets: z.array(SecretName).optional().describe("Secret names injected as same-named env vars"),
    tailBytes: TailBytes.optional().describe("Max output tail bytes returned (default 2048, max 32768)"),
  }),
  output: ProcResult,
});

/** What a rule of the box answers when it is called: the caller holds it. */
const Held = z.strictObject({ held: z.literal(true) });

export const boxUse = actionRef("box.use", {
  description:
    "A rule, not a tool: `box.use@<profile>` in a grant lets a box take that profile beyond the host's default (`proc.run`, `session.start`). " +
    "Calling it answers that the caller holds the rule for `profile`; a call the grant does not cover is refused. Class: read, local.",
  input: z.strictObject({ profile: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/, "a profile name") }),
  output: Held,
  internal: true,
});

export const boxRead = actionRef("box.read", {
  description:
    "A rule, not a tool: `box.read@<path>` in a grant lets a box read that place beyond the host's default; a path a rule cannot hold is written with % and its hex code. " +
    "Calling it answers that the caller holds the rule for `path` (absolute, its real path is taken); a call the grant does not cover is refused. Class: read, local.",
  input: z.strictObject({ path: Cwd }),
  output: Held,
  internal: true,
});

export const boxWrite = actionRef("box.write", {
  description:
    "A rule, not a tool: `box.write@<path>` in a grant lets a box write (and read) that place beyond the host's default. " +
    "Calling it answers that the caller holds the rule for `path` (absolute, its real path is taken); a call the grant does not cover is refused. Class: read, local.",
  input: z.strictObject({ path: Cwd }),
  output: Held,
  internal: true,
});

export const boxNet = actionRef("box.net", {
  description:
    "A rule, not a tool: `box.net@<host>` in a grant lets a session's box reach that host beyond what its installation and the host's default give (a `proc.run` reaches none). " +
    "Calling it answers that the caller holds the rule for `host`; a call the grant does not cover is refused. Class: read, local.",
  input: z.strictObject({ host: z.string().regex(/^[^\s*@:{}/%]+$/, "a host") }),
  output: Held,
  internal: true,
});

/** A command ended. Written by both actions, once the output is stored. */
export const ProcFinished = record(
  "proc.finished",
  ProcRecordResult.extend({
    action: z.enum(["proc.run", "proc.exec"]),
    cwd: z.string(),
    /** The program, without its arguments: they may say more than a journal should keep. */
    program: z.string(),
    /** The manifest of the box of a `proc.run`; absent for `proc.exec`. */
    box: BoxManifestSchema.optional(),
  }),
  { providerOnly: "proc" },
);
export type ProcFinishedData = z.infer<typeof ProcFinished.schema>;

/** Every record type of the proc module. */
export const PROC_TYPES = [ProcFinished] as const;
