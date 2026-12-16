/**
 * Curated public subpath surface of `@niwa-labs/niwa`.
 *
 * Internal workspace packages inside `niwa/packages/*` remain modular (`private: true`) during
 * development and are packed under `internal/<pkg>/` inside the single `@niwa-labs/niwa` npm
 * package. Every entry listed in `PUBLIC_SUBPATHS` is published under `package.json#exports`;
 * every other internal module entry is mapped under `package.json#imports` (`#niwa/<pkg>[/<subpath>]`)
 * so internal code stays cleanly separated without leaking internal-only modules onto the public API.
 */

export interface PublicSubpath {
  /** Export key in `@niwa-labs/niwa/package.json#exports` (e.g. `"./core"`, `"./sessions/records"`). */
  readonly exportKey: string;
  /** Internal workspace import specifier (e.g. `"@niwa-labs/core"`, `"@niwa-labs/sessions/records"`). */
  readonly workspaceSpec: string;
  /** Workspace package folder name under `packages/` (e.g. `"core"`, `"sessions"`). */
  readonly pkgDir: string;
  /** Entry key inside `packages/<pkgDir>/package.json#exports` (e.g. `"."`, `"./records"`). */
  readonly pkgEntry: string;
}

const RAW_PUBLIC_SUBPATHS: readonly (readonly [pkgDir: string, pkgEntry: string])[] = [
  // Foundation & lightweight client
  ["core", "."],
  ["core", "./journal"],
  ["plugin", "."],
  ["client", "."],
  ["client", "./lite"],
  ["sandbox", "."],
  ["signal", "."],

  // Workflow & script libraries
  ["script", "."],
  ["script", "./api"],
  ["flow", "."],
  ["flow-code", "."],
  ["flow-eval", "."],

  // Harness & tooling contracts
  ["harness", "."],
  ["harness", "./options"],
  ["upstream-map", "."],
  ["upstream-map", "./cli"],

  // Base plugin contracts & factories used by external plugins, compositions, and workflows
  ["kv", "./records"],
  ["decision", "."],
  ["decision", "./records"],
  ["decision", "./flow"],
  ["requests", "."],
  ["requests", "./records"],
  ["tasks", "./records"],
  ["timer", "."],
  ["timer", "./records"],
  ["git", "./records"],
  ["proc", "."],
  ["proc", "./records"],
  ["proc", "./flow"],
  ["history", "."],
  ["history", "./records"],
  ["history", "./flow"],
  ["sessions", "."],
  ["sessions", "./records"],
  ["messages", "./records"],
  ["agent", "."],
  ["agent", "./records"],
  ["workflow", "./records"],

  // Surfaces, UI SDK, UI Kit, Cockpit, Web
  ["surface", "."],
  ["surface", "./contract"],
  ["surface", "./encoders"],
  ["ui", "."],
  ["ui-kit", "."],
  ["ui-kit", "./theme.css"],
  ["cockpit", "."],
  ["web", "."],

  // Test harness utilities
  ["testing", "."],
];

export const PUBLIC_SUBPATHS: readonly PublicSubpath[] = RAW_PUBLIC_SUBPATHS.map(([pkgDir, pkgEntry]) => {
  const suffix = pkgEntry === "." ? "" : `/${pkgEntry.slice(2)}`;
  return {
    exportKey: `./${pkgDir}${suffix}`,
    workspaceSpec: `@niwa-labs/${pkgDir}${suffix}`,
    pkgDir,
    pkgEntry,
  };
});

/** Workspace specifier (`@niwa-labs/core`) -> public self-reference (`@niwa-labs/niwa/core`). */
export const WORKSPACE_TO_PUBLIC: ReadonlyMap<string, string> = new Map(
  PUBLIC_SUBPATHS.map((entry) => [entry.workspaceSpec, `@niwa-labs/niwa/${entry.exportKey.slice(2)}`]),
);

/** Export keys in `@niwa-labs/niwa/package.json#exports` (excluding `"."`). */
export const NIWA_PUBLIC_EXPORT_KEYS: readonly string[] = [
  "./tsconfig",
  ...PUBLIC_SUBPATHS.map((entry) => entry.exportKey),
];
