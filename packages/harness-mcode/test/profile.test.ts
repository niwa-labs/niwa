// The profile of an mcode installation, and the proof of it.
//
// Offline: the profile is the program, the runtime it runs on and its home directory. Live
// (NIWA_LIVE=1, nono and an mcode on this machine): a session runs one turn in a nono box closed to
// reading, with nothing but that profile. MCODE_BIN selects the upstream executable. MCODE_MODEL and
// MCODE_NET select the model and hosts.

import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { profileConformance } from "@niwa-labs/harness";
import { nono, resolveProfile } from "@niwa-labs/sandbox";
import { live } from "@niwa-labs/testing";

import { mcodeKind } from "../src/index.ts";

test("an installation's profile is its program, the runtime it runs on, and its home directory", () => {
  const binding = mcodeKind.bind({ id: "mcode-a", home: "/srv/minimax", control: { binary: "/bin/sh" }, net: ["agent.example.com"] });
  const profile = resolveProfile(binding.profile ?? {}, "mcode-a", { home: "/home/u", env: { PATH: "/nowhere" } });
  expect(profile.read).toEqual(["/bin/sh"]);
  expect(profile.write).toEqual(["/srv/minimax"]);
  expect(profile.net).toEqual(["agent.example.com"]);
  expect(mcodeKind.profile.status).toBe("admitted");
});

const binary = process.env["MCODE_BIN"] ?? "mcode";
const present = live && Bun.which(binary) !== null && (await nono().available());

test.skipIf(!present)(
  "an mcode session runs a turn in a nono box with nothing but its installation's profile",
  async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "mcode-profile-")));
    try {
      const id = "mcode-flash";
      const binding = mcodeKind.bind({
        id,
        home: join(homedir(), ".minimax"),
        model: process.env["MCODE_MODEL"] ?? "minimax/MiniMax-M3.1-Flash",
        net: (process.env["MCODE_NET"] ?? "agent.minimax.io").split(","),
        control: { binary },
      });
      const result = await profileConformance(binding, { cwd });
      expect(result.ended).toBe(true);
      expect(result.answered).toBe(true);
      expect(result.box.paths.every((need) => need.from === `harness:${id}` || need.from === "temp")).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  240_000,
);
