// How a kind's confinement becomes a posture.
//
// What it proves:
//   1. a kind that declares nothing keeps its own behaviour: no inner sandbox, approval from the mode
//   2. a mode is an approval: ask is ask, auto is edits-auto, full is never
//   3. a declared kind resolves for itself, and the files of its launch are written where they say

import { expect, test } from "bun:test";

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { approvalOf, nativePosture, resolvePosture, writeLaunchFiles } from "@niwa-labs/harness";
import type { HarnessConfinement } from "@niwa-labs/harness";
import { HARNESS_BOX } from "@niwa-labs/sandbox";

const BOX = { boxed: true, adapter: "srt", mechanism: "seatbelt", nesting: "forbidden", readMode: "deny-list", write: [], net: "none", scratch: "/t" } as const;

test("a kind that declares nothing keeps its behaviour, boxed or not", () => {
  expect(resolvePosture(undefined, { mode: "auto", confinement: BOX, home: "/h" })).toEqual({
    inner: "none", approval: "edits-auto", launch: {}, enforcedBy: { reach: "box", approval: "harness" },
  });
  expect(nativePosture("ask", { boxed: false })).toMatchObject({ inner: "none", approval: "ask", enforcedBy: { reach: "nobody" } });
  expect(resolvePosture(undefined, { mode: "auto", confinement: HARNESS_BOX, home: "/h" })).toEqual({
    refuse: "this harness has no OS sandbox of its own; use an outer box instead",
  });
  const noSandbox: HarnessConfinement = { inner: "none", resolve: ({ mode, confinement }) => nativePosture(mode, confinement) };
  expect(resolvePosture(noSandbox, { mode: "auto", confinement: HARNESS_BOX, home: "/h" })).toEqual({
    refuse: "this harness has no OS sandbox of its own; use an outer box instead",
  });
});

test("a mode is an approval", () => {
  expect(["ask", "auto", "full"].map((mode) => approvalOf(mode as "ask"))).toEqual(["ask", "edits-auto", "never"]);
});

test("a declared kind resolves for itself, and its launch files are written", () => {
  const root = mkdtempSync(join(tmpdir(), "niwa-posture-"));
  try {
    const path = join(root, "a", "overlay.yml");
    const kind: HarnessConfinement = {
      inner: "os-always",
      resolve: ({ confinement, home }) => confinement.boxed
        ? { inner: "off", approval: "ask", launch: { args: ["--patch", path], files: [{ path, content: `home: ${home}\n` }] }, enforcedBy: { reach: "box", approval: "harness" } }
        : { refuse: "unboxed is refused here" },
    };
    const boxed = resolvePosture(kind, { mode: "ask", confinement: BOX, home: "/h" });
    if ("refuse" in boxed) throw new Error("refused");
    writeLaunchFiles(boxed);
    expect(readFileSync(path, "utf8")).toBe("home: /h\n");
    expect(resolvePosture(kind, { mode: "ask", confinement: { boxed: false }, home: "/h" })).toEqual({ refuse: "unboxed is refused here" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
