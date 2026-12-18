import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { ARTIFACT_THRESHOLD, ArtifactMissing } from "@niwa-labs/core";
import type { ArtifactRef, ArtifactStore } from "@niwa-labs/core";

import {
  hydrateRequestAnswered,
  hydrateSettledResult,
  hydrateTurnResult,
  keptAnswerFields,
  keptDiagnosticFields,
  keptSettledResult,
  storedDiagnostic,
} from "../src/hydrate.ts";
import { SessionTurnEnded, SessionTurnResult, SessionTurnSettled } from "../src/records.ts";

interface MemoryArtifacts extends ArtifactStore {
  readonly blobs: Map<string, Uint8Array>;
}

function memoryArtifacts(): MemoryArtifacts {
  const blobs = new Map<string, Uint8Array>();
  const put = (bytes: Uint8Array | string, type: string): ArtifactRef => {
    const data = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes);
    const digest = `sha256:${createHash("sha256").update(data).digest("hex")}`;
    blobs.set(digest, data);
    return { digest, size: data.byteLength, type };
  };
  return {
    blobs,
    put,
    writer() {
      throw new Error("a test artifact is put whole");
    },
    read(ref) {
      const data = blobs.get(ref.digest);
      if (data === undefined) throw new ArtifactMissing(ref.digest);
      return data;
    },
  };
}

const bigText = (piece: string): string => piece.repeat(ARTIFACT_THRESHOLD);

test("small values stay inline and large ones become artifact references", () => {
  const artifacts = memoryArtifacts();
  expect(keptAnswerFields(undefined, artifacts)).toEqual({});
  expect(keptAnswerFields("short", artifacts)).toEqual({ answer: "short" });
  const big = bigText("answer-");
  const keptAnswer = keptAnswerFields(big, artifacts);
  expect(keptAnswer.answer).toBeUndefined();
  expect(keptAnswer.answerArtifact?.type).toBe("text/plain; charset=utf-8");
  expect(keptAnswer.answerArtifact?.size).toBe(Buffer.byteLength(big, "utf8"));
  expect(keptDiagnosticFields(undefined, artifacts)).toEqual({});
  expect(keptDiagnosticFields("short", artifacts)).toEqual({ diagnostic: "short" });
  expect(keptDiagnosticFields(big, artifacts).diagnosticArtifact?.size).toBe(Buffer.byteLength(big, "utf8"));
});

