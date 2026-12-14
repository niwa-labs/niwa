/**
 * What an outer box is, as the harness inside it needs to know: whether there is one, what holds
 * it, and whether another sandbox may be started in it.
 *
 * The planner knows no harness. It emits this value from the box it admitted, and the sessions
 * module hands it to the harness kind, which decides what its own sandbox and approvals become
 * inside it. A harness that keeps a sandbox of its own (`sandbox-exec`, Landlock) cannot start it
 * inside a box on macOS: the nested Seatbelt profile is refused and every command ends `EPERM`.
 */

import type { Sandbox, SandboxManifest } from "./sandbox.ts";

/** The outer box of a session's process, or the fact that there is none (optionally requiring the harness's own sandbox). */
export type Confinement =
  | { readonly boxed: false; readonly inner?: "required" }
  | {
    readonly boxed: true;
    /** The sandbox that holds the box. */
    readonly adapter: "srt" | "nono" | "bwrap";
    /** What enforces it on this machine. */
    readonly mechanism: "seatbelt" | "landlock" | "bwrap";
    /** Whether a process inside may start a sandbox of its own: never on Seatbelt. */
    readonly nesting: "forbidden" | "possible";
    /** `allow-list`: only the places listed are readable; `deny-list`: everything but the closed ones. */
    readonly readMode: "allow-list" | "deny-list";
    /** Every place the box may write. */
    readonly write: readonly string[];
    readonly net: "none" | "hosts" | "open";
    /** The box's own temp directory (`TMPDIR` of the process). */
    readonly scratch: string;
  };

/**
 * Files a program looks for up the directory tree from where it works, when they exist: the planner
 * grants each one that is there, as a file, and never the directories on the way. A file that is
 * there but closed to the box fails the program where a missing one is passed by.
 */
export interface AncestorProbe {
  /** The directory to start from (inclusive), absolute or under `~`. */
  readonly from: string;
  /** The file names to look for in each directory. A name that is a directory there is skipped. */
  readonly names: readonly string[];
  /** The last directory to look in (inclusive). Default: the root of the file system. */
  readonly until?: string;
}

/**
 * What Node reads walking up from `from` to find the scope of a module: the `package.json` that
 * exists, found but unreadable fails every import of the profile under it.
 */
export const nodeResolution = (from: string): AncestorProbe => ({ from, names: ["package.json"] });

/** The confinement of a process that runs in no box. */
export const UNBOXED: Confinement = { boxed: false };

/** The confinement of a process that runs outside niwa's box and requires the harness's own OS sandbox. */
export const HARNESS_BOX: Confinement = { boxed: false, inner: "required" };

/**
 * The confinement an admitted box gives its process. An adapter this module does not know (a
 * host's own) is taken as the stricter case: Seatbelt on macOS, nesting forbidden.
 */
export function confinementOf(
  sandbox: Pick<Sandbox, "name">,
  manifest: Pick<SandboxManifest, "policy">,
  scratch: string,
  platform: NodeJS.Platform = process.platform,
): Confinement {
  const policy = manifest.policy;
  const darwin = platform === "darwin";
  const adapter = sandbox.name === "nono" ? "nono" : sandbox.name === "bwrap" ? "bwrap" : "srt";
  const mechanism = adapter === "bwrap" ? "bwrap" : darwin ? "seatbelt" : adapter === "nono" ? "landlock" : "bwrap";
  const hosts = policy?.net ?? [];
  return {
    boxed: true,
    adapter,
    mechanism,
    nesting: adapter === "bwrap" ? "possible" : darwin ? "forbidden" : "possible",
    readMode: policy !== undefined ? ("only" in policy.read ? "allow-list" : "deny-list") : adapter === "bwrap" ? "allow-list" : "deny-list",
    write: [...(policy?.write ?? [])],
    net: hosts.length === 0 ? "none" : hosts.includes("*") ? "open" : "hosts",
    scratch,
  };
}
