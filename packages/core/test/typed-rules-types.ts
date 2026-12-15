// Compile-time checks of the typed rule constructors. Not a bun test: `tsc` checks this file
// (it is in the root tsconfig), and a `@ts-expect-error` that stops being an error fails the check.

import { z } from "zod";

import { action, actionRef, allow, allowWildcard, ask, askWildcard } from "../src/index.ts";
import type { Action, ActionRef, RuleSpec } from "../src/index.ts";

const Area = z.enum(["work", "home"]);

/** A reference with a target: `target(input)` is typed by what it returns. */
export const read = actionRef("notes.read", {
  description: "Read a note.",
  input: z.object({ area: Area, id: z.string() }),
  output: z.object({ text: z.string() }),
  target: (input) => input.area,
});

/** A reference with no target. */
export const ping = actionRef("notes.ping", {
  description: "Ping.",
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});

/** A reference whose target is any text. */
export const open = actionRef("notes.open", {
  description: "Open a notebook by path.",
  input: z.object({ path: z.string() }),
  output: z.object({}),
  target: (input) => input.path,
});

// The target is the type `target(input)` returns.
export const typed: ActionRef<{ area: "work" | "home"; id: string }, { text: string }, { area: "work" | "home"; id: string }, "work" | "home"> = read;

// A reference with a target is still an `ActionRef<I, O, In>`, as every consumer of one expects.
export const asPlain: ActionRef<{ area: "work" | "home"; id: string }, { text: string }> = read;

// allow / ask: the target is optional, and typed.
export const rules: RuleSpec[] = [
  allow(read),
  allow(read, "work"),
  ask(read, "home"),
  allow(ping),
  ask(ping),
  allow(open, "some/path"),
  allowWildcard("notes.*"),
  askWildcard("notes.read@*"),
];

/** Never called: the calls below are checked, not run (several of them would throw). */
export function refused(): void {
  // @ts-expect-error a target of another type is refused
  allow(read, "office");

  // @ts-expect-error a target of another type is refused
  ask(read, "office");

  // @ts-expect-error a number is no target
  allow(read, 1);

  // @ts-expect-error an action with no target takes none
  allow(ping, "work");

  // @ts-expect-error an action with no target takes none
  ask(ping, "work");

  // @ts-expect-error a name is not a reference
  allow("notes.read");

  // @ts-expect-error an action's target is typed too
  allow(built, "office");

  // @ts-expect-error a reference that defines target cannot be given another in action(ref, spec)
  action(read, { recovery: "repeat", effect: "read", target: () => "work", run: () => ({ text: "" }) });
}

// An action built from a reference keeps the reference's target type...
export const built: Action<{ area: "work" | "home"; id: string }, { text: string }, { area: "work" | "home"; id: string }, "work" | "home"> = action(read, {
  recovery: "repeat",
  effect: "read",
  run: (input) => ({ text: `${input.area}/${input.id}` }),
});

// ...and can be named in a rule as the reference is.
export const builtRule: RuleSpec = allow(built, "work");

// A reference without a target may still be given one by the action, as before.
export const withTarget = action(ping, { recovery: "repeat", effect: "read", target: () => "x", run: () => ({ ok: true }) });
export const without = action(ping, { recovery: "repeat", effect: "read", run: () => ({ ok: true }) });

// A plain action declared by name is still an untargeted action.
export const byName = action("notes.byname", {
  description: "By name.",
  input: z.object({ area: z.string() }),
  output: z.object({}),
  recovery: "repeat",
  effect: "read",
  target: (input) => input.area,
  run: () => ({}),
});
