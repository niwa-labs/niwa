// A notebook whose reads and clears are held to a standing grant and a live policy at once.
//
// The standing grant is what the owner gave the session; the policy is computed for each request
// (a user switched a notebook off, a mode changed). Both must permit, the stored grant is never
// written, and a policy that cannot be computed denies.

import { afterEach, expect, test } from "bun:test";

import { CORE_TYPES, DeniedError, action, actionRef, allow, ask, grant, principalOf } from "@niwa-labs/core";
import type { AccessScope, AskQuestion, Principal, RuleSpec } from "@niwa-labs/core";
import { createNiwa } from "@niwa-labs/host";
import type { Host } from "@niwa-labs/host";
import { plugin } from "@niwa-labs/plugin";
import type { PluginApi } from "@niwa-labs/plugin";
import { tempHome } from "@niwa-labs/testing";
import { z } from "zod";

const Area = z.enum(["work", "home"]);

/** The area of a notebook is the target of a call: `notes.read@work`. */
const notesRead = actionRef("notes.read", {
  description: "Read a note from a notebook.",
  input: z.object({ area: Area, id: z.string() }),
  output: z.object({ text: z.string() }),
  target: (input) => input.area,
});

const notesClear = actionRef("notes.clear", {
  description: "Clear a notebook.",
  input: z.object({ area: Area }),
  output: z.object({ cleared: z.number() }),
  target: (input) => input.area,
});

const notes = new Map<string, Map<string, string>>();
const cleared: string[] = [];
const questions: AskQuestion[] = [];
let onAsk: () => void = () => {};
let api: PluginApi | undefined;

const notebook = plugin("notes", (setup) => {
  api = setup;
  setup.action(
    action(notesRead, {
      recovery: "repeat",
      effect: "read",
      run: (input) => ({ text: notes.get(input.area)?.get(input.id) ?? "" }),
    }),
  );
  setup.action(
    action(notesClear, {
      recovery: "do-not-repeat",
      effect: "write",
      run: (input) => {
        cleared.push(input.area);
        const count = notes.get(input.area)?.size ?? 0;
        notes.set(input.area, new Map());
        return { cleared: count };
      },
    }),
  );
  setup.asker(async (question) => {
    questions.push(question);
    onAsk();
    return "run";
  });
});

const session: Principal = principalOf("session", "notes-1");

let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  notes.clear();
  cleared.length = 0;
  questions.length = 0;
  onAsk = () => {};
});

/** A served host with the notebook, and a session that stands on `notes.*`. */
async function served(standing: readonly RuleSpec[] = ["notes.*"]): Promise<Host> {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  niwa.use(notebook);
  await niwa.serve();
  cleanup = async () => {
    await niwa.close();
    await home.cleanup();
  };
  niwa.issueToken(session, { grant: grant(standing) });
  notes.set("work", new Map([["a", "work note"]]));
  notes.set("home", new Map([["a", "home note"]]));
  return niwa;
}

/** The policy a user changes while the session runs. */
function live(initial: readonly RuleSpec[]): { rules: readonly RuleSpec[] | Error } & (() => readonly RuleSpec[]) {
  const fn = (() => {
    if (fn.rules instanceof Error) throw fn.rules;
    return fn.rules;
  }) as { rules: readonly RuleSpec[] | Error } & (() => readonly RuleSpec[]);
  fn.rules = initial;
  return fn;
}

const grantsWritten = async (niwa: Host): Promise<number> => (await niwa.records.read({ types: [CORE_TYPES.accessGranted] })).length;

const denied = async (promise: Promise<unknown>): Promise<DeniedError> => {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(DeniedError);
  return error as DeniedError;
};

test("notes.read@work is allowed, notes.clear@work asks, notes.read@home is denied", async () => {
  const niwa = await served();
  const policy = live([allow(notesRead, "work"), ask(notesClear, "work")]);
  const scope = niwa.scope(session, policy);

  expect(await scope.call(notesRead, { area: "work", id: "a" })).toEqual({ text: "work note" });
  expect(questions).toHaveLength(0);

  // The policy asks, so the owner is put the question, with the target of the call.
  expect(await scope.call(notesClear, { area: "work" })).toEqual({ cleared: 1 });
  expect(questions).toHaveLength(1);
  expect(questions[0]).toMatchObject({ name: "notes.clear", target: "work", rule: "call:notes.clear@work" });
  expect(cleared).toEqual(["work"]);

  // The standing grant covers `notes.*`, and the policy does not name the home notebook.
  const refused = await denied(scope.call(notesRead, { area: "home", id: "a" }));
  expect(refused.message).toContain("notes.read");
  await denied(scope.call(notesClear, { area: "home" }));
  expect(cleared).toEqual(["work"]);
});

test("visible() keeps @target and ask, and tools() lists the actions with at least one common target", async () => {
  const niwa = await served();
  const scope: AccessScope = niwa.scope(session, () => [allow(notesRead, "work"), ask(notesClear, "work")]);

  expect(await scope.visible()).toEqual(["notes.read@work", { do: "notes.clear@work", ask: true }]);

  const tools = await scope.tools();
  const names = tools.map((tool) => String(tool.name));
  expect(names).toContain("notes.read");
  expect(names).toContain("notes.clear");
  // `notes.read@work` keeps the tool listed; `notes.read@home` is still denied when it is called.
  expect(tools.find((tool) => tool.name === "notes.read")).toMatchObject({ tool: "notes_read", effect: "read", plugin: "notes" });
  expect(names.every((name) => !name.startsWith("access."))).toBe(true);
  await denied(scope.call(notesRead, { area: "home", id: "a" }));
});

