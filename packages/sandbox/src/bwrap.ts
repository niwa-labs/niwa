/**
 * bwrap (Bubblewrap): the process class on Linux, an unprivileged mount and namespace sandbox.
 *
 * bwrap starts from an empty root in a new mount namespace and mounts only what is named:
 * standard Linux runtime trees read-only (`--ro-bind-try`), fresh `/dev` and `/proc`, an optional
 * private ephemeral `/tmp` tmpfs, the spec's `cwd` and `read` paths read-only (`--ro-bind`), and
 * the spec's `write` paths read-write (`--bind`).
 *
 * Reading is an allow-list, so `closed` entries that were never granted need no flag: they do not
 * exist inside the box. Carving a hole out of a granted path cannot be expressed cleanly without
 * shadowing tricks, so any `closed` path overlapping a granted or system path (after resolving
 * symlinks) is refused before anything starts.
 *
 * Network control is binary: `[]` isolates the network namespace (`--unshare-net`), `["*"]` shares
 * the host network, and host-filtered lists are refused because bwrap has no HTTP/SNI proxy.
 * Unix sockets listed in `spec.sockets` are bind-mounted individually (never their parent
 * directory), refusing any existing non-socket path or overlap with `closed`.
 */

import { statSync } from "node:fs";
import type { Stats } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { anchoredSpec } from "./paths.ts";
import { covers, homeExpanded, realPlace } from "./profile.ts";
import { BoxRefused, SandboxUnavailable } from "./sandbox.ts";
import type { BoxPolicy, BoxRefusal, Sandbox, SandboxManifest } from "./sandbox.ts";
import { SYSTEM_PATH, insideBox, probe, proxyCommand, spawnBox } from "./spawn.ts";
import { boxSpec } from "./spec.ts";
import type { BoxSpec } from "./spec.ts";

/** Standard Linux runtime trees mounted read-only when present on the host. */
const SYSTEM_READS = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/etc/alternatives",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/localtime",
  "/etc/timezone",
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/pki",
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/nsswitch.conf",
  "/etc/gai.conf",
  "/etc/passwd",
  "/etc/group",
] as const;

/** Devices provided by `--dev /dev` inside the sandbox. */
const DEVICES = [
  "/dev/null",
  "/dev/zero",
  "/dev/full",
  "/dev/urandom",
  "/dev/random",
  "/dev/tty",
  "/dev/stdout",
  "/dev/stderr",
] as const;

/** What the bwrap launcher itself runs with: minimal host PATH, never the spec's environment. */
const LAUNCHER_ENV: Readonly<Record<string, string>> = { PATH: SYSTEM_PATH };

/** Host working directory from which bwrap is spawned: never a guest-writable directory. */
const TRUSTED_DIRECTORY = "/usr/share";

const distinct = (paths: readonly string[]): string[] => [...new Set(paths)];

function absolutePath(path: string): string {
  return resolve(homeExpanded(path));
}

