import { describe, expect, test } from "bun:test";
import { z } from "zod";

import {
  SignalError,
  bail,
  continueSignal,
  createSignalBus,
  ephemeralSignal,
  isBailOutcome,
  isRegisteredSignal,
  requireSignalMeta,
} from "../src/index.ts";

describe("ephemeralSignal contract & unforgeability", () => {
  test("creates frozen observe and bail tokens with expected defaults", () => {
    const obs = ephemeralSignal({
      name: "acme.observed",
      mode: "observe",
      payload: z.object({ id: z.string() }),
    });
    expect(obs.kind).toBe("signal");
    expect(obs.durability).toBe("ephemeral");
    expect(obs.name).toBe("acme.observed");
    expect(obs.mode).toBe("observe");
    expect(obs.onError).toBe("drop-with-telemetry");
    expect(Object.isFrozen(obs)).toBe(true);
    expect(isRegisteredSignal(obs)).toBe(true);

    const decider = ephemeralSignal({
      name: "acme.decide",
      mode: "bail",
      payload: z.object({ n: z.number() }),
      result: z.object({ ok: z.boolean() }),
    });
    expect(decider.mode).toBe("bail");
    expect(decider.onError).toBe("fail-closed");
    expect(Object.isFrozen(decider)).toBe(true);
    expect(isRegisteredSignal(decider)).toBe(true);
  });

  test("rejects empty names, whitespace, and slashes", () => {
    const schema = z.object({});
    for (const bad of ["", "   ", "bad name", "bad\tname", "a/b", "/root"]) {
      expect(() => ephemeralSignal({ name: bad, mode: "observe", payload: schema })).toThrow(TypeError);
    }
  });

  test("rejects forged plain objects mimicking a signal token", async () => {
    const forged = {
      kind: "signal",
      durability: "ephemeral",
      name: "acme.forged",
      mode: "observe",
      onError: "drop-with-telemetry",
    } as never;

    expect(isRegisteredSignal(forged)).toBe(false);
    expect(() => requireSignalMeta(forged)).toThrow(SignalError);
    try {
      requireSignalMeta(forged);
    } catch (error) {
      expect(error).toBeInstanceOf(SignalError);
      expect((error as SignalError).code).toBe("forged-signal");
    }

    const bus = createSignalBus();
    expect(() => bus.on(forged, () => undefined)).toThrow(/forged|unregistered/i);
    expect(() => bus.observe(forged, {})).toThrow(/forged|unregistered/i);
    await expect(bus.bail(forged, {})).rejects.toThrow(/forged|unregistered/i);
    await bus.dispose();
  });

  test("bail() and continueSignal() produce discriminated outcomes including falsy values", () => {
    for (const falsy of [0, "", false, null]) {
      const out = bail(falsy);
      expect(out).toEqual({ kind: "bail", value: falsy });
      expect(isBailOutcome(out)).toBe(true);
    }
    expect(continueSignal()).toEqual({ kind: "continue" });
    expect(isBailOutcome(continueSignal())).toBe(true);
    expect(isBailOutcome(undefined)).toBe(false);
    expect(isBailOutcome(false)).toBe(false);
    expect(isBailOutcome({ kind: "bail" })).toBe(false);
  });

  test("rejects mode mismatches between observe and bail", async () => {
    const obs = ephemeralSignal({ name: "mode.obs", mode: "observe", payload: z.object({}) });
    const b = ephemeralSignal({ name: "mode.bail", mode: "bail", payload: z.object({}), result: z.number() });
    const bus = createSignalBus();
    try {
      expect(() => bus.observe(b as never, {})).toThrow(SignalError);
      await expect(bus.bail(obs as never, {})).rejects.toThrow(SignalError);
    } finally {
      await bus.dispose();
    }
  });
});
