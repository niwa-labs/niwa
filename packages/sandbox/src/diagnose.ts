/**
 * Why a boxed process was denied, and how to run its command again by hand.
 *
 * An allow-list box turns a missing grant into `EPERM` (`Operation not permitted`), and the message
 * names a path or nothing at all. `explain` classifies one path against a box; `denialHints` finds
 * the paths in the text a failed process left behind and explains each; `reproduce` gives the exact
 * argv that starts the same command in the same box.
 *
 * Hints are heuristic. Seatbelt gives no denial stream, and the same message comes from a
 * path the box never granted, from a program that cannot be run, and from a sandbox started inside
 * the box. A hint is a lead to follow, never a verdict on the failure.
 */

import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

import { z } from "zod";

import { placeTarget } from "./access.ts";
import type { BoxPlan } from "./access.ts";
import { covers, homeExpanded, realPlace } from "./profile.ts";
import type { BoxPolicy, Reproduction, Sandbox } from "./sandbox.ts";
import type { BoxSpec } from "./spec.ts";

export const DenialOpSchema = z.enum(["read", "write", "exec", "net", "nested-sandbox"]);

export const DenialHintSchema = z.object({
  /** What the process was doing. `net` names a host in `path`; `nested-sandbox` names nothing. */
  op: DenialOpSchema,
  /** The place the text names, as it names it. */
  path: z.string().optional(),
  /** The line the hint was read from, cut to a bounded length. */
  evidence: z.string(),
  /**
   * `always-closed`: a place niwa keeps from every box (the user's keys, niwa's own state).
   * `closed-other-install`: a place of a profile or an installation this box did not take.
   * `not-granted`: nothing in the box lets it. `granted`: the box does let it, so the denial came from elsewhere.
   */
  verdict: z.enum(["always-closed", "closed-other-install", "not-granted", "granted"]),
  /** Who closed the place, or what granted it. */
  owner: z.string().optional(),
  /** What to change, in the words of a box request. */
  fix: z.string().optional(),
});
export type DenialHint = z.output<typeof DenialHintSchema>;

/**
 * What explain needs of a box: a plan has it, and so has a recorded manifest. The policy, when
 * the box has one, says what the sandbox itself adds (srt reads everything not closed).
 */
export interface BoxView {
  readonly cwd: string;
  readonly paths: BoxPlan["paths"];
  readonly closed: BoxPlan["closed"];
  readonly net?: BoxPlan["net"];
  readonly policy?: Pick<BoxPolicy, "write" | "devices" | "read" | "net">;
}

/** The most hints one failure carries. */
export const MAX_HINTS = 8;

const EVIDENCE_LIMIT = 300;

/** A box's place of a path: `~` expanded, relative to the box's directory, links resolved. */
function placeOf(path: string, cwd: string): string {
  const home = homedir();
  const expanded = homeExpanded(path, home);
  return realPlace(isAbsolute(expanded) ? expanded : resolve(cwd, expanded), home);
}

function allowEntry(op: "read" | "write" | "exec", place: string): { item: string; rule: string } {
  const mode = op === "write" ? "write" : "read";
  return { item: `${mode}:${place}`, rule: `box.${mode}@${placeTarget(place)}` };
}

/** Does the sandbox's own policy let the process do this? Only a policy that says so decides. */
function policyAllows(policy: NonNullable<BoxView["policy"]>, op: "read" | "write" | "exec", places: readonly string[]): boolean {
  const covered = (roots: readonly string[]) => places.some((place) => roots.some((root) => covers(root, place)));
  if (op === "write") return covered(policy.write) || covered(policy.devices);
  if ("only" in policy.read) return covered(policy.read.only) || covered(policy.write);
  return !covered(policy.read.except);
}

/**
 * Where one path stands in a box: kept closed, left out, or granted. `net` takes a host in `path`.
 * A closed place wins over a grant inside it, as it does in the sandboxes.
 */