function statOf(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

export interface BwrapManifest extends SandboxManifest {
  readonly sandbox: "bwrap";
  readonly policy: BoxPolicy;
  /** The flags between `bwrap` and `--`. */
  readonly flags: readonly string[];
}

export interface BwrapOptions {
  /** The bwrap binary. Default: `"bwrap"`. */
  readonly binary?: string;
  /** The platform bwrap runs on. Default: this one. */
  readonly platform?: NodeJS.Platform;
  /** Unshare the PID namespace (`--unshare-pid`). Default: `true`. */
  readonly unsharePid?: boolean;
  /** Create a new terminal session (`--new-session`). Default: `true`. */
  readonly newSession?: boolean;
  /** Kill the sandboxed process when the parent dies (`--die-with-parent`). Default: `true`. */
  readonly dieWithParent?: boolean;
  /** Mount a private ephemeral tmpfs on `/tmp` (`--tmpfs /tmp`). Default: `true`. */
  readonly tmpfsTmp?: boolean;
  /** Additional flags passed to `bwrap` before `--`. */
  readonly extraArgs?: readonly string[];
}

export function bwrap(options: BwrapOptions = {}): Sandbox<BwrapManifest> {
  const binary = options.binary ?? "bwrap";
  const platform = options.platform ?? process.platform;
  const unsharePid = options.unsharePid !== false;
  const newSession = options.newSession !== false;
  const dieWithParent = options.dieWithParent !== false;
  const tmpfsTmp = options.tmpfsTmp !== false;
  const extraArgs = options.extraArgs === undefined ? [] : [...options.extraArgs];
  let probed: Promise<boolean> | undefined;

  const manifest = (given: BoxSpec): BwrapManifest => {
    if (platform !== "linux") {
      throw new BoxRefused([{ code: "adapter", message: "bwrap is only supported on Linux" }], "bwrap");
    }
    const reasons: BoxRefusal[] = [];
    if (given.listen !== undefined) {
      reasons.push({ code: "adapter", message: "bwrap cannot restrict a TCP loopback listener to the requested address and port" });
    }
    if (given.keychainRead?.length) {
      reasons.push({ code: "adapter", message: "bwrap cannot restrict Keychain reads to the requested services" });
    }
    if (given.unixSocketBind.length > 0) {
      reasons.push({ code: "adapter", message: "bwrap cannot restrict Unix socket bind to the requested directories" });
    }
    const netHosts = distinct(given.net);
    const netOpen = netHosts.length > 0 && netHosts.every((host) => host === "*");
    if (netHosts.length > 0 && !netOpen) {
      reasons.push({ code: "adapter", message: 'bwrap cannot filter network traffic by host; use none ([]) or open (["*"])' });
    }

    const spec = anchoredSpec(given);
    const cwdPath = absolutePath(spec.cwd);
    const readPaths = distinct(spec.read.map(absolutePath));
    const writePaths = distinct(spec.write.map(absolutePath));
    const socketPaths = distinct(spec.sockets.map(absolutePath));

    for (const socket of spec.sockets) {
      const st = statOf(absolutePath(socket));
      if (st !== undefined && !st.isSocket()) {
        reasons.push({ code: "adapter", message: `bwrap socket path ${socket} is not a Unix socket` });
      }
    }

    const granted = [
      ...[spec.cwd, ...spec.read, ...spec.write, ...spec.sockets].map((place) => ({ place: realPlace(place), by: place })),
      ...SYSTEM_READS.map((place) => ({ place: realPlace(place), by: `${place} (a system place every box uses)` })),
      ...DEVICES.map((place) => ({ place: realPlace(place), by: `${place} (a system device every box uses)` })),
    ];
    for (const closed of spec.closed) {
      const boundary = realPlace(closed);
      const overlap = granted.find(({ place }) => covers(place, boundary) || covers(boundary, place));
      if (overlap === undefined) continue;
      const message = covers(overlap.place, boundary)
        ? `bwrap cannot keep ${closed} closed inside ${overlap.by}, which the box may use: its reads are an allow-list`
        : `bwrap cannot open ${overlap.by} inside ${closed}, which is closed`;
      reasons.push({ code: "adapter", message });
    }
    if (reasons.length > 0) throw new BoxRefused(reasons, "bwrap");

    const coveredByWrite = (path: string) => writePaths.some((root) => covers(root, path));
    const roBinds = distinct([cwdPath, ...readPaths]).filter((path) => !coveredByWrite(path));
    const socketBinds = socketPaths.filter((path) => !coveredByWrite(path));

    const flags: string[] = [
      ...(dieWithParent ? ["--die-with-parent"] : []),
      ...(newSession ? ["--new-session"] : []),
      ...(unsharePid ? ["--unshare-pid"] : []),
      ...(netOpen ? [] : ["--unshare-net"]),
      ...SYSTEM_READS.flatMap((path) => ["--ro-bind-try", path, path]),
      "--dev", "/dev",
      "--proc", "/proc",
      "--dir", "/tmp",
      ...(tmpfsTmp ? ["--tmpfs", "/tmp"] : []),
      ...roBinds.flatMap((path) => ["--ro-bind", path, path]),
      ...writePaths.flatMap((path) => ["--bind", path, path]),
      ...socketBinds.flatMap((path) => ["--bind", path, path]),
      "--chdir", cwdPath,
      ...extraArgs,
    ];

    return {
      sandbox: "bwrap",
      cwd: cwdPath,
      env: { ...spec.env },
      policy: {
        write: writePaths,
        devices: [...DEVICES],
        read: { only: distinct([cwdPath, ...readPaths, ...writePaths, ...socketPaths, ...SYSTEM_READS, ...DEVICES]) },
        net: netOpen ? ["*"] : [],
      },
      flags,
    };
  };

  return {
    name: "bwrap",
    class: "process",
    manifest,
    reproduce(spec, argv, _dir) {
      if (!binary) throw new SandboxUnavailable("bwrap", "the bwrap binary is not configured");
      const config = manifest(spec);
      const stage = insideBox("bwrap", LAUNCHER_ENV, { cwd: config.cwd, env: config.env }, proxyCommand(spec.net, argv));
      return {
        argv: [binary, ...config.flags, "--", ...stage.command],
        env: { ...LAUNCHER_ENV, ...stage.carried },
        cwd: TRUSTED_DIRECTORY,
        files: [],
      };
    },
    available() {
      probed ??= (async () => {
        if (platform !== "linux") return false;
        if (!binary) return false;
        const dir = await mkdtemp(join(tmpdir(), "niwa-bwrap-probe-"));
        try {
          const config = manifest(boxSpec({ cwd: dir }));
          return await probe("bwrap", [binary, ...config.flags, "--"], dir, LAUNCHER_ENV, TRUSTED_DIRECTORY);
        } catch {
          return false;
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      })();
      return probed;
    },
    async launch(spec, argv, options) {
      const config = manifest(spec);
      if (!binary) throw new SandboxUnavailable("bwrap", "the bwrap binary is not configured");
      return spawnBox(
        "bwrap",
        [binary, ...config.flags, "--"],
        { cwd: config.cwd, env: config.env, argv: proxyCommand(spec.net, argv) },
        LAUNCHER_ENV,
        TRUSTED_DIRECTORY,
        async () => {},
        options,
      );
    },
  };
}
