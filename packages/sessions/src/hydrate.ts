/**
 * Keeping large turn text and JSON in artifacts, and reading them back.
 *
 * A turn answer or diagnostic that is larger than `ARTIFACT_THRESHOLD` is kept as an artifact of
 * the host, and the record holds a reference in a named sibling field. Inline values are still
 * read: older records hold them, and small values stay inline. When both an inline value and a
 * reference are present, the reference wins.
 */

import { keptJson, keptText, storedJson, storedText } from "@niwa-labs/core";
import type { ArtifactRef, ArtifactStore, JsonValue } from "@niwa-labs/core";
import type { z } from "zod";

import type { TurnSettledResult as PublicTurnSettledResult } from "./contracts.ts";
import { SessionTurnEnded, SessionTurnResult, TurnSettledResult as StoredTurnSettledResult } from "./records.ts";

export type StoredTurnResult = z.output<typeof SessionTurnResult.schema>;
export type HydratedTurnResult = Omit<StoredTurnResult, "answerArtifact" | "diagnosticArtifact">;
export type StoredTurnSettled = z.output<typeof StoredTurnSettledResult>;
export type PublicTurnSettled = z.output<typeof PublicTurnSettledResult>;
export type StoredTurnEnded = z.output<typeof SessionTurnEnded.schema>;

/** The fields of an answer: inline when small, an artifact reference when large, absent when not given. */
export function keptAnswerFields(
  value: string | undefined,
  artifacts: ArtifactStore | undefined,
): { answer?: string; answerArtifact?: ArtifactRef } {
  if (value === undefined) return {};
  const kept = keptText(value, artifacts);
  return kept.artifact !== undefined ? { answerArtifact: kept.artifact } : { answer: kept.value };
}

/** The fields of a diagnostic: inline when small, an artifact reference when large, absent when not given. */
export function keptDiagnosticFields(
  value: string | undefined,
  artifacts: ArtifactStore | undefined,
): { diagnostic?: string; diagnosticArtifact?: ArtifactRef } {
  if (value === undefined) return {};
  const kept = keptText(value, artifacts);
  return kept.artifact !== undefined ? { diagnosticArtifact: kept.artifact } : { diagnostic: kept.value };
}

/** A stored diagnostic read back from its artifact when it has one; absent when it was not given. */
export function storedDiagnostic(
  value: string | undefined,
  ref: ArtifactRef | undefined,
  artifacts: ArtifactStore | undefined,
): string | undefined {
  if (value === undefined && ref === undefined) return undefined;
  return storedText(value, ref, artifacts);
}

/**
 * The note a caller reads in place of a payload no artifact may hold. It is one bounded sentence
 * that names the payload, its full size and the limit, so nothing is dropped without saying so.
 */
export function tooLargeNote(what: string, size: number, limit: number): string {
  return `the ${what} is ${String(size)} bytes, more than the ${String(limit)} bytes an artifact may hold: it was not kept`;
}

/** The bytes of a value as an artifact of JSON would hold it; undefined when JSON has no text for it. */
export function settledValueBytes(value: unknown): number | undefined {
  const json = JSON.stringify(value);
  return json === undefined ? undefined : Buffer.byteLength(json, "utf8");
}

/** A turn result with its answer and diagnostic read back, and its storage references removed. */
export function hydrateTurnResult(
  result: StoredTurnResult,
  artifacts: ArtifactStore | undefined,
): HydratedTurnResult {
  const {
    answerArtifact,
    diagnosticArtifact,
    answer: inlineAnswer,
    diagnostic: inlineDiagnostic,
    ...rest
  } = result;
  const answer = storedDiagnostic(inlineAnswer, answerArtifact, artifacts);
  const diagnostic = storedDiagnostic(inlineDiagnostic, diagnosticArtifact, artifacts);
  return {
    ...rest,
    ...(answer === undefined ? {} : { answer }),
    ...(diagnostic === undefined ? {} : { diagnostic }),
  };
}

/** A settled result as the journal keeps it: large values and diagnostics become artifacts. */
export function keptSettledResult(
  result: PublicTurnSettled,
  artifacts: ArtifactStore | undefined,
): StoredTurnSettled {
  switch (result.status) {
    case "completed": {
      const kept = keptJson(result.value, artifacts);
      return {
        status: "completed",
        ...(kept.artifact !== undefined ? { valueArtifact: kept.artifact } : { value: kept.value }),
        ...(result.usage === undefined ? {} : { usage: result.usage }),
      };
    }
    case "ended": {
      const kept = result.diagnostic === undefined ? undefined : keptText(result.diagnostic, artifacts);
      return {
        status: "ended",
        how: result.how,
        ...(kept === undefined
          ? {}
          : kept.artifact !== undefined
            ? { diagnosticArtifact: kept.artifact }
            : { diagnostic: kept.value }),
        ...(result.failure === undefined ? {} : { failure: result.failure }),
        ...(result.usage === undefined ? {} : { usage: result.usage }),
      };
    }
    default:
      return result;
  }
}

/** A settled result read back from the journal, with its storage references removed. */
export function hydrateSettledResult(
  result: StoredTurnSettled,
  artifacts: ArtifactStore | undefined,
): PublicTurnSettled {
  switch (result.status) {
    case "completed": {
      const value =
        result.value === undefined && result.valueArtifact === undefined
          ? undefined
          : storedJson(result.value, result.valueArtifact, artifacts);
      return {
        status: "completed",
        value: value as JsonValue,
        ...(result.usage === undefined ? {} : { usage: result.usage }),
      };
    }
    case "ended": {
      const diagnostic = storedDiagnostic(result.diagnostic, result.diagnosticArtifact, artifacts);
      return {
        status: "ended",
        how: result.how,
        ...(diagnostic === undefined ? {} : { diagnostic }),
        ...(result.failure === undefined ? {} : { failure: result.failure }),
        ...(result.usage === undefined ? {} : { usage: result.usage }),
      };
    }
    default:
      return result;
  }
}
