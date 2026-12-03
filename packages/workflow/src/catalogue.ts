/**
 * The actions a script may use: what the host describes, narrowed to what the caller may call.
 *
 * `callableBy` is the one place that decides which actions a caller can call: the ones its grant
 * lets it call, an action it must ask for included. The check and the guide both ask it.
 */

import { z } from "zod";

import { JsonSchemaValue, actionName, actionRef } from "@niwa-labs/core";
import { isOwnerGrant, matches } from "@niwa-labs/core";
import type { ActionContext, ActionDescription, ActionName, ActionTarget, Grant, JsonSchema } from "@niwa-labs/core";
import type { OptionsBlock } from "@niwa-labs/harness";
import { harnessList } from "@niwa-labs/sessions/records";

import type { HarnessBlock } from "./script-types.ts";

/** niwa's description of itself, as far as a script needs it. */
const describeRef = actionRef("niwa.describe", {
  description: "What niwa is: its actions and its record types, with their schemas.",
  input: z.object({}),
  output: z.object({
    actions: z.array(
      z.object({
        name: z.string(),
        description: z.string(),
        recovery: z.enum(["repeat", "repeat-with-key", "do-not-repeat"]),
        effect: z.enum(["read", "record", "write", "irreversible"]),
        world: z.enum(["niwa", "local", "external"]).optional(),
        idempotent: z.boolean().optional(),
        destructive: z.boolean().optional(),
        input: JsonSchemaValue,
        output: JsonSchemaValue,
      }),
    ),
  }),
});

/**
 * The actions the caller may call, out of the ones the host serves: those a call rule of its grant
 * covers, for some target at least. An irreversible action is covered only by a rule that names it.
 */
export function callableBy(
  actions: readonly Pick<ActionDescription, "name" | "effect">[],
  rights: Grant | "unlimited",
): ActionName[] {
  if (rights === "unlimited" || isOwnerGrant(rights)) return actions.map((action) => action.name);
  return actions
    .filter(({ name, effect }) =>
      rights.rules.some((held) => held.verb === "call" && matches(held.name, name) && (effect !== "irreversible" || String(held.name) === String(name))),
    )
    .map((action) => action.name);
}

/** The options block of each harness, by its name, with its schema, out of what `harness.list` answers: a harness with none is not in it. */
function blocksByHarness(answer: { items: ReadonlyArray<{ name: string; block?: OptionsBlock; options?: JsonSchema }> }): Map<string, HarnessBlock> {
  return new Map(
    answer.items.flatMap((one) => (one.block === undefined || one.options === undefined ? [] : [[one.name, { block: one.block, schema: one.options }] as const])),
  );
}

/**
 * The actions of the host, the ones of them the caller may call, and the options block of each harness as the sessions
 * module binds it. A host with no sessions module binds no harness, so no harness takes a block.
 */
export async function catalogueWith(
  call: <I, O, In = I>(target: ActionTarget<I, O, In>, input: NoInfer<In>) => Promise<O>,
  held: Grant | "unlimited",
): Promise<{ actions: ActionDescription[]; callable: ActionName[]; rights: Grant | "unlimited"; blocks: ReadonlyMap<string, HarnessBlock> }> {
  const described = await call(describeRef, {});
  const actions = described.actions.map((action): ActionDescription => ({ ...action, name: actionName(action.name) }));
  const blocks = actions.some((action) => action.name === harnessList.name) ? blocksByHarness(await call(harnessList, {})) : new Map<string, HarnessBlock>();
  return { actions, callable: callableBy(actions, held), rights: held, blocks };
}

export async function catalogueFor(
  ctx: ActionContext,
  held: Grant | "unlimited",
): Promise<{ actions: ActionDescription[]; callable: ActionName[]; rights: Grant | "unlimited"; blocks: ReadonlyMap<string, HarnessBlock> }> {
  return catalogueWith((target, input) => ctx.step(target, input), held);
}