export function explain(plan: BoxView, query: { readonly path: string; readonly op: DenialHint["op"] }): DenialHint {
  const { op } = query;
  if (op === "nested-sandbox") {
    return {
      op,
      evidence: "a sandbox was started inside the box",
      verdict: "not-granted",
      fix: "turn the harness's own sandbox off inside the box (its posture must be inner: off); Seatbelt refuses a nested profile",
    };
  }
  if (op === "net") {
    const host = query.path;
    const hosts = plan.net ?? [];
    const found = hosts.find((one) => one.host === host || one.host === "*" || (one.host.startsWith("*.") && host.endsWith(one.host.slice(1))));
    if (found !== undefined || (plan.policy?.net ?? []).some((one) => one === host || one === "*")) {
      return { op, path: host, evidence: "", verdict: "granted", ...(found === undefined ? {} : { owner: found.from }) };
    }
    return { op, path: host, evidence: "", verdict: "not-granted", fix: `add "net:${host}" to the box allow (needs rule box.net@${host})` };
  }
  const place = placeOf(query.path, plan.cwd);
  const places = [...new Set([place, resolve(plan.cwd, homeExpanded(query.path))])];
  const shut = plan.closed.find((one) => places.some((each) => covers(realPlace(one.path), each)));
  if (shut !== undefined) {
    const separator = shut.from.indexOf(":");
    const kind = separator < 0 ? shut.from : shut.from.slice(0, separator);
    const owner = separator < 0 ? shut.from : shut.from.slice(separator + 1);
    if (kind === "harness") {
      return {
        op, path: query.path, evidence: "", verdict: "closed-other-install", owner,
        fix: `${place} belongs to the installation ${owner}; only its own sessions see it`,
      };
    }
    if (kind === "profile") {
      return { op, path: query.path, evidence: "", verdict: "closed-other-install", owner, fix: `add "${owner}" to the box allow (needs rule box.use@${owner})` };
    }
    // The user's keys stay shut unless the box names the place; niwa's own state is never opened.
    const fix = kind === "closed" ? (() => {
      const entry = allowEntry(op, place);
      return `add "${entry.item}" to the box allow, only if the process truly needs it (needs rule ${entry.rule})`;
    })() : undefined;
    return { op, path: query.path, evidence: "", verdict: "always-closed", owner: shut.from, ...(fix === undefined ? {} : { fix }) };
  }
  const wanted = op === "write" ? ["write"] : ["read", "write"];
  const grant = plan.paths.find((one) => wanted.includes(one.mode) && places.some((each) => covers(one.path, each)));
  if (grant !== undefined) return { op, path: query.path, evidence: "", verdict: "granted", owner: grant.from };
  if (plan.policy !== undefined && policyAllows(plan.policy, op, places)) {
    return { op, path: query.path, evidence: "", verdict: "granted", owner: "sandbox" };
  }
  const entry = allowEntry(op, place);
  return { op, path: query.path, evidence: "", verdict: "not-granted", fix: `add "${entry.item}" to the box allow (needs rule ${entry.rule})` };
}

const WRITING = new Set([
  "mkdir", "mkdtemp", "unlink", "rename", "rmdir", "rm", "copyfile", "cp", "symlink", "link", "chmod", "chown", "utime", "utimes",
  "truncate", "write", "writefile", "appendfile", "lchown", "lutimes", "futimes",
]);
const READING = new Set(["open", "read", "readfile", "stat", "lstat", "access", "readdir", "scandir", "opendir", "readlink", "realpath", "statfs"]);

/** Commands whose denial is a read; every other one is taken for a write, as a shell redirection is. */
const READERS = new Set(["cat", "ls", "head", "tail", "grep", "rg", "less", "more", "stat", "find", "wc", "sed", "diff", "file", "du", "tree", "readlink", "sort", "cut", "awk"]);

function cut(line: string): string {
  const text = line.trim();
  return text.length <= EVIDENCE_LIMIT ? text : `${text.slice(0, EVIDENCE_LIMIT)}...`;
}

