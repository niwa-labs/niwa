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

/** niwa's description of itself, paged with full schemas for script checking and typing. */
const describeRef = actionRef("niwa.describe", {
  description: "What niwa is: its actions and its record types, with their schemas.",
  input: z.object({
    section: z.enum(["actions", "types"]).optional(),
    schemas: z.enum(["none", "input", "output", "both"]).optional(),
    includeInternal: z.boolean().optional(),
    includeGenerated: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().min(1).optional(),
  }),
  output: z.object({
    actions: z
      .array(
        z.object({
          name: z.string(),
          description: z.string(),
          recovery: z.enum(["repeat", "repeat-with-key", "do-not-repeat"]),
          effect: z.enum(["read", "record", "write", "irreversible"]),
          plugin: z.string().optional(),
          world: z.enum(["niwa", "local", "external"]).optional(),
          idempotent: z.boolean().optional(),
          destructive: z.boolean().optional(),
          internal: z.boolean().optional(),
          input: JsonSchemaValue.optional(),
          output: JsonSchemaValue.optional(),
        }),
      )
      .optional(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
    digest: z.string().optional(),
  }),
});

/** Paged `harness.list` request carrying `includeOptions: true` for script option-block typing. */
const harnessListRef = actionRef(String(harnessList.name), {
  description: harnessList.description,
  input: z.object({
    includeOptions: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().min(1).optional(),
  }),
  output: z.object({
    items: z.array(
      z.object({
        name: z.string(),
        block: z.custom<OptionsBlock>().optional(),
        options: JsonSchemaValue.optional(),
      }),
    ),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
    digest: z.string().optional(),
  }),
});

/**
 * The actions the caller may call, out of the ones the host serves: those a call rule of its grant
 * covers, for some target at least. An irreversible action is covered only by a rule that names it.
 * Internal actions (`internal: true`) are excluded from script callability unless explicitly enabled
 * (used only when checking built-in plugin workflows).
 */
export function callableBy(
  actions: readonly Pick<ActionDescription, "name" | "effect" | "internal">[],
  rights: Grant | "unlimited",
  options: { includeInternal?: boolean } = {},
): ActionName[] {
  const pool = options.includeInternal === true ? actions : actions.filter((action) => action.internal !== true);
  if (rights === "unlimited" || isOwnerGrant(rights)) return pool.map((action) => action.name);
  return pool
    .filter(({ name, effect }) =>
      rights.rules.some((held) => held.verb === "call" && matches(held.name, name) && (effect !== "irreversible" || String(held.name) === String(name))),
    )
    .map((action) => action.name);
}

/** The options block of each harness, by its name, with its schema, out of what `harness.list` answers: a harness with none is not in it. */
function blocksByHarness(items: ReadonlyArray<{ name: string; block?: OptionsBlock; options?: JsonSchema }>): Map<string, HarnessBlock> {
  return new Map(
    items.flatMap((one) => (one.block === undefined || one.options === undefined ? [] : [[one.name, { block: one.block, schema: one.options }] as const])),
  );
}

export interface CatalogueOptions {
  readonly includeInternal?: boolean;
  /** Schema parts to fetch from `niwa.describe` (default `"both"`). */
  readonly schemas?: "none" | "input" | "output" | "both";
  /** Whether to fetch harness option blocks via `harness.list` (default `true`). */
  readonly includeBlocks?: boolean;
}

/** Cheaply fetch the host catalog digest without loading any action schemas. */
export async function catalogueDigest(
  call: <I, O, In = I>(target: ActionTarget<I, O, In>, input: NoInfer<In>) => Promise<O>,
): Promise<string | undefined> {
  const described = await call(describeRef, {
    section: "actions",
    schemas: "none",
    limit: 1,
  });
  return described.digest;
}

/**
 * The actions of the host, the ones of them the caller may call, and the options block of each harness as the sessions
 * module binds it. A host with no sessions module binds no harness, so no harness takes a block.
 */
export async function catalogueWith(
  call: <I, O, In = I>(target: ActionTarget<I, O, In>, input: NoInfer<In>) => Promise<O>,
  held: Grant | "unlimited",
  options: CatalogueOptions = {},
): Promise<{
  actions: ActionDescription[];
  callable: ActionName[];
  rights: Grant | "unlimited";
  blocks: ReadonlyMap<string, HarnessBlock>;
  digest?: string;
}> {
  const schemasMode = options.schemas ?? "both";
  const includeBlocks = options.includeBlocks ?? true;
  const actions: ActionDescription[] = [];
  let cursor: string | undefined;
  let digest: string | undefined;
  for (;;) {
    const described = await call(describeRef, {
      section: "actions",
      schemas: schemasMode,
      includeInternal: true,
      includeGenerated: true,
      limit: 100,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (digest === undefined && described.digest !== undefined) digest = described.digest;
    for (const action of described.actions ?? []) {
      actions.push({
        name: actionName(action.name),
        description: action.description,
        recovery: action.recovery,
        effect: action.effect,
        ...(action.world === undefined ? {} : { world: action.world }),
        ...(action.idempotent === undefined ? {} : { idempotent: action.idempotent }),
        ...(action.destructive === undefined ? {} : { destructive: action.destructive }),
        ...(action.internal === true ? { internal: true } : {}),
        input: action.input ?? {},
        output: action.output ?? {},
      });
    }
    if (described.nextCursor === undefined) break;
    cursor = described.nextCursor;
  }

  let blocks = new Map<string, HarnessBlock>();
  if (includeBlocks && actions.some((action) => action.name === harnessList.name)) {
    const items: Array<{ name: string; block?: OptionsBlock; options?: JsonSchema }> = [];
    let harnessCursor: string | undefined;
    for (;;) {
      const page = await call(harnessListRef, {
        includeOptions: true,
        limit: 100,
        ...(harnessCursor === undefined ? {} : { cursor: harnessCursor }),
      });
      items.push(...page.items);
      if (page.nextCursor === undefined) break;
      harnessCursor = page.nextCursor;
    }
    blocks = blocksByHarness(items);
  }
  return {
    actions,
    callable: callableBy(actions, held, options),
    rights: held,
    blocks,
    ...(digest === undefined ? {} : { digest }),
  };
}

export async function catalogueFor(
  ctx: ActionContext,
  held: Grant | "unlimited",
  options: CatalogueOptions = {},
): Promise<{
  actions: ActionDescription[];
  callable: ActionName[];
  rights: Grant | "unlimited";
  blocks: ReadonlyMap<string, HarnessBlock>;
  digest?: string;
}> {
  return catalogueWith((target, input) => ctx.step(target, input), held, options);
}
