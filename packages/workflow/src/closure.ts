/**
 * Deterministic source closure hashing for workflow scripts and their transitive local imports.
 */

import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { closureOf, versionOfClosure } from "./registry.ts";

/** Hash and file inventory of a script entry file and all its transitive local imports. */
export interface ScriptClosureHash {
  /** UTF-8 source text of the entry file. */
  readonly text: string;
  /** Deterministic SHA-256 hex digest over relative paths and file bytes of the entire closure. */
  readonly hash: string;
  /** Sorted absolute paths of every file in the closure. */
  readonly files: readonly string[];
}

/**
 * Compute a deterministic SHA-256 hash over an entry script and all of its local imports
 * (`.ts`, `.tsx`, `.js`, `.json`, etc.), returning `undefined` when the entry file is missing
 * or not a regular file.
 */
export function hashScriptClosure(entryFile: string): ScriptClosureHash | undefined {
  const entryPath = resolve(entryFile);
  if (!existsSync(entryPath) || !statSync(entryPath).isFile()) return undefined;
  const closure = closureOf(entryPath);
  if (closure === undefined) return undefined;
  const entryBytes = closure.files.get(closure.entry);
  if (entryBytes === undefined) return undefined;
  const files = [...closure.files.keys()].sort((a, b) => a.localeCompare(b));
  return {
    text: entryBytes.toString("utf8"),
    hash: versionOfClosure(closure),
    files,
  };
}