test("a standing grant that is narrower than the policy still limits the scope", async () => {
  const niwa = await served([allow(notesRead, "work")]);
  const scope = niwa.scope(session, () => ["notes.*"]);

  expect(await scope.call(notesRead, { area: "work", id: "a" })).toEqual({ text: "work note" });
  await denied(scope.call(notesRead, { area: "home", id: "a" }));
  await denied(scope.call(notesClear, { area: "work" }));
  expect(await scope.visible()).toEqual(["notes.read@work"]);
  expect((await scope.tools()).map((tool) => String(tool.name))).toEqual(["notes.read"]);
});

test("a rule of the standing grant that asks is kept when the policy allows", async () => {
  const niwa = await served([ask(notesClear, "work"), allow(notesRead)]);
  const scope = niwa.scope(session, () => ["notes.*"]);

  expect(await scope.visible()).toContainEqual({ do: "notes.clear@work", ask: true });
  expect(await scope.call(notesClear, { area: "work" })).toEqual({ cleared: 1 });
  expect(questions).toHaveLength(1);
});

test("a policy that is revoked denies at once and leaves the standing grant as it was", async () => {
  const niwa = await served();
  const policy = live([allow(notesRead, "work")]);
  const scope = niwa.scope(session, policy);
  const before = await grantsWritten(niwa);

  expect(await scope.call(notesRead, { area: "work", id: "a" })).toEqual({ text: "work note" });

  policy.rules = [];
  await denied(scope.call(notesRead, { area: "work", id: "a" }));
  expect(await scope.visible()).toEqual([]);
  expect(await scope.tools()).toEqual([]);

  // Back again, with nobody having to give the session its grant back.
  policy.rules = [allow(notesRead, "work")];
  expect(await scope.call(notesRead, { area: "work", id: "a" })).toEqual({ text: "work note" });

  // The grant was never written: no record of access was added, and the owner's `notes.*` still covers home.
  expect(await grantsWritten(niwa)).toBe(before);
  const wide = niwa.scope(session, () => ["notes.*"]);
  expect(await wide.call(notesRead, { area: "home", id: "a" })).toEqual({ text: "home note" });
});

test("a policy that is revoked while the owner is asked denies the call", async () => {
  const niwa = await served();
  const policy = live([ask(notesClear, "work")]);
  const scope = niwa.scope(session, policy);
  onAsk = () => {
    policy.rules = [];
  };

  const refused = await denied(scope.call(notesClear, { area: "work" }));
  expect(refused.message).toContain("policy changed");
  expect(questions).toHaveLength(1);
  expect(cleared).toEqual([]);
});

test("a policy that throws, rejects or returns what is not a policy denies", async () => {
  const niwa = await served();
  const policy = live([allow(notesRead, "work")]);
  const scope = niwa.scope(session, policy);
  expect(await scope.call(notesRead, { area: "work", id: "a" })).toEqual({ text: "work note" });

  policy.rules = new Error("the policy store is down");
  const failed = await denied(scope.call(notesRead, { area: "work", id: "a" }));
  expect(failed.message).toContain("the policy store is down");
  await expect(scope.visible()).rejects.toBeInstanceOf(DeniedError);
  await expect(scope.tools()).rejects.toBeInstanceOf(DeniedError);

  await denied(niwa.scope(session, async () => Promise.reject(new Error("later"))).call(notesRead, { area: "work", id: "a" }));
  await denied(niwa.scope(session, (() => "notes.read") as never).call(notesRead, { area: "work", id: "a" }));
  await denied(niwa.scope(session, () => ["not a mask@@"]).call(notesRead, { area: "work", id: "a" }));
  expect(cleared).toEqual([]);
});

test("a principal bound to a policy cannot go around it with a direct call, and a missing binding denies", async () => {
  const niwa = await served();
  const policy = live([allow(notesRead, "work")]);
  const direct = <I, O>(target: Parameters<PluginApi["call"]>[0], input: unknown) =>
    api!.call(target as never, input as never, { as: session }) as Promise<O>;

  // Nothing bound: the standing grant alone decides.
  expect(await direct(notesRead, { area: "home", id: "a" })).toEqual({ text: "home note" });

  const release = niwa.bindScope(session, policy);
  expect(await direct(notesRead, { area: "work", id: "a" })).toEqual({ text: "work note" });
  await denied(direct(notesRead, { area: "home", id: "a" }));
  await denied(direct(notesClear, { area: "work" }));

  policy.rules = new Error("broken");
  await denied(direct(notesRead, { area: "work", id: "a" }));

  release();
  expect(await direct(notesRead, { area: "home", id: "a" })).toEqual({ text: "home note" });

  // Declared scoped with no binding: fail closed, until one is bound.
  const lift = niwa.requireScope(session);
  await denied(direct(notesRead, { area: "work", id: "a" }));
  const rebound = niwa.bindScope(session, () => [allow(notesRead, "work")]);
  expect(await direct(notesRead, { area: "work", id: "a" })).toEqual({ text: "work note" });
  rebound();
  await denied(direct(notesRead, { area: "work", id: "a" }));
  lift();
  expect(await direct(notesRead, { area: "home", id: "a" })).toEqual({ text: "home note" });
});

test("a plugin gets the same scope from its api", async () => {
  const niwa = await served();
  const scope = api!.scope(session, () => [allow(notesRead, "work")]);
  expect(await scope.call(notesRead, { area: "work", id: "a" })).toEqual({ text: "work note" });
  await denied(scope.call(notesRead, { area: "home", id: "a" }));
  expect(await scope.visible()).toEqual(["notes.read@work"]);
  expect(niwa).toBeDefined();
});
