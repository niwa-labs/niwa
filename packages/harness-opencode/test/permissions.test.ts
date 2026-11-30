import { expect, test } from "bun:test";

import { harnessId, Unsupported } from "@niwa-labs/harness";

import {
  MODE_PERMISSIONS,
  hasModePermissions,
  hasNiwaOnlyModeEffect,
  hasPermissions,
  isNiwaOnlyPermissions,
  sessionPermissions,
} from "../src/permissions.ts";

const HARNESS = harnessId("opencode-test");

test("mode verification checks each stored permission and preserves rule order", () => {
  const auto = MODE_PERMISSIONS.auto.map((rule) => ({ ...rule }));
  expect(hasModePermissions("auto", auto)).toBe(true);
  expect(hasModePermissions("full", MODE_PERMISSIONS.full)).toBe(true);
  expect(hasModePermissions("full", auto)).toBe(false);
  expect(hasModePermissions("auto", undefined)).toBe(false);
  // A later catch-all would take precedence over the file-tool allowances.
  expect(hasModePermissions("auto", auto.toReversed())).toBe(false);
  expect(hasModePermissions("auto", auto.map((rule) => ({ ...rule, resource: "changed" })))).toBe(false);
});

test("niwa-only permissions deny all built-ins and allow only explicit MCP server tools", () => {
  const servers = [
    { name: "niwa", command: "niwa", args: ["mcp"], env: {}, tools: ["session.list", "session_send"] },
    { name: "my-mcp", command: "tool", args: [], env: {} },
  ];
  const autoRules = sessionPermissions(HARNESS, "start", "auto", "niwa-only", servers);
  expect(autoRules).toEqual([
    { action: "*", resource: "*", effect: "deny" },
    { action: "niwa_session_list", resource: "*", effect: "ask" },
    { action: "niwa_session_send", resource: "*", effect: "ask" },
    { action: "my-mcp_*", resource: "*", effect: "ask" },
  ]);
  expect(isNiwaOnlyPermissions(autoRules)).toBe(true);
  expect(hasNiwaOnlyModeEffect("auto", autoRules)).toBe(true);
  expect(hasNiwaOnlyModeEffect("full", autoRules)).toBe(false);
  expect(hasPermissions(autoRules, [...autoRules])).toBe(true);

  const fullRules = sessionPermissions(HARNESS, "start", "full", "niwa-only", servers);
  expect(fullRules).toEqual([
    { action: "*", resource: "*", effect: "deny" },
    { action: "niwa_session_list", resource: "*", effect: "allow" },
    { action: "niwa_session_send", resource: "*", effect: "allow" },
    { action: "my-mcp_*", resource: "*", effect: "allow" },
  ]);
  expect(hasNiwaOnlyModeEffect("full", fullRules)).toBe(true);
  expect(hasNiwaOnlyModeEffect("auto", fullRules)).toBe(false);

  // With no servers or empty tool list, only the wildcard deny stands.
  expect(sessionPermissions(HARNESS, "start", "auto", "niwa-only", [])).toEqual([
    { action: "*", resource: "*", effect: "deny" },
  ]);
  expect(
    sessionPermissions(HARNESS, "start", "auto", "niwa-only", [{ name: "niwa", command: "niwa", args: [], env: {}, tools: [] }]),
  ).toEqual([{ action: "*", resource: "*", effect: "deny" }]);
});

test("niwa-only refuses MCP servers whose permission rules would overlap built-in OpenCode tools", () => {
  expect(() =>
    sessionPermissions(HARNESS, "start", "auto", "niwa-only", [{ name: "opencode", command: "x", args: [], env: {} }]),
  ).toThrow(Unsupported);
  expect(() =>
    sessionPermissions(HARNESS, "start", "auto", "niwa-only", [{ name: "experimental", command: "x", args: [], env: {} }]),
  ).toThrow(Unsupported);
  expect(() =>
    sessionPermissions(HARNESS, "start", "auto", "niwa-only", [
      { name: "experimental", command: "x", args: [], env: {}, tools: ["image_generate"] },
    ]),
  ).toThrow(Unsupported);
  expect(() =>
    sessionPermissions(HARNESS, "start", "auto", "niwa-only", [
      { name: "opencode", command: "x", args: [], env: {}, tools: ["artifact_create"] },
    ]),
  ).toThrow(Unsupported);
  expect(() => sessionPermissions(HARNESS, "start", "auto", { allow: ["read"] }, [])).toThrow(Unsupported);
});
