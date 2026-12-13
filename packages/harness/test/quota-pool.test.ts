import { describe, expect, test } from "bun:test";

import {
  HarnessInstanceRegistry,
  HarnessKindRegistry,
  HarnessSchema,
  NO_CONTROL,
  NO_INSERT,
  NO_READING,
  QuotaPoolIdSchema,
  defineHarnessKind,
} from "@niwa-labs/harness";
import type { HarnessBinding, InstanceOptions } from "@niwa-labs/harness";

function makeKind() {
  return defineHarnessKind<InstanceOptions>({
    name: "stub-kind",
    capabilities: {
      reading: NO_READING,
      control: NO_CONTROL,
      insert: NO_INSERT,
    },
    implements: [],
    home: () => "/tmp/stub-home",
    bind: () => ({}),
    profile: { status: "verified", of: () => ({}) },
  });
}

describe("quotaPool binding default", () => {
  test("copies optional quotaPool onto both HarnessBinding and bound Harness instance", () => {
    const kind = makeKind();
    const withPool = kind.bind({ id: "stub-primary", quotaPool: "provider-main" });
    expect(withPool.quotaPool).toBe("provider-main");
    expect(withPool.instance.quotaPool).toBe("provider-main");
    expect(HarnessSchema.parse(withPool.instance).quotaPool).toBe("provider-main");

    const withoutPool = kind.bind({ id: "stub-plain" });
    expect("quotaPool" in withoutPool).toBe(false);
    expect("quotaPool" in withoutPool.instance).toBe(false);
  });

  test("rejects empty or whitespace quotaPool ids at bind and schema level", () => {
    const kind = makeKind();
    expect(() => kind.bind({ id: "stub-bad", quotaPool: "" })).toThrow();
    expect(() => kind.bind({ id: "stub-bad-space", quotaPool: "pool with space" })).toThrow();
    expect(QuotaPoolIdSchema.safeParse("").success).toBe(false);
    expect(QuotaPoolIdSchema.safeParse("bad pool").success).toBe(false);
    expect(QuotaPoolIdSchema.safeParse("acct-a").success).toBe(true);
  });

  test("HarnessInstanceRegistry syncs single-sided quotaPool and rejects conflicting defaults", () => {
    const kinds = new HarnessKindRegistry();
    const kind = makeKind();
    kinds.register(kind);

    const registry = new HarnessInstanceRegistry(kinds);
    const bare = kind.bind({ id: "stub-bare", quotaPool: "pool-a" }).instance;
    registry.register(bare);
    expect(registry.bindingOf("stub-bare").quotaPool).toBe("pool-a");
    expect(registry.resolve("stub-bare").quotaPool).toBe("pool-a");

    const handMade = kind.bind({ id: "stub-hand" });
    const withBindingOnly: HarnessBinding = { ...handMade, quotaPool: "pool-b" };
    registry.register(withBindingOnly);
    expect(registry.bindingOf("stub-hand").quotaPool).toBe("pool-b");
    expect(registry.resolve("stub-hand").quotaPool).toBe("pool-b");

    const conflicting: HarnessBinding = {
      ...kind.bind({ id: "stub-conflict", quotaPool: "pool-a" }),
      quotaPool: "pool-b",
    };
    expect(() => registry.register(conflicting)).toThrow(/conflicting quotaPool defaults/);
  });
});
