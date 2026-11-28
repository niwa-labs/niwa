/**
 * What Claude Code is told inside niwa's box: its own sandbox is pinned off when the posture says
 * so, and the declaration of the kind says what the posture is.
 */

import { expect, test } from "bun:test";

import type { Posture } from "@niwa-labs/harness";
import type { Confinement } from "@niwa-labs/sandbox";

import { BOXED_SANDBOX, claudeConfinement, sandboxOptionOf } from "../src/confinement.ts";
import { claudeCodeKind } from "../src/code/index.ts";
import { claudeSdkKind } from "../src/sdk/index.ts";

const BOXED: Confinement = { boxed: true, adapter: "nono", mechanism: "seatbelt", nesting: "forbidden", readMode: "allow-list", write: [], net: "hosts", scratch: "/tmp" };
const UNBOXED: Confinement = { boxed: false };

test("both kinds declare an optional OS sandbox", () => {
  expect(claudeConfinement.inner).toBe("os-optional");
  expect(claudeCodeKind.confinement).toBe(claudeConfinement);
  expect(claudeSdkKind.confinement).toBe(claudeConfinement);
});

test("boxed, the inner sandbox is off and the mode chooses the approval; the box is the reach", () => {
  for (const [mode, approval] of [["ask", "ask"], ["auto", "edits-auto"], ["full", "never"]] as const) {
    expect(claudeConfinement.resolve({ mode, confinement: BOXED, home: "/h" })).toEqual({
      inner: "off",
      approval,
      launch: {},
      enforcedBy: { reach: "box", approval: "harness" },
    });
  }
});

test("unboxed, the sandbox is the owner's: the posture turns nothing off", () => {
  for (const mode of ["ask", "auto", "full"] as const) {
    const posture = claudeConfinement.resolve({ mode, confinement: UNBOXED, home: "/h" }) as Posture;
    expect(posture.inner).toBe("none");
    expect(posture.launch).toEqual({});
    expect(sandboxOptionOf(posture)).toEqual({});
  }
});

test("only a posture with the inner sandbox off asks for the sandbox to be pinned off", () => {
  const posture = (inner: Posture["inner"]): Posture => ({ inner, approval: "ask", launch: {}, enforcedBy: { reach: "box", approval: "harness" } });
  expect(sandboxOptionOf(undefined)).toEqual({});
  expect(sandboxOptionOf(posture("on"))).toEqual({});
  expect(sandboxOptionOf(posture("none"))).toEqual({});
  expect(sandboxOptionOf(posture("off"))).toEqual({ sandbox: { enabled: false } });
  expect(BOXED_SANDBOX).toEqual({ enabled: false });
});
