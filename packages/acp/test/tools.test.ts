import { expect, test } from "bun:test";

import { acpToolCategory } from "@niwa-labs/acp";

test("acpToolCategory maps ACP ToolKind values to Niwa ToolCategory and leaves generic kinds undefined", () => {
  expect(acpToolCategory("read")).toBe("read");
  expect(acpToolCategory("edit")).toBe("edit");
  expect(acpToolCategory("delete")).toBe("edit");
  expect(acpToolCategory("move")).toBe("edit");
  expect(acpToolCategory("search")).toBe("search");
  expect(acpToolCategory("execute")).toBe("shell");
  expect(acpToolCategory("fetch")).toBe("web");
  expect(acpToolCategory("switch_mode")).toBe("plan");
  expect(acpToolCategory("think")).toBeUndefined();
  expect(acpToolCategory("other")).toBeUndefined();
  expect(acpToolCategory(null)).toBeUndefined();
  expect(acpToolCategory(undefined)).toBeUndefined();
});
