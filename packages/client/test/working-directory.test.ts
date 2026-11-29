import { expect, test } from "bun:test";

import { CWD_FIELD, DIRECTORY_FIELD, takesCwd, takesDirectory, withWorkingDirectory } from "../src/index.ts";

const dirSchema = { type: "object", properties: { [DIRECTORY_FIELD]: { type: "string" } } };
const cwdSchema = { type: "object", properties: { [CWD_FIELD]: { type: "string" } } };
const bothSchema = { type: "object", properties: { [DIRECTORY_FIELD]: { type: "string" }, [CWD_FIELD]: { type: "string" } } };

test("fills directory unconditionally when omitted and keeps explicit directory", () => {
  expect(takesDirectory(dirSchema)).toBe(true);
  expect(takesCwd(dirSchema)).toBe(false);
  expect(withWorkingDirectory(dirSchema, {}, "/work")).toEqual({ directory: "/work" });
  expect(withWorkingDirectory(dirSchema, { directory: "/custom" }, "/work")).toEqual({ directory: "/custom" });
});

test("fills cwd only when fillCwd is true so read/filter actions are never polluted", () => {
  expect(takesCwd(cwdSchema)).toBe(true);
  // Default / read action: must NOT inject cwd.
  expect(withWorkingDirectory(cwdSchema, {}, "/work")).toEqual({});
  expect(withWorkingDirectory(cwdSchema, {}, "/work", { fillCwd: false })).toEqual({});
  // Non-read action: auto-fills cwd when omitted, preserves explicit cwd.
  expect(withWorkingDirectory(cwdSchema, {}, "/work", { fillCwd: true })).toEqual({ cwd: "/work" });
  expect(withWorkingDirectory(cwdSchema, { cwd: "/other" }, "/work", { fillCwd: true })).toEqual({ cwd: "/other" });
});

test("handles schemas with both directory and cwd independently", () => {
  expect(withWorkingDirectory(bothSchema, {}, "/work", { fillCwd: false })).toEqual({ directory: "/work" });
  expect(withWorkingDirectory(bothSchema, {}, "/work", { fillCwd: true })).toEqual({ directory: "/work", cwd: "/work" });
});
