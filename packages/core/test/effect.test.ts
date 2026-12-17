// The class of an action's effect: declared with the action, checked when it is declared, and
// carried by the action itself.

import { expect, test } from "bun:test";
import { z } from "zod";

import { action, actionName, actionRef, isBlockingAction } from "../src/index.ts";

const base = {
  description: "Does a thing.",
  input: z.object({}),
  output: z.object({}),
  recovery: "repeat" as const,
  run: () => ({}),
};

test("an action carries the effect and the world it declares", () => {
  const merge = action("forge.pr.merge", { ...base, effect: "irreversible", world: "external", recovery: "do-not-repeat" });
  expect(merge.effect).toBe("irreversible");
  expect(merge.world).toBe("external");
  expect("idempotent" in merge).toBe(false);
  expect("destructive" in merge).toBe(false);
  const note = action("plan.set", { ...base, effect: "record", idempotent: true });
  expect(note.effect).toBe("record");
  expect("world" in note).toBe(false);
  expect(note.idempotent).toBe(true);
});

test("an action built from a reference declares its effect too", () => {
  const ref = actionRef("thing.read", { description: "Reads a thing.", input: z.object({}), output: z.object({}) });
  const read = action(ref, { recovery: "repeat", effect: "read", world: "niwa", run: () => ({}) });
  expect(read.effect).toBe("read");
  expect(read.world).toBe("niwa");
});

test("an action without an effect, or with an unknown one, is refused when it is declared", () => {
  expect(() => action("a.b", { ...base } as never)).toThrow('action "a.b": effect must be one of read, record, write, irreversible');
  expect(() => action("a.b", { ...base, effect: "delete" } as never)).toThrow("effect must be one of");
  expect(() => action("a.b", { ...base, effect: "read", world: "cloud" } as never)).toThrow('action "a.b": world must be one of niwa, local, external');
  expect(() => action("a.b", { ...base, effect: "read", idempotent: "yes" } as never)).toThrow("idempotent must be a boolean");
});

test("an irreversible action cannot say it destroys nothing", () => {
  expect(() => action("a.b", { ...base, effect: "irreversible", destructive: false })).toThrow("an irreversible action is destructive");
});

test("blocking flag is validated, inherited from actionRef, and recognized by isBlockingAction", () => {
  const waitRef = actionRef("demo.poll", {
    description: "Waits for work.",
    input: z.object({}),
    output: z.object({}),
    blocking: true,
  });
  expect(waitRef.blocking).toBe(true);
  const waitAction = action(waitRef, { recovery: "repeat", effect: "read", run: () => ({}) });
  expect(waitAction.blocking).toBe(true);
  expect(isBlockingAction(waitAction)).toBe(true);

  const nonBlockingWaitName = action("demo.wait", { ...base, effect: "read", blocking: false });
  expect(nonBlockingWaitName.blocking).toBe(false);
  expect(isBlockingAction(nonBlockingWaitName)).toBe(false);

  // Convention fallback for actions that omit `blocking`.
  expect(isBlockingAction({ name: actionName("swarm.wait") })).toBe(true);
  expect(isBlockingAction({ name: actionName("session.turn-wait") })).toBe(true);
  expect(isBlockingAction({ name: actionName("session.turn-wait-many") })).toBe(true);
  expect(isBlockingAction({ name: actionName("session.start") })).toBe(false);

  expect(() => action("a.b", { ...base, effect: "read", blocking: "yes" } as never)).toThrow("blocking must be a boolean");
  expect(() =>
    actionRef("a.c", { description: "Bad.", input: z.object({}), output: z.object({}), blocking: 1 as never }),
  ).toThrow("blocking must be a boolean");
});
