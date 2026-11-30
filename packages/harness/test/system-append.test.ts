import { describe, expect, test } from "bun:test";

import { SystemAppendStore, Unsupported, harnessId, normalizeSystemAppend } from "../src/index.ts";

const HARNESS = harnessId("test-harness");

describe("SystemAppendStore", () => {
  test("remember normalizes empty values and deletes cleared entries", () => {
    const store = new SystemAppendStore();
    expect(normalizeSystemAppend(undefined)).toBeUndefined();
    expect(normalizeSystemAppend("")).toBeUndefined();
    expect(normalizeSystemAppend("rules")).toBe("rules");

    expect(store.remember("s1", "initial rules")).toBe("initial rules");
    expect(store.get("s1")).toBe("initial rules");

    expect(store.remember("s1", "")).toBeUndefined();
    expect(store.get("s1")).toBeUndefined();

    store.remember("s2", "keep");
    store.delete("s2");
    expect(store.get("s2")).toBeUndefined();

    store.remember("s3", "clear-me");
    store.clear();
    expect(store.get("s3")).toBeUndefined();
  });

  test("resolveColdResume inherits remembered value when omitted and overrides or clears when own property is present", () => {
    const store = new SystemAppendStore();
    store.remember("s1", "original");

    expect(store.resolveColdResume("s1")).toBe("original");
    expect(store.resolveColdResume("s1", {})).toBe("original");
    expect(store.resolveColdResume("s1", { systemAppend: "updated" })).toBe("updated");
    expect(store.resolveColdResume("s1", { systemAppend: undefined })).toBeUndefined();
    expect(store.resolveColdResume("s1", { systemAppend: "" })).toBeUndefined();
    expect(store.resolveColdResume("unknown")).toBeUndefined();
  });

  test("assertLiveUnchanged fails closed with Unsupported on mutation and allows unchanged live resume", () => {
    const store = new SystemAppendStore();
    store.remember("s1", "live-rules");

    expect(() => store.assertLiveUnchanged(HARNESS, undefined)).not.toThrow();
    expect(() => store.assertLiveUnchanged(HARNESS, {})).not.toThrow();
    expect(() => store.assertLiveUnchanged(HARNESS, { systemAppend: "" })).not.toThrow();
    expect(() => store.assertLiveUnchanged(HARNESS, { systemAppend: "live-rules" }, "live-rules")).not.toThrow();
    expect(() => store.assertLiveUnchanged(HARNESS, { nativeId: "s1", systemAppend: "live-rules" })).not.toThrow();

    expect(() => store.assertLiveUnchanged(HARNESS, { systemAppend: "changed" })).toThrow(Unsupported);
    expect(() => store.assertLiveUnchanged(HARNESS, { systemAppend: "changed" }, "live-rules")).toThrow(Unsupported);
    expect(() => store.assertLiveUnchanged(HARNESS, { systemAppend: undefined }, "live-rules")).toThrow(Unsupported);
    expect(() => store.assertLiveUnchanged(HARNESS, { nativeId: "s1", systemAppend: "other" })).toThrow(Unsupported);
    expect(() => store.assertLiveUnchanged(HARNESS, { nativeId: "s1", systemAppend: undefined })).toThrow(Unsupported);
  });
});
