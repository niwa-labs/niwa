// How the command line gives the input of an action: every `--field` is the field of that name,
// and `--json` is the whole input at once.

import { expect, test } from "bun:test";

import { inputOf, withStdinJson } from "@niwa-labs/cli";
import type { ActionDescription } from "@niwa-labs/core";

/** An action whose input has a field called `input`, as request.ask does. */
const ASKING = {
  name: "demo.ask",
  description: "Asks.",
  recovery: "repeat",
  effect: "write",
  input: {
    type: "object",
    properties: { question: { type: "string" }, input: { type: "object" }, to: { type: "object" } },
  },
  output: { type: "object" },
} as unknown as ActionDescription;

test("a field named input is given as --input, like any other field", () => {
  expect(inputOf(ASKING, ["--question", "q", "--input", '{"kind":"confirm"}'])).toEqual({
    question: "q",
    input: { kind: "confirm" },
  });
});

test("--json gives the whole input, and a field flag wins over it", () => {
  const whole = '{"question":"a","input":{"kind":"text"},"to":{"kind":"owner"}}';
  expect(inputOf(ASKING, ["--json", whole, "--question", "b"])).toEqual({
    question: "b",
    input: { kind: "text" },
    to: { kind: "owner" },
  });
  expect(() => inputOf(ASKING, ["--json", "[1]"])).toThrow("--json must hold an object");
  expect(() => inputOf(ASKING, ["--json"])).toThrow("--json needs the JSON");
});

test("an action without a field input points to --json", () => {
  const plain = { ...ASKING, input: { type: "object", properties: { text: { type: "string" } } } } as unknown as ActionDescription;
  expect(() => inputOf(plain, ["--input", "{}"])).toThrow(/--json/);
});

test("--json - reads the whole input from stdin", async () => {
  const args = await withStdinJson(["--question", "q", "--json", "-"], async () => '{"to":{"kind":"owner"}}');
  expect(inputOf(ASKING, args)).toEqual({ question: "q", to: { kind: "owner" } });
  // Arguments with no `-` are left alone, and stdin is not read.
  expect(
    await withStdinJson(["--question", "q"], async () => {
      throw new Error("stdin was read");
    }),
  ).toEqual(["--question", "q"]);
});

/** An action that takes a box, as proc.run and session.start do. */
const BOXED = {
  name: "demo.run",
  description: "Runs.",
  recovery: "do-not-repeat",
  effect: "write",
  input: { type: "object", properties: { cwd: { type: "string" }, box: { type: "object" } } },
  output: { type: "object" },
} as unknown as ActionDescription;

test("--allow and --only give the items of an action's box, a mode and a place or a name each", () => {
  expect(inputOf(BOXED, ["--cwd", "/w", "--allow", "bun", "--allow", "write:../artifacts", "--allow", "net:crates.io"])).toEqual({
    cwd: "/w",
    box: { allow: ["bun", { write: "../artifacts" }, { net: "crates.io" }] },
  });
  expect(inputOf(BOXED, ["--only", "read:."])).toEqual({ box: { only: [{ read: "." }] } });
  expect(() => inputOf(BOXED, ["--allow", "bun", "--only", "read:."])).toThrow("not both");
  expect(() => inputOf(BOXED, ["--allow"])).toThrow("needs an item");
  // An action without a box has no such flags.
  expect(() => inputOf(ASKING, ["--allow", "bun"])).toThrow('no field "allow"');
});

test("--box harness selects the harness sandbox and rejects mixing with --allow/--only", () => {
  const sessionLike = {
    ...BOXED,
    input: {
      type: "object",
      properties: {
        cwd: { type: "string" },
        box: { anyOf: [{ type: "object" }, { const: "harness" }, { const: false }] },
      },
    },
  } as unknown as ActionDescription;
  expect(inputOf(sessionLike, ["--cwd", "/w", "--box", "harness"])).toEqual({ cwd: "/w", box: "harness" });
  expect(inputOf(sessionLike, ["--box", "false"])).toEqual({ box: false });
  expect(inputOf(sessionLike, ["--box", '{"allow":["bun"]}'])).toEqual({ box: { allow: ["bun"] } });
  expect(() => inputOf(sessionLike, ["--box", "harness", "--allow", "bun"])).toThrow("cannot combine --box");
  expect(() => inputOf(sessionLike, ["--allow", "bun", "--box", "harness"])).toThrow("cannot combine --box");
});
