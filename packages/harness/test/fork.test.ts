import { expect, test } from "bun:test";

import {
  ADMITTED,
  CapabilityExceeded,
  NO_INSERT,
  NO_READING,
  UNSUPPORTED,
  VERIFIED,
  Unsupported,
  admitInstance,
  defineHarnessKind,
  harnessId,
  harnessKind,
  machineId,
  requireAbility,
  sidesOf,
  supports,
} from "../src/index.ts";
import type { Harness, KindCapabilities, SessionControl } from "../src/index.ts";

const NO_PROFILE = { status: "admitted", of: () => ({}) } as const;

function makeKind(fork: KindCapabilities["control"]["fork"]) {
  const capabilities: KindCapabilities = {
    reading: NO_READING,
    control: {
      start: VERIFIED,
      resume: VERIFIED,
      send: VERIFIED,
      interrupt: VERIFIED,
      ask: VERIFIED,
      structuredOutput: UNSUPPORTED,
      launch: { model: VERIFIED, effort: [], modes: ["full"] },
      tools: { niwaOnly: UNSUPPORTED, allow: UNSUPPORTED },
      ...(fork === undefined ? {} : { fork }),
    },
    insert: NO_INSERT,
  };
  return defineHarnessKind({
    name: "fork-probe",
    capabilities,
    implements: ["control"],
    home: () => "/tmp/fork-probe",
    profile: NO_PROFILE,
    bind: () => ({ control: {} as SessionControl }),
  });
}

test("fork capability flows through declaration, sidesOf, supports, and requireAbility", () => {
  const withFork = makeKind(ADMITTED);
  expect(sidesOf(withFork.capabilities).control?.fork).toBe(true);
  const inst: Harness = {
    id: harnessId("fork-yes"),
    kind: harnessKind("fork-probe"),
    machine: machineId("local"),
    home: "/tmp/fork-yes",
    sides: sidesOf(withFork.capabilities),
  };
  expect(() => admitInstance(inst, withFork)).not.toThrow();
  expect(supports(inst, "control", "fork")).toBe(true);
  expect(() => requireAbility(inst, "control", "fork")).not.toThrow();

  const withoutFork = makeKind(UNSUPPORTED);
  expect(sidesOf(withoutFork.capabilities).control?.fork).toBe(false);
  const unsupportedInst: Harness = {
    id: harnessId("fork-no"),
    kind: harnessKind("fork-probe"),
    machine: machineId("local"),
    home: "/tmp/fork-no",
    sides: sidesOf(withoutFork.capabilities),
  };
  expect(supports(unsupportedInst, "control", "fork")).toBe(false);
  expect(() => requireAbility(unsupportedInst, "control", "fork")).toThrow(Unsupported);

  const omitted = makeKind(undefined);
  expect(sidesOf(omitted.capabilities).control?.fork).toBeUndefined();
});

test("an instance claiming control.fork beyond its kind is refused", () => {
  const withoutFork = makeKind(UNSUPPORTED);
  const widened: Harness = {
    id: harnessId("fork-widened"),
    kind: harnessKind("fork-probe"),
    machine: machineId("local"),
    home: "/tmp/fork-widened",
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ask: true,
        structuredOutput: false,
        launch: { model: true, effort: [], modes: ["full"] },
        fork: true,
      },
    },
  };
  expect(() => admitInstance(widened, withoutFork)).toThrow(CapabilityExceeded);
});
