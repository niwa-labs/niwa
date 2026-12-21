import { expect, test } from "bun:test";

import { Unsupported, requireAbility, supports } from "@niwa-labs/harness";

import { ZCODE_CAPABILITIES, zcode, zcodeControl, zcodeSides } from "../src/index.ts";

test("zcode declares control.fork unsupported and omits the fork method", () => {
  expect(zcodeSides.control?.fork).toBe(false);
  expect(ZCODE_CAPABILITIES.control.fork).toEqual({ supported: false });

  const binding = zcode({ id: "zcode-no-fork", home: "/tmp/zcode-no-fork" });
  expect(supports(binding.instance, "control", "fork")).toBe(false);
  expect(() => requireAbility(binding.instance, "control", "fork")).toThrow(Unsupported);
  expect(binding.control?.fork).toBeUndefined();

  const control = zcodeControl({ harness: "zcode-no-fork", home: "/tmp/zcode-no-fork" });
  expect(control.fork).toBeUndefined();
});
