import { Unsupported } from "@niwa-labs/harness";
import type { HarnessId, McpServerSpec, SessionMode, ToolsMode } from "@niwa-labs/harness";
import type { PermissionRule } from "@opencode/client";

export const OPENCODE_MODES = ["auto", "full"] as const;
export type OpenCodeMode = (typeof OPENCODE_MODES)[number];

/**
 * OpenCode uses the last matching rule in the combined agent and session rules, then applies
 * saved project approvals to requests that those rules did not deny. Auto allows the built-in
 * file tools and leaves other requests to OpenCode's permission system, including external
 * directory access.
 */
export const MODE_PERMISSIONS: Record<OpenCodeMode, readonly PermissionRule[]> = {
  auto: [
    { action: "*", resource: "*", effect: "ask" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "edit", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
  ],
  full: [{ action: "*", resource: "*", effect: "allow" }],
};

/** Built-in OpenCode v2 tool/action prefixes that an unbounded MCP wildcard could overlap. */
const BUILTIN_TOOL_PREFIXES = new Set(["opencode", "experimental"]);

/** Built-in OpenCode v2 tool/action names that an MCP tool rule must never re-enable under `niwa-only`. */
const BUILTIN_TOOL_ACTIONS = new Set([
  "shell",
  "read",
  "edit",
  "write",
  "patch",
  "glob",
  "grep",
  "webfetch",
  "websearch",
  "subagent",
  "todowrite",
  "question",
  "skill",
  "execute",
  "experimental_image_generate",
]);

/** Matches `@opencode/core`'s `normalizedName` so MCP permission actions align with tool registration. */
function normalizeToolSegment(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

export function requireOpenCodeMode(
  harness: HarnessId,
  operation: "start" | "resume",
  mode: SessionMode | undefined,
): asserts mode is OpenCodeMode | undefined {
  if (mode === "ask") {
    throw new Unsupported(
      harness,
      "control",
      operation,
      'mode "ask" requires approval before file changes, but OpenCode v2 can reuse saved project approvals before contacting Niwa',
    );
  }
}

/**
 * Session permission rules for `(mode, tools, servers)`.
 *
 * Under `tools: "niwa-only"`, OpenCode v2's `Tool.snapshot` removes every built-in tool (and
 * CodeMode `execute`) that matches the leading wildcard deny, and `Permission.evaluateInput`
 * short-circuits on session denies before consulting saved project approvals. Only the explicit
 * MCP server tool actions from `servers` are re-enabled (as `"allow"` in `full`, `"ask"` in `auto`).
 */
export function sessionPermissions(
  harness: HarnessId,
  operation: "start" | "resume",
  mode: OpenCodeMode,
  tools: ToolsMode | undefined,
  servers: readonly McpServerSpec[] | undefined,
): readonly PermissionRule[] {
  if (tools === undefined || tools === "all") return MODE_PERMISSIONS[mode];
  if (typeof tools === "object") {
    throw new Unsupported(
      harness,
      "control",
      operation,
      "opencode v2 groups built-in tools by permission action (such as edit/write/patch under edit), so per-tool allowlists cannot be enforced by name",
    );
  }
  const effect: PermissionRule["effect"] = mode === "full" ? "allow" : "ask";
  const rules: PermissionRule[] = [{ action: "*", resource: "*", effect: "deny" }];
  const seen = new Set<string>();
  for (const server of servers ?? []) {
    const namespace = normalizeToolSegment(server.name);
    if (server.tools === undefined) {
      if (BUILTIN_TOOL_PREFIXES.has(namespace)) {
        throw new Unsupported(
          harness,
          "control",
          operation,
          `tools niwa-only cannot wildcard MCP server "${server.name}" without an explicit tool list because "${namespace}_*" overlaps OpenCode built-in tools`,
        );
      }
      const action = `${namespace}_*`;
      if (!seen.has(action)) {
        seen.add(action);
        rules.push({ action, resource: "*", effect });
      }
      continue;
    }
    for (const tool of server.tools) {
      const action = `${namespace}_${normalizeToolSegment(tool)}`;
      if (BUILTIN_TOOL_ACTIONS.has(action) || action.startsWith("opencode_")) {
        throw new Unsupported(
          harness,
          "control",
          operation,
          `tools niwa-only cannot expose MCP tool "${action}" because it collides with an OpenCode built-in tool action`,
        );
      }
      if (!seen.has(action)) {
        seen.add(action);
        rules.push({ action, resource: "*", effect });
      }
    }
  }
  return rules;
}

/** Check two permission rulesets in exact order. OpenCode applies project approvals separately. */
export function hasPermissions(
  expected: readonly PermissionRule[],
  actual: readonly PermissionRule[] | undefined,
): boolean {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  return expected.every((rule, index) => {
    const stored: PermissionRule | undefined = actual[index];
    return stored?.action === rule.action && stored.resource === rule.resource && stored.effect === rule.effect;
  });
}

/** Check the stored session rules in order for the default (`all` tools) mode. */
export function hasModePermissions(mode: OpenCodeMode, actual: readonly PermissionRule[] | undefined): boolean {
  return hasPermissions(MODE_PERMISSIONS[mode], actual);
}

/** Whether a stored ruleset is a `niwa-only` ruleset (starts with wildcard deny). */
export function isNiwaOnlyPermissions(actual: readonly PermissionRule[] | undefined): boolean {
  if (!Array.isArray(actual) || actual.length === 0) return false;
  const first = actual[0];
  return first?.action === "*" && first.resource === "*" && first.effect === "deny";
}

/** Check that a stored `niwa-only` ruleset matches the requested working mode's MCP effect. */
export function hasNiwaOnlyModeEffect(mode: OpenCodeMode, actual: readonly PermissionRule[] | undefined): boolean {
  if (!isNiwaOnlyPermissions(actual)) return false;
  const expectedEffect: PermissionRule["effect"] = mode === "full" ? "allow" : "ask";
  return actual!.slice(1).every((rule) => rule.resource === "*" && rule.effect === expectedEffect);
}
