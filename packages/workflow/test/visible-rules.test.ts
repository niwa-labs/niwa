// What a session of a workflow sees is a list of rules as they are written: a name, `name@target`,
// or `{ do, ask: true }`. Each place that takes `visible` takes all of them, a rule that is not one is
// refused where it is written (never read as an empty list), and the same rule twice is one rule.

import { expect, test } from "bun:test";

import { AgentRequestFields } from "../src/language.ts";
import { VISIBLE_ACTIONS, buildAgentStartInput, sessionAgent } from "../src/agent.ts";
import type { AgentInput } from "../src/agent.ts";
import { visibleOf, visibleSpecs } from "../src/bridge.ts";
import { scriptTyping } from "../src/script-types.ts";

const RULES = ["notes.read@work", { do: "notes.clear@work", ask: true as const }];

test("visibleOf keeps @target and ask of every rule of a session start", () => {
  expect(visibleOf("session.start.claude", { visible: { actions: RULES } })).toEqual(RULES);
  expect(visibleOf("session.start", { visible: RULES })).toEqual(RULES);
  expect(visibleOf("session.resume", { visible: { actions: ["notes.*"] } })).toEqual(["notes.*"]);
  // Nothing is asked of a call that starts no session, and nothing of a session that names no rules.
  expect(visibleOf("notes.read", { visible: RULES })).toEqual([]);
  expect(visibleOf("session.start", {})).toEqual([]);
  expect(visibleOf("session.start", { visible: { disabledTools: ["x"] } })).toEqual([]);
});

test("the same rule twice is one, and the one that asks stands", () => {
  expect(visibleSpecs(["a.b", "a.b", "call:a.b"])).toEqual(["a.b"]);
  expect(visibleSpecs(["a.b@w", { do: "a.b@w", ask: true }, "a.b@w"])).toEqual([{ do: "a.b@w", ask: true }]);
  expect(visibleSpecs(["a.b@w", "a.b@h"])).toEqual(["a.b@w", "a.b@h"]);
  expect(visibleOf("session.start", { visible: { actions: ["x.y", { do: "x.y", ask: true }, "x.y"] } })).toEqual([{ do: "x.y", ask: true }]);
});

test("a rule that is not one is refused, never dropped", () => {
  expect(() => visibleOf("session.start.claude", { visible: [42] })).toThrow(/visible.*not a list of rules/);
  expect(() => visibleOf("session.start", { visible: { actions: [{ do: "a.b", ask: false }] } })).toThrow(/not a list of rules/);
  expect(() => visibleOf("session.start", { visible: { actions: [{ ask: true }] } })).toThrow(/not a list of rules/);
  expect(() => visibleOf("session.start", { visible: { actions: ["a.b@@c"] } })).toThrow(TypeError);
  expect(() => visibleOf("session.start", { visible: { actions: ["notes.read@work/*/x"] } })).toThrow(TypeError);
  expect(() => visibleOf("session.start", { visible: "notes.read" })).toThrow(/not a list of rules/);
  expect(() => visibleSpecs(["a.b", ""])).toThrow();
});

test("an agent request takes the full rule, and a profile", () => {
  expect(AgentRequestFields.safeParse({ visible: RULES, profile: "notebook" }).success).toBe(true);
  expect(AgentRequestFields.safeParse({ visible: [{ do: "a.b", ask: false }] }).success).toBe(false);
  expect(AgentRequestFields.safeParse({ visible: [7] }).success).toBe(false);
  expect(AgentRequestFields.safeParse({ profile: "" }).success).toBe(false);
});

test("the agent action takes the full rule and forwards it, with the profile, to session.start", () => {
  const agent = sessionAgent("claude");
  const given = agent.input.safeParse({ visible: [...RULES, "notes.read@work"], profile: "notebook" });
  expect(given.success).toBe(true);
  const parsed = given.data as AgentInput;
  const start = buildAgentStartInput("claude", parsed, undefined, {});
  expect(start.visible).toEqual({ actions: [...VISIBLE_ACTIONS, "notes.read@work", { do: "notes.clear@work", ask: true }], disabledTools: [] });
  expect((start as { profile?: string }).profile).toBe("notebook");

  expect(agent.input.safeParse({ visible: [{ do: "a.b", ask: false }] }).success).toBe(false);
  expect(agent.input.safeParse({ visible: [3] }).success).toBe(false);

  const bare = buildAgentStartInput("claude", agent.input.parse({}) as AgentInput, undefined, {});
  expect(bare.visible).toEqual({ actions: [...VISIBLE_ACTIONS], disabledTools: [] });
  expect("profile" in bare).toBe(false);
});

test("the types a script is given take the full rule and a profile", () => {
  const text = scriptTyping([], []).declarations;
  expect(text).toContain("type NiwaVisibleRule = string | { do: string; ask?: true }");
  expect(text).toContain("visible?: NiwaVisibleRule[]; profile?: string;");
});
