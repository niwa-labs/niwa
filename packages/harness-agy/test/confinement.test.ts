import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { dirname, join, parse } from "node:path";

import { resolvePosture } from "@niwa-labs/harness";
import type { Posture } from "@niwa-labs/harness";
import { HARNESS_BOX, UNBOXED, confinementOf, realPlace } from "@niwa-labs/sandbox";

import {
  AGY_API_HOSTS, DEFAULT_AGY_HOME, acpModeFor, agyConfinement, agyHome, agyHomeFlags, agyProfile,
} from "../src/index.ts";

const posture = (confinement: Parameters<typeof agyConfinement.resolve>[0]["confinement"]): Posture => {
  const resolved = resolvePosture(agyConfinement, { mode: "auto", confinement, home: "/tmp/agy" });
  if ("refuse" in resolved) throw new Error(resolved.refuse);
  return resolved;
};

test("Antigravity confines shell commands without nesting the outer sandbox", () => {
  const boxed = posture(confinementOf({ name: "nono" }, {}, "/tmp/agy-scratch", "darwin"));
  expect(boxed).toMatchObject({ inner: "off", launch: {}, enforcedBy: { reach: "box" } });
  expect(acpModeFor("auto", boxed, ["default", "accept-edits", "auto"])).toBe("accept-edits");
  const inner = posture(HARNESS_BOX);
  expect(inner).toMatchObject({ inner: "on", launch: { args: ["--sandbox"] }, enforcedBy: { reach: "harness" } });
  expect(acpModeFor("auto", inner, ["auto"])).toBe("auto");
  const unboxed = posture(UNBOXED);
  expect(unboxed?.inner).toBe("none");
  expect(acpModeFor("auto", unboxed, ["auto"])).toBe("auto");
  expect(acpModeFor("auto", unboxed, ["accept-edits"])).toBe("accept-edits");
  expect(acpModeFor("ask", undefined, ["auto"])).toBe("default");
  expect(acpModeFor("full", undefined, ["auto"])).toBe("default");
});

test("the profile gives native authentication and local listeners narrowly scoped access", () => {
  const binary = "/example/bin/agy";
  const home = agyHome("/tmp/agy-config/state");
  const resolve = agyProfile(home, binary);
  const profile = typeof resolve === "function" ? resolve({ home: homedir(), env: {}, bin: (program) => [program] }) : resolve;
  expect(profile).toMatchObject({
    read: [binary], write: [home, join(dirname(home), "config")],
    net: [...AGY_API_HOSTS], listen: { host: "127.0.0.1", port: 0 },
  });
  expect(profile.keychainRead).toEqual(process.platform === "darwin" ? ["gemini"] : undefined);
});

test("home overrides are absolute and cannot enclose the user home", () => {
  expect(() => agyHome("relative/path")).toThrow("absolute");
  for (const path of [parse(homedir()).root, dirname(homedir()), homedir()]) {
    expect(() => agyHome(path)).toThrow("cannot contain");
  }
  for (const path of [join(parse(homedir()).root, "state"), join(homedir(), ".agy")]) {
    expect(() => agyHome(path)).toThrow(/Antigravity Gemini directory.*cannot contain/);
  }
  expect(agyHomeFlags(DEFAULT_AGY_HOME)).toEqual([]);
  expect(agyHomeFlags("/tmp/agy-config/state")).toEqual([
    "--gemini-dir", realPlace("/tmp/agy-config"), "--app-data-dir", "state",
  ]);
});
