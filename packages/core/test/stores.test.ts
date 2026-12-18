// Records keep a large JSON value or text in the artifact store and hold its reference, never the bytes.

import { createHash } from "node:crypto";

import { expect, test } from "bun:test";

import {
  ARTIFACT_MAX_BYTES,
  ARTIFACT_THRESHOLD,
  ArtifactMissing,
  ArtifactTooLarge,
  CatchableError,
  keptJson,
  keptText,
  storedJson,
  storedText,
} from "../src/index.ts";
import type { ArtifactRef, ArtifactStore, ArtifactWriter } from "../src/index.ts";

class MemoryArtifacts implements ArtifactStore {
  readonly kept = new Map<string, Uint8Array>();
  readonly puts: Array<{ size: number; type: string }> = [];

  put(bytes: Uint8Array | string, type: string): ArtifactRef {
    const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
    const digest = `sha256:${createHash("sha256").update(data).digest("hex")}`;
    this.kept.set(digest, data);
    this.puts.push({ size: data.length, type });
    return { digest, size: data.length, type };
  }

  writer(type: string): ArtifactWriter {
    const store = this;
    let chunks: Uint8Array[] = [];
    return {
      write(chunk) {
        chunks.push(chunk);
      },
      finish() {
        return store.put(new Uint8Array(Buffer.concat(chunks)), type);
      },
      discard() {
        chunks = [];
      },
    };
  }

  read(ref: Pick<ArtifactRef, "digest">): Uint8Array {
    const data = this.kept.get(ref.digest);
    if (data === undefined) throw new ArtifactMissing(ref.digest);
    return data;
  }
}

test("keptJson keeps a small value inline and offloads a larger one with a reference", () => {
  const store = new MemoryArtifacts();
  const small = { ok: true };
  const inline = keptJson(small, store);
  expect(inline).toEqual({ value: small });
  expect("artifact" in inline).toBe(false);
  expect(store.puts).toEqual([]);

  const big = { text: "x".repeat(ARTIFACT_THRESHOLD) };
  const kept = keptJson(big, store);
  expect("value" in kept).toBe(false);
  if (kept.artifact === undefined) throw new Error("the large value stayed inline");
  expect(kept.artifact.type).toBe("application/json");
  expect(kept.artifact.size).toBe(Buffer.byteLength(JSON.stringify(big), "utf8"));
  expect(store.puts).toHaveLength(1);
});

test("storedJson reads the inline value, the referenced artifact, and keeps a missing optional value missing", () => {
  const store = new MemoryArtifacts();
  const legacy = { answer: 42 };
  expect(storedJson(legacy, undefined, store)).toEqual(legacy);
  expect(storedJson(undefined, undefined, store)).toBeUndefined();
  expect(storedJson(undefined, undefined, undefined)).toBeUndefined();

  const value = { answer: "x".repeat(ARTIFACT_THRESHOLD) };
  const kept = keptJson(value, store);
  const ref = kept.artifact;
  if (ref === undefined) throw new Error("the large value stayed inline");
  expect(storedJson(undefined, ref, store)).toEqual(value);
  expect(storedJson({ answer: "stale" }, ref, store)).toEqual(value);
  expect(() => storedJson(undefined, ref, undefined)).toThrow(ArtifactMissing);
});

test("keptText counts UTF-8 bytes, round-trips raw text, and lets the reference win", () => {
  const store = new MemoryArtifacts();
  const small = "héllo 🌍";
  expect(keptText(small, store)).toEqual({ value: small });
  expect(storedText(small, undefined, store)).toBe(small);
  expect(storedText(undefined, undefined, store)).toBeUndefined();

  const big = `\uFEFF${"é".repeat(ARTIFACT_THRESHOLD)}\r\n`;
  const kept = keptText(big, store);
  if (kept.artifact === undefined) throw new Error("the large text stayed inline");
  expect(kept.artifact.size).toBe(Buffer.byteLength(big, "utf8"));
  expect(kept.artifact.type).toBe("text/plain; charset=utf-8");
  expect(Buffer.from(store.read(kept.artifact)).toString("utf8")).toBe(big);
  expect(storedText(undefined, kept.artifact, store)).toBe(big);
  expect(storedText("stale", kept.artifact, store)).toBe(big);
  expect(() => storedText(undefined, kept.artifact, undefined)).toThrow(ArtifactMissing);
});

test("a value at the threshold stays inline and one byte past it is offloaded", () => {
  const store = new MemoryArtifacts();
  const at = keptText("x".repeat(ARTIFACT_THRESHOLD), store);
  expect(at).toEqual({ value: "x".repeat(ARTIFACT_THRESHOLD) });
  const over = keptText("x".repeat(ARTIFACT_THRESHOLD + 1), store);
  expect(over.artifact?.size).toBe(ARTIFACT_THRESHOLD + 1);

  // Multi-byte text is measured in UTF-8 bytes, so fewer characters can still cross the threshold.
  const multi = "é".repeat(ARTIFACT_THRESHOLD / 2 + 1);
  expect(multi.length).toBeLessThanOrEqual(ARTIFACT_THRESHOLD);
  expect(keptText(multi, store).artifact?.size).toBe(ARTIFACT_THRESHOLD + 2);
});

test("a payload larger than the 16 MiB cap is refused with its size and limit, and nothing is kept", () => {
  const store = new MemoryArtifacts();
  const overText = "x".repeat(ARTIFACT_MAX_BYTES + 1);
  let textError: unknown;
  try {
    keptText(overText, store);
  } catch (error) {
    textError = error;
  }
  expect(textError).toBeInstanceOf(ArtifactTooLarge);
  expect(textError).toBeInstanceOf(CatchableError);
  expect(textError).toMatchObject({ code: "ArtifactTooLarge", size: ARTIFACT_MAX_BYTES + 1, limit: ARTIFACT_MAX_BYTES });
  expect((textError as Error).message).toContain(String(ARTIFACT_MAX_BYTES + 1));
  expect((textError as Error).message).toContain(String(ARTIFACT_MAX_BYTES));

  let jsonError: unknown;
  try {
    keptJson({ text: "x".repeat(ARTIFACT_MAX_BYTES) }, store);
  } catch (error) {
    jsonError = error;
  }
  expect(jsonError).toBeInstanceOf(ArtifactTooLarge);
  expect(store.puts).toEqual([]);

  expect(() => keptText("x".repeat(ARTIFACT_MAX_BYTES + 1), undefined)).toThrow(ArtifactTooLarge);
});

test("a payload at the 16 MiB cap is still kept as an artifact", () => {
  const store = new MemoryArtifacts();
  const kept = keptText("x".repeat(ARTIFACT_MAX_BYTES), store);
  expect(kept.artifact?.size).toBe(ARTIFACT_MAX_BYTES);
  expect(store.puts).toEqual([{ size: ARTIFACT_MAX_BYTES, type: "text/plain; charset=utf-8" }]);
});
