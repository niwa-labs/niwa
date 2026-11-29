/**
 * Confinement: what a harness's own sandbox and approvals become when niwa's box surrounds it.
 *
 * `SessionMode` mixes two things: how far the process reaches (an OS sandbox) and who is asked
 * before it acts (approval). Unboxed, a kind keeps its own meaning of the mode. Boxed, reach is the
 * box and nothing else: a harness that confines its commands with a sandbox of its own must turn it
 * off (macOS refuses a sandbox nested in a box), and the mode only chooses the approval. The kind
 * declares how; sessions resolve it before the launch and refuse a launch that would nest.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type { BoxProfile, Confinement } from "@niwa-labs/sandbox";

import type { SessionMode } from "./capabilities.ts";

/** Who is asked before the process acts: `ask` everything, `edits-auto` asks for the rest, `never` asks nothing. */
export type Approval = "ask" | "edits-auto" | "never";

/** The approval a mode asks for: `ask` is ask, `auto` is edits-auto, `full` is never. */
export function approvalOf(mode: SessionMode): Approval {
  return mode === "ask" ? "ask" : mode === "auto" ? "edits-auto" : "never";
}

/**
 * What a session's process is launched with, once its kind has met the confinement.
 *
 * `inner` is the state of the harness's own sandbox: `off`, `on`, or `none` when it has none.
 * `launch` is what the control side adds to the process: arguments, environment and the files the
 * arguments name (written by `writeLaunchFiles`). `enforcedBy` says who holds each guarantee.
 */
export interface Posture {
  readonly inner: "off" | "on" | "none";
  readonly approval: Approval;
  readonly launch: {
    readonly args?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
    /** Absolute paths, in a place the box lets the process read. */
    readonly files?: readonly { readonly path: string; readonly content: string }[];
  };
  readonly enforcedBy: {
    readonly reach: "box" | "harness" | "nobody";
    readonly approval: "niwa" | "harness" | "nobody";
  };
}

/** What a harness's own OS sandbox confines: only child shell commands, or the whole harness process. */
export type HarnessSandboxScope = "shell-only" | "process";

/** What a kind says of its own sandbox, and how it behaves inside niwa's box or in `box: "harness"` mode. */
export interface HarnessConfinement {
  /** `none`: no sandbox of its own. `os-optional`: one it may be run with. `os-always`: one it always runs. */
  readonly inner: "none" | "os-optional" | "os-always";
  /** What the harness's own OS sandbox actually restricts, when it has one. */
  readonly scope?: HarnessSandboxScope;
  /** Short human-readable summary of what the harness's own OS sandbox confines. */
  readonly note?: string;
  /**
   * The posture of a session of this kind. A refusal is final: the kind cannot be launched so.
   * `home` is the installation's home, where the kind may keep what it writes for the launch.
   */
  resolve(input: { readonly mode: SessionMode; readonly confinement: Confinement; readonly home: string }): Posture | { readonly refuse: string };
}

/**
 * The posture of a kind that declares nothing: it keeps its own behaviour, its sandbox (if it has
 * one) is not told about the box, and its approvals are its own.
 */
export function nativePosture(mode: SessionMode, confinement: Confinement): Posture {
  return {
    inner: "none",
    approval: approvalOf(mode),
    launch: {},
    enforcedBy: { reach: confinement.boxed ? "box" : "nobody", approval: "harness" },
  };
}

/** The posture a kind resolves to for a session, or what it declares by default. */
export function resolvePosture(
  kind: HarnessConfinement | undefined,
  input: { readonly mode: SessionMode; readonly confinement: Confinement; readonly home: string },
): Posture | { readonly refuse: string } {
  if (!input.confinement.boxed && input.confinement.inner === "required") {
    if (kind === undefined || kind.inner === "none") {
      return { refuse: "this harness has no OS sandbox of its own; use an outer box instead" };
    }
    return kind.resolve(input);
  }
  return kind === undefined ? nativePosture(input.mode, input.confinement) : kind.resolve(input);
}

/**
 * The profiles of the MCP servers a session is given, by origin (`mcp:<name>`): what each server
 * declares it reads, runs and reaches in the box, as a profile or the name of one. A server that
 * declares none adds none.
 */
export function mcpBoxProfiles(servers: readonly { readonly name: string; readonly box?: BoxProfile | string }[] | undefined): { readonly origin: string; readonly profile: BoxProfile | string }[] {
  return (servers ?? []).flatMap((server) => (server.box === undefined ? [] : [{ origin: `mcp:${server.name}`, profile: server.box }]));
}

/** Writes the files a posture's launch names, so the process finds them where its arguments say. */
export function writeLaunchFiles(posture: Posture): void {
  for (const file of posture.launch.files ?? []) {
    mkdirSync(dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.content);
  }
}
