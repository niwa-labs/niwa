/**
 * The directory a call is for: where the caller works.
 *
 * An action that takes a `directory` (the project a run belongs to) is told where the caller works when the caller names
 * none. The surfaces that act for a person or an agent in a working directory, the CLI and the MCP server, fill it in
 * from the schema of the action: they keep no list of the actions that take one.
 */

import type { JsonSchema } from "@niwa-labs/core";

/** The field of an action's input that holds the directory the call is for. */
export const DIRECTORY_FIELD = "directory";

/** The field of an action's input that holds the working directory a launched process runs in. */
export const CWD_FIELD = "cwd";

/** Options controlling which working-directory fields `withWorkingDirectory` fills in. */
export interface WorkingDirectoryOptions {
  /**
   * Fill `cwd` when omitted. Enable only for non-read actions (such as `session.start` or `proc.run`);
   * read/query actions (such as `session.list`) treat `cwd` as an optional filter.
   */
  readonly fillCwd?: boolean;
}

function hasSchemaProperty(input: JsonSchema | undefined, field: string): boolean {
  const properties = (input as { properties?: unknown } | undefined)?.properties;
  return properties !== null && typeof properties === "object" && Object.hasOwn(properties, field);
}

/** Does the input schema of an action declare a directory? */
export function takesDirectory(input: JsonSchema | undefined): boolean {
  return hasSchemaProperty(input, DIRECTORY_FIELD);
}

/** Does the input schema of an action declare a `cwd` field? */
export function takesCwd(input: JsonSchema | undefined): boolean {
  return hasSchemaProperty(input, CWD_FIELD);
}

/**
 * The input with the caller's working directory filled in for `directory` (always when declared)
 * and `cwd` (only when `options.fillCwd` is true), when the caller omitted them.
 */
export function withWorkingDirectory(
  input: JsonSchema | undefined,
  args: Record<string, unknown>,
  cwd: string = process.cwd(),
  options?: WorkingDirectoryOptions,
): Record<string, unknown> {
  let next = args;
  if (takesDirectory(input) && next[DIRECTORY_FIELD] === undefined) {
    next = { ...next, [DIRECTORY_FIELD]: cwd };
  }
  if (options?.fillCwd === true && takesCwd(input) && next[CWD_FIELD] === undefined) {
    next = { ...next, [CWD_FIELD]: cwd };
  }
  return next;
}