function tidy(path: string): string {
  return path.trim().replace(/^['"`]+|['"`.,;]+$/g, "");
}

interface Found {
  readonly op: DenialHint["op"];
  readonly path?: string;
}

const DENIED = "(?:Operation not permitted|Permission denied)";
// `/Users/x/out.txt` or `~/x` or a path that has spaces in it, up to the colon of the message.
const NAMED = "((?:~/|/)(?:(?!: )[^\\n])*?)";

/** What one line of text says was denied, when it says it. The first reading that fits wins. */
function readLine(line: string): Found | undefined {
  // A sandbox started inside the box: its profile is refused, whatever command ran.
  if (/sandbox_apply|sandbox-exec:.*(?:not permitted|failed|deny)|bwrap:.*(?:namespace|Operation not permitted)/i.test(line)) {
    return { op: "nested-sandbox" };
  }
  // node: `EPERM: operation not permitted, open '/Users/x/package.json'`, and `rename 'a' -> 'b'`.
  const node = /\b(?:EPERM|EACCES)\b[:\s]+(?:operation not permitted|permission denied),?\s+(\w+)(?:\s+'([^']*)')?(?:\s+->\s+'([^']*)')?/i.exec(line);
  if (node !== null) {
    const call = (node[1] ?? "").toLowerCase();
    const path = node[3] ?? node[2];
    if (path === undefined) return undefined;
    if (call === "spawn" || call === "execve" || call === "posix_spawn") return { op: "exec", path };
    return { op: WRITING.has(call) ? "write" : READING.has(call) ? "read" : "write", path };
  }
  // node: `Error: spawn EPERM`, or `spawn /usr/bin/x EPERM`.
  const spawned = /\bspawn(?:Sync)?\s+(?:(\S+)\s+)?EPERM\b/i.exec(line);
  if (spawned !== null) return spawned[1] === undefined ? { op: "exec" } : { op: "exec", path: spawned[1] };
  // python, zsh: `operation not permitted: '/x'`, `zsh:1: operation not permitted: /Users/x/a`.
  const trailing = new RegExp(`${DENIED}:\\s+(.+)$`, "i").exec(line);
  if (trailing !== null && trailing[1] !== undefined) {
    const path = tidy(trailing[1]);
    if (path !== "") return { op: "write", path };
  }
  // bash, coreutils: `bash: line 1: /Users/x/out.txt: Operation not permitted`, `cp: cannot create regular file '/x': ...`.
  const absolute = new RegExp(`${NAMED}['"\`]?:\\s*${DENIED}`, "i").exec(line);
  if (absolute !== null && absolute[1] !== undefined) {
    const command = /^\s*(?:\S*\/)?([\w.+-]+):/.exec(line)?.[1]?.toLowerCase();
    return { op: command !== undefined && READERS.has(command) ? "read" : "write", path: tidy(absolute[1]) };
  }
  // The same with a path relative to where the command ran: `bash: out.txt: Operation not permitted`.
  const relative = new RegExp(`^\\s*((?:\\S*/)?[\\w.+-]+):\\s*(?:line \\d+:\\s*)?([^\\s:'"][^:\\n]*?)['"\`]?:\\s*${DENIED}`, "i").exec(line);
  if (relative !== null && relative[1] !== undefined && relative[2] !== undefined) {
    const command = relative[1].split("/").pop()?.toLowerCase() ?? "";
    return { op: READERS.has(command) ? "read" : "write", path: tidy(relative[2]) };
  }
  return undefined;
}

/**
 * The denials a failed process's own words point at, each explained against the box it ran in.
 * Bounded to `MAX_HINTS`, one per operation and path. Never throws: a text that cannot be read
 * has no hints.
 */
export function denialHints(plan: BoxView, text: string): DenialHint[] {
  const hints: DenialHint[] = [];
  const seen = new Set<string>();
  try {
    for (const line of text.split(/\r?\n/)) {
      if (hints.length >= MAX_HINTS) break;
      if (line.length > 4000 || !/EPERM|EACCES|not permitted|permission denied|sandbox_apply|sandbox-exec|bwrap/i.test(line)) continue;
      const found = readLine(line);
      if (found === undefined) continue;
      const key = `${found.op}\0${found.path ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const explained = found.path === undefined && found.op !== "nested-sandbox"
        ? {
          op: found.op,
          evidence: "",
          verdict: "not-granted" as const,
          fix: "a program could not be started: find which one with `reproduce` and see that its path is readable in the box",
        } satisfies DenialHint
        : explain(plan, { path: found.path ?? "", op: found.op });
      hints.push({ ...explained, evidence: cut(line) });
    }
  } catch {
    return hints;
  }
  return hints;
}

/**
 * The exact command that starts `argv` in the box `spec` makes, with the files it names and the
 * environment it needs. The sandbox must say how it wraps a process: one that does not cannot be
 * reproduced. The files are not written here: put each at its path, then run the argv from `cwd`
 * with exactly `env`.
 */
export function reproduce(sandbox: Sandbox, spec: BoxSpec, argv: readonly string[], dir: string): Reproduction {
  if (sandbox.reproduce === undefined) throw new TypeError(`sandbox ${sandbox.name} cannot say how it wraps a command`);
  return sandbox.reproduce(spec, argv, dir);
}

const SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** One word of a shell command line. */
export function shellWord(word: string): string {
  return SAFE.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * A reproduction as one line a shell takes: `cd` to where it runs, then `env -i` with its whole
 * environment and the argv. The environment holds whatever the spec held: do not log a line made
 * from a spec that carries secrets.
 */
export function shellLine(reproduction: Reproduction): string {
  const env = Object.entries(reproduction.env).map(([name, value]) => `${name}=${shellWord(value)}`);
  return `cd ${shellWord(reproduction.cwd)} && env -i ${[...env, ...reproduction.argv.map(shellWord)].join(" ")}`;
}
