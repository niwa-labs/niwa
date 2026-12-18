import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tempHome } from "@niwa-labs/testing";

import * as niwa from "../src/index.ts";

/** A staged client release: the runtime entry lives inside the root, the wrapper is only a name. */
function makeRelease(root: string): { readonly root: string; readonly entry: string; readonly bin: string } {
  const entry = join(root, "node_modules", "@niwa-labs", "niwa", "bin", "niwa.ts");
  mkdirSync(join(entry, ".."), { recursive: true });
  writeFileSync(entry, "#!/usr/bin/env bun\n");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "niwa-client-release" }));
  const bin = join(root, "..", `${root.split("/").at(-1) ?? "release"}-bin`);
  mkdirSync(join(bin, ".."), { recursive: true });
  writeFileSync(bin, "#!/bin/sh\nexec bun " + entry + " \"$@\"\n");
  return { root, entry, bin };
}

test("niwa mcp runs the pinned runtime inside the booted client root, never the mutable wrapper", async () => {
  const home = await tempHome();
  try {
    const booted = makeRelease(join(home.path, "client", "release-1.0.0"));
    const later = makeRelease(join(home.path, "client", "release-2.0.0"));
    const env = { NIWA_CLIENT_BIN: booted.bin, NIWA_CLIENT_ROOT: booted.root };

    const launched = niwa.niwaMcpLaunch("/tmp/niwa-home", env);
    expect(launched.command).toBe(process.execPath);
    expect(launched.args).toEqual([booted.entry, "--home", "/tmp/niwa-home", "mcp"]);
    expect(launched.args).not.toContain(booted.bin);

    // The box opens the runtime of the root the host booted with, and nothing of a later release.
    const profile = niwa.niwaMcpProfile(env);
    expect(profile.read).toEqual([booted.entry, booted.root]);
    expect(profile.read).not.toContain(later.entry);

    // An update repoints the wrapper at a newer release while the host keeps running: the server
    // the host starts stays on the root its box was opened to.
    writeFileSync(booted.bin, "#!/bin/sh\nexec bun " + later.entry + " \"$@\"\n");
    const repointed = niwa.niwaMcpLaunch("/tmp/niwa-home", env);
    expect(repointed.args).toEqual([booted.entry, "--home", "/tmp/niwa-home", "mcp"]);
    expect(repointed.args).not.toContain(later.entry);
    expect(niwa.niwaMcpProfile(env).read).toEqual([booted.entry, booted.root]);
  } finally {
    await home.cleanup();
  }
});

test("niwa mcp falls back to this checkout when the booted client root holds no runtime entry", async () => {
  const home = await tempHome();
  try {
    const root = join(home.path, "client", "release-empty");
    mkdirSync(root, { recursive: true });
    const bin = join(home.path, "client", "release-empty-bin");
    writeFileSync(bin, "#!/bin/sh\nexit 1\n");
    const env = { NIWA_CLIENT_BIN: bin, NIWA_CLIENT_ROOT: root };

    const launched = niwa.niwaMcpLaunch("/tmp/niwa-home", env);
    expect(launched.command).toBe(process.execPath);
    expect(launched.args.slice(1)).toEqual(["--home", "/tmp/niwa-home", "mcp"]);
    expect(launched.args[0]).not.toBe(bin);
    expect(launched.args[0]?.endsWith(join("bin", "niwa.ts"))).toBe(true);

    // The box is opened to the runtime that is really started, plus the root the host booted with.
    expect(niwa.niwaMcpProfile(env).read).toEqual([launched.args[0], root]);
  } finally {
    await home.cleanup();
  }
});