test("a turn result hydrates its offloaded answer and diagnostic and strips the references", () => {
  const artifacts = memoryArtifacts();
  const bigAnswer = bigText("turn-answer-");
  const bigDiagnostic = bigText("turn-diagnostic-");
  const stored = SessionTurnResult.schema.parse({
    session: "h n",
    turn: 1,
    how: "completed",
    ...keptAnswerFields(bigAnswer, artifacts),
    ...keptDiagnosticFields(bigDiagnostic, artifacts),
  });
  expect(stored.answer).toBeUndefined();
  expect(stored.answerArtifact?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  const hydrated = hydrateTurnResult(stored, artifacts);
  expect(hydrated.answer).toBe(bigAnswer);
  expect(hydrated.diagnostic).toBe(bigDiagnostic);
  expect("answerArtifact" in hydrated).toBe(false);
  expect("diagnosticArtifact" in hydrated).toBe(false);
});

test("legacy inline turn values hydrate whole, and a reference wins over an inline value", () => {
  const artifacts = memoryArtifacts();
  const legacy = "legacy-answer-".repeat(ARTIFACT_THRESHOLD / 4);
  const inline = SessionTurnResult.schema.parse({
    session: "h n",
    turn: 1,
    how: "completed",
    answer: legacy,
    diagnostic: "legacy diagnostic",
  });
  const hydratedInline = hydrateTurnResult(inline, artifacts);
  expect(hydratedInline.answer).toBe(legacy);
  expect(hydratedInline.diagnostic).toBe("legacy diagnostic");

  const ref = artifacts.put("from-artifact", "text/plain; charset=utf-8");
  const both = SessionTurnResult.schema.parse({
    session: "h n",
    turn: 2,
    how: "failed",
    answer: "stale inline",
    answerArtifact: ref,
  });
  expect(hydrateTurnResult(both, artifacts).answer).toBe("from-artifact");

  const absent = hydrateTurnResult(
    SessionTurnResult.schema.parse({ session: "h n", turn: 3, how: "completed" }),
    artifacts,
  );
  expect("answer" in absent).toBe(false);
  expect("diagnostic" in absent).toBe(false);
});

test("a diagnostic survives as absent or whole, and a missing artifact never reads as absent", () => {
  const artifacts = memoryArtifacts();
  expect(storedDiagnostic(undefined, undefined, artifacts)).toBeUndefined();
  expect(storedDiagnostic("inline", undefined, artifacts)).toBe("inline");
  const big = bigText("diagnostic-");
  const ref = artifacts.put(big, "text/plain; charset=utf-8");
  expect(storedDiagnostic(undefined, ref, artifacts)).toBe(big);
  expect(() => storedDiagnostic(undefined, ref, undefined)).toThrow(ArtifactMissing);
  expect(() => storedDiagnostic("inline", ref, undefined)).toThrow(ArtifactMissing);
  const ended = SessionTurnEnded.schema.parse({
    session: "h n",
    turn: 1,
    how: "failed",
    diagnosticArtifact: ref,
  });
  expect(ended.diagnostic).toBeUndefined();
  expect(storedDiagnostic(ended.diagnostic, ended.diagnosticArtifact, artifacts)).toBe(big);
});

test("a settled completed value offloads, hydrates and keeps an inline null whole", () => {
  const artifacts = memoryArtifacts();
  const big = bigText("settled-");
  const kept = keptSettledResult({ status: "completed", value: big }, artifacts);
  expect(kept.status).toBe("completed");
  if (kept.status !== "completed") throw new Error("completed expected");
  expect(kept.value).toBeUndefined();
  expect(kept.valueArtifact?.type).toBe("application/json");
  expect(kept.valueArtifact?.size).toBe(Buffer.byteLength(JSON.stringify(big), "utf8"));
  const record = SessionTurnSettled.schema.parse({
    session: "h n",
    operation: "op-1",
    result: kept,
  });
  const hydrated = hydrateSettledResult(record.result, artifacts);
  expect(hydrated).toEqual({ status: "completed", value: big });

  const nullKept = keptSettledResult({ status: "completed", value: null }, artifacts);
  if (nullKept.status !== "completed") throw new Error("completed expected");
  expect("value" in nullKept && nullKept.value === null).toBe(true);
  expect("valueArtifact" in nullKept).toBe(false);
  expect(hydrateSettledResult(nullKept, artifacts)).toEqual({ status: "completed", value: null });

  const small = keptSettledResult({ status: "completed", value: { ok: true } }, artifacts);
  expect(hydrateSettledResult(small, artifacts)).toEqual({ status: "completed", value: { ok: true } });
});

test("a settled ended diagnostic offloads and other settled statuses pass through", () => {
  const artifacts = memoryArtifacts();
  const big = bigText("settled-diagnostic-");
  const kept = keptSettledResult(
    { status: "ended", how: "failed", diagnostic: big, failure: { kind: "harness" } },
    artifacts,
  );
  if (kept.status !== "ended") throw new Error("ended expected");
  expect(kept.diagnostic).toBeUndefined();
  const hydrated = hydrateSettledResult(kept, artifacts);
  expect(hydrated).toEqual({ status: "ended", how: "failed", diagnostic: big, failure: { kind: "harness" } });

  const handled = keptSettledResult({ status: "handled" }, artifacts);
  expect(hydrateSettledResult(handled, artifacts)).toEqual({ status: "handled" });
  const noAnswer = keptSettledResult({ status: "no-answer" }, artifacts);
  expect(hydrateSettledResult(noAnswer, artifacts)).toEqual({ status: "no-answer" });
  expect(() => hydrateSettledResult(kept, undefined)).toThrow(ArtifactMissing);
});

test("an answered request hydrates its whole answer and provenance texts", () => {
  const artifacts = memoryArtifacts();
  const bigAnswer = { ids: Array.from({ length: 4000 }, (_, index) => `option-id-${String(index)}`) };
  const bigHow = bigText("how-");
  const answerArtifact = artifacts.put(JSON.stringify(bigAnswer), "application/json");
  const howArtifact = artifacts.put(bigHow, "text/plain; charset=utf-8");
  const stored = {
    id: "req-1",
    answer: { ids: ["option-id-0"] },
    answerArtifact,
    how: "short",
    howArtifact,
    area: "keep-inline",
    source: "keep-source",
  };
  const hydrated = hydrateRequestAnswered(stored, artifacts);
  expect(hydrated.answer).toEqual(bigAnswer);
  expect(hydrated.how).toBe(bigHow);
  expect(hydrated.area).toBe("keep-inline");
  expect(hydrated.source).toBe("keep-source");
  expect("answerArtifact" in hydrated).toBe(false);
  expect("howArtifact" in hydrated).toBe(false);

  const legacy = { answer: { ids: ["only-inline"] }, source: "legacy" };
  expect(hydrateRequestAnswered(legacy, artifacts)).toEqual(legacy);
  expect(() => hydrateRequestAnswered({ answer: { ids: [] }, answerArtifact }, undefined)).toThrow(ArtifactMissing);
});
