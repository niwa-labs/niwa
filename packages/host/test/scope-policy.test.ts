// The pieces a live scope is made of, with no host: how a policy is read, held to a standing grant, and decided.

import { expect, test } from "bun:test";

import { OWNER_GRANT, OWNER_GRANT_ID, action, actionRef, allow, ask, grant, grantId, principalOf } from "@niwa-labs/core";
import type { Standing } from "@niwa-labs/core";
import { decide, permit } from "@niwa-labs/core/journal";
import { z } from "zod";

import { SCOPE_GRANT_ID, ScopeBindings, policyGrant, resolveScope, scopedStanding, visibleRules } from "../src/scope.ts";

const read = actionRef("notes.read", {
  description: "Read.",
  input: z.object({ area: z.enum(["work", "home"]) }),
  output: z.object({}),
  target: (input) => input.area,
});
const readAction = action(read, { recovery: "repeat", effect: "read", run: () => ({}) });
const NONE = { irreversible: () => false };

const limited = (rules: Parameters<typeof grant>[0]): Standing => ({ kind: "limited", id: grantId("g1"), grant: grant(rules) });
const session = principalOf("session", "s1");
const caller = { kind: "client" as const, id: "c" as never, principal: session };

test("a policy is a grant or a list of rules; anything else is refused", () => {
  expect(policyGrant(["a.b@w"]).rules).toHaveLength(1);
  expect(policyGrant(grant([allow(read, "work")])).rules).toHaveLength(1);
  expect(() => policyGrant("a.b")).toThrow(/grant or a list of rules/);
  expect(() => policyGrant(null)).toThrow();
  expect(() => policyGrant([42])).toThrow();
  expect(() => policyGrant(["bad@@"])).toThrow();
});

test("a policy that fails, or none bound, is a failure that denies", async () => {
  expect(await resolveScope([])).toMatchObject({ kind: "failed" });
  expect(await resolveScope([() => ["a.b"], () => { throw new Error("boom"); }])).toMatchObject({ kind: "failed", reason: expect.stringContaining("boom") });
  expect(await resolveScope([async () => Promise.reject(new Error("later"))])).toMatchObject({ kind: "failed", reason: expect.stringContaining("later") });
  expect(await resolveScope([() => "x" as never])).toMatchObject({ kind: "failed" });
  const both = await resolveScope([() => ["a.*"], () => ["a.b"]]);
  expect(both.kind === "scoped" && visibleRules(both.grant)).toEqual(["a.b"]);
});

test("the standing grant and the policy both decide, and the grant is not changed", async () => {
  const standing = limited(["notes.*"]);
  const policy = grant([allow(read, "work"), ask(read, "home")]);
  const held = scopedStanding(standing, policy, NONE);

  expect(held).toMatchObject({ kind: "limited", id: grantId("g1") });
  expect(permit(held, "call", "notes.read", "work")).toMatchObject({ allowed: true });
  expect(permit(held, "call", "notes.read", "home")).toMatchObject({ allowed: false, asks: true });
  expect(permit(held, "call", "notes.read", "office")).toMatchObject({ allowed: false });
  // The standing grant is as it was: it still lets `office` through.
  expect(permit(standing, "call", "notes.read", "office")).toMatchObject({ allowed: true });
  expect((standing as { grant: { rules: unknown[] } }).grant.rules).toHaveLength(1);

  const decision = await decide({ action: readAction, input: { area: "work" }, caller, standing: held });
  expect(decision.kind).toBe("allowed");
  const refused = await decide({ action: readAction, input: { area: "office" }, caller, standing: held });
  expect(refused.kind).toBe("invalid");
  const home = await decide({ action: readAction, input: { area: "home" }, caller, standing: held });
  expect(home).toMatchObject({ kind: "denied", reason: "not answered", access: { asks: true } });
  const answered = await decide({ action: readAction, input: { area: "home" }, caller, standing: held, ask: async () => "run" });
  expect(answered.kind).toBe("allowed");
});

test("a caller nothing limits, and the owner, stand on the policy alone", () => {
  for (const standing of [{ kind: "unlimited" } as Standing, { kind: "limited", id: OWNER_GRANT_ID, grant: OWNER_GRANT } as Standing]) {
    const held = scopedStanding(standing, grant([allow(read, "work")]), NONE);
    expect(held).toMatchObject({ kind: "limited", id: SCOPE_GRANT_ID });
    expect(permit(held, "call", "notes.read", "work")).toMatchObject({ allowed: true });
    expect(permit(held, "call", "notes.read", "home")).toMatchObject({ allowed: false });
  }
});

test("a closed or switched-off standing is not opened by a policy", () => {
  const closed: Standing = { kind: "closed", id: grantId("g1"), reason: "gone" };
  expect(scopedStanding(closed, grant(["*"]), NONE)).toBe(closed);
  expect(scopedStanding({ kind: "off" }, grant(["*"]), NONE)).toEqual({ kind: "off" });
});

test("a policy mask does not grant an irreversible action", () => {
  const irreversible = { irreversible: (name: string) => name === "danger.go" };
  const standing = limited(["danger.go"]);
  expect(permit(scopedStanding(standing, grant(["danger.*"]), irreversible), "call", "danger.go", undefined, "irreversible")).toMatchObject({ allowed: false });
  expect(permit(scopedStanding(standing, grant(["danger.go"]), irreversible), "call", "danger.go", undefined, "irreversible")).toMatchObject({ allowed: true });
});

test("bindings: bound policies apply together, a declared principal with none is scoped and empty", async () => {
  const bindings = new ScopeBindings();
  expect(bindings.any).toBe(false);
  expect(bindings.of(session)).toBeUndefined();

  const first = bindings.bind(session, () => ["a.*"]);
  const second = bindings.bind(session, () => ["a.b"]);
  expect(bindings.any).toBe(true);
  const verdict = await resolveScope(bindings.of(session) ?? []);
  expect(verdict.kind === "scoped" && visibleRules(verdict.grant)).toEqual(["a.b"]);
  expect(bindings.of(principalOf("session", "other"))).toBeUndefined();

  first();
  first();
  expect(bindings.of(session)).toHaveLength(1);
  second();
  expect(bindings.of(session)).toBeUndefined();

  const lift = bindings.require(session);
  const again = bindings.require(session);
  expect(bindings.of(session)).toEqual([]);
  lift();
  lift();
  expect(bindings.of(session)).toEqual([]);
  again();
  expect(bindings.of(session)).toBeUndefined();
  expect(bindings.any).toBe(false);
  expect(() => bindings.bind(session, "x" as never)).toThrow();
});

test("visibleRules keeps @target and ask, and only the call rules", () => {
  expect(visibleRules(grant([allow(read, "work"), ask(read, "home"), "emit:x.y", "tool:Bash"]))).toEqual(["notes.read@work", { do: "notes.read@home", ask: true }]);
});
