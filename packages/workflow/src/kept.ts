/**
 * Helpers for keeping a large JSON or text value as an artifact and reading it back.
 *
 * The value helpers are the core ones (`keptJson`/`storedJson`, `keptText`/`storedText`),
 * so workflow records share the same threshold, 16 MiB cap and raw UTF-8 rules. This module only
 * maps values to named sibling fields.
 */

import { keptJson, keptText, storedJson, storedText } from "@niwa-labs/core";
import type { ArtifactRef, ArtifactStore, KeptValue } from "@niwa-labs/core";

export { keptJson, keptText, storedJson, storedText };
export type KeptJson<T> = KeptValue<T>;
export type KeptText = KeptValue<string>;

/** Named sibling fields of a kept JSON value in a record. */
export type KeptFields<T> = { value?: T; artifact?: ArtifactRef };

/**
 * Map a JSON field to its named sibling fields: an inline value stays in `valueField`, a
 * value over the threshold goes to `artifactField`. A missing optional value stays missing.
 */
export function keepField<T extends Record<string, unknown>>(
  data: T,
  valueField: string,
  artifactField: string,
  artifacts: ArtifactStore | undefined,
): T {
  if (!(valueField in data)) return data;
  const value = data[valueField];
  if (value === undefined) {
    const { [valueField]: _missing, ...rest } = data;
    return rest as T;
  }
  const kept = keptJson(value, artifacts);
  const { [valueField]: _inline, ...rest } = data;
  if ("artifact" in kept && kept.artifact !== undefined) {
    return { ...rest, [artifactField]: kept.artifact } as T;
  }
  return { ...rest, [valueField]: kept.value } as T;
}

/** Read a JSON field held inline or by its named sibling artifact reference. */
export function readField<T>(
  data: Record<string, unknown>,
  valueField: string,
  artifactField: string,
  artifacts: ArtifactStore | undefined,
): T | undefined {
  const value = data[valueField] as T | undefined;
  const ref = data[artifactField] as ArtifactRef | undefined;
  return storedJson(value, ref, artifacts);
}

/** A run record payload with its arguments kept inline or on `argsArtifact`. */
export function keepRunArgs<T extends Record<string, unknown>>(
  data: T,
  artifacts: ArtifactStore | undefined,
): Omit<T, "args" | "argsArtifact"> & { args?: unknown; argsArtifact?: ArtifactRef } {
  return keepField(data, "args", "argsArtifact", artifacts) as Omit<T, "args" | "argsArtifact"> & {
    args?: unknown;
    argsArtifact?: ArtifactRef;
  };
}

/** A step record payload with its input kept inline or on `inputArtifact`. */
export function keepStepInput<T extends Record<string, unknown>>(
  data: T,
  artifacts: ArtifactStore | undefined,
): Omit<T, "input" | "inputArtifact"> & { input?: unknown; inputArtifact?: ArtifactRef } {
  return keepField(data, "input", "inputArtifact", artifacts) as Omit<T, "input" | "inputArtifact"> & {
    input?: unknown;
    inputArtifact?: ArtifactRef;
  };
}
