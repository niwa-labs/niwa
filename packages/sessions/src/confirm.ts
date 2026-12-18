/**
 * The owner confirms a discovered harness.
 *
 * A finding proposes; a proposal is not an instance. The id and the machine are the
 * owner's to give, so the owner is asked: add this harness, and under what id and on what machine?
 * The answer "yes" writes the confirmation and registers the instance; the
 * answer "no" leaves the proposal as it is — a proposal nobody confirmed is not an instance.
 *
 * The question is a form in the common format (`Question`): the schema of the answer is its schema.
 * This module does not import the requests module, so the question is made by its name, as a
 * step of the handler. The requests module must be installed: a question asked by a name nobody
 * serves is a failed step.
 */

import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import { FormSchemaSchema, record, seq, stableJson, toJsonSchema } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import type { Question } from "@niwa-labs/core";
import type { Plugin, PluginMigration } from "@niwa-labs/plugin";
import {
  QuestionName,
  RequestAnswered,
  RequestCancelledRecord,
  RequestExpiredRecord,
  requestAsk,
} from "@niwa-labs/requests/records";
import {
  HarnessBinarySchema,
  HarnessIdSchema,
  HarnessKindSchema,
  HarnessProposalSchema,
  MachineIdSchema,
} from "@niwa-labs/harness";
import type {
  Harness,
  HarnessBinding,
  HarnessInstanceRegistry,
  HarnessKindRegistry,
  HarnessProposal,
  SideCapabilities,
} from "@niwa-labs/harness";

import { HarnessProposed } from "./discover.ts";
import { hydrateRequestAnswered } from "./hydrate.ts";

/** The name of the question the owner is asked about a discovered harness. */
export const HARNESS_CONFIRM_QUESTION = "harness.confirm";

const harnessConfirmPendingTable = sqliteTable("harness_confirm_pending", {
  requestId: text("request_id").primaryKey(),
  proposalJson: text("proposal_json").notNull(),
});

const HARNESS_CONFIRM_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_harness_confirm_pending",
    sql: `CREATE TABLE IF NOT EXISTS harness_confirm_pending (
      request_id    TEXT PRIMARY KEY,
      proposal_json TEXT NOT NULL
    );`,
  },
];

/** The fields the owner must give: an instance has an id and a machine. */
export const HARNESS_CONFIRM_FIELDS = ["id", "machine"] as const;

/** The answer of the owner: yes, with the fields the instance needs; or no. */
export const HarnessConfirmAnswerSchema = z.discriminatedUnion("answer", [
  z.object({
    answer: z.literal("yes"),
    id: HarnessIdSchema,
    machine: MachineIdSchema,
  }),
  z.object({ answer: z.literal("no") }),
]);
export type HarnessConfirmAnswer = z.output<typeof HarnessConfirmAnswerSchema>;

/** The installation the owner confirmed: an instance without its sides. */
const ConfirmedInstallationSchema = z.object({
  id: HarnessIdSchema,
  kind: HarnessKindSchema,
  machine: MachineIdSchema,
  binary: HarnessBinarySchema.optional(),
  home: z.string().min(1),
});

type ConfirmedInstallation = z.output<typeof ConfirmedInstallationSchema>;

/** The owner confirmed a discovered harness. */
export const HarnessConfirmed = record("harness.confirmed", ConfirmedInstallationSchema);

/** The fields the owner gives, as a form: the JSON Schema of the answer. */
const CONFIRM_FORM = FormSchemaSchema.parse(toJsonSchema(HarnessConfirmAnswerSchema, "input"));

/** The question about a discovered harness: a form the owner fills to say yes, or says no in. */
function confirmQuestion(proposal: HarnessProposal): Question {
  return {
    kind: "form",
    title: "add this harness?",
    detail: [`kind: ${proposal.kind}`, ...(proposal.binary === undefined ? [] : [`binary: ${proposal.binary}`]), `home: ${proposal.home}`].join("\n"),
    schema: CONFIRM_FORM,
  };
}

/** What the plugin needs to confirm a proposal. */
export interface HarnessConfirmOptions {
  /** Where the confirmed instances are put. */
  readonly registry: HarnessInstanceRegistry;
  /**
   * The sides of each kind, by kind name. The kind says which sides it has; this says what each
   * of them can do. A kind that is not named has no sides.
   */
  readonly sides?: Readonly<Record<string, SideCapabilities>>;
  /**
   * The kinds, when they are known: a confirmed installation is bound by its kind, and may claim no
   * more than the kind declares, so sides that would widen the declaration are refused instead of
   * registered.
   */
  readonly kinds?: HarnessKindRegistry;
}

/** The plugin that asks the owner about a proposal and registers what the owner confirms. */
export function harnessConfirm(options: HarnessConfirmOptions): Plugin {
  const registry = options.registry;
  const sides = options.sides ?? {};
  // With its kind known, a confirmed installation is bound by it: it gets its own sides, and claims no more than the kind declares.
  const bindingOf = (confirmed: ConfirmedInstallation): HarnessBinding => {
    const claimed = sides[String(confirmed.kind)] ?? {};
    const kind = options.kinds?.get(confirmed.kind);
    if (kind === undefined) return { instance: { ...confirmed, sides: claimed } };
    return kind.bind({ ...confirmed, sides: claimed });
  };
  return plugin("harness-confirm", (api) => {
    api.declare(HarnessConfirmed);
    api.db.migrate(HARNESS_CONFIRM_MIGRATIONS);

    // The registry is memory and the journal is the truth: what the owner confirmed before the
    // host stopped is put back when it serves again.
    api.service(() => {
      for (const written of api.journal?.()?.since(seq(0), [HarnessConfirmed.name]) ?? []) {
        register(registry, bindingOf(ConfirmedInstallationSchema.parse(written.data)));
      }
      return () => {};
    });

    const terminalEventOf = (requestId: string): { readonly type: string; readonly data: unknown } | undefined => {
      const reader = api.journal?.();
      if (reader === undefined) return undefined;
      for (const type of [RequestAnswered, RequestCancelledRecord, RequestExpiredRecord]) {
        const hit = reader.find({ type: type.name, field: "id", equals: requestId })[0];
        if (hit !== undefined) return { type: hit.type, data: hit.data };
      }
      return undefined;
    };

    const settling = new Set<string>();
    const settleConfirm = async (
      requestId: string,
      event: { readonly type: string; readonly data: unknown },
      ctx: Parameters<Parameters<typeof api.on>[2]>[1],
    ): Promise<void> => {
      if (!api.db.open || settling.has(requestId)) return;
      settling.add(requestId);
      try {
        const row = api.db.client
          .select()
          .from(harnessConfirmPendingTable)
          .where(eq(harnessConfirmPendingTable.requestId, requestId))
          .get();
        if (row === undefined) return;
        if (event.type === RequestAnswered.name) {
          const answered = hydrateRequestAnswered(
            event.data as z.output<typeof RequestAnswered.schema>,
            api.artifacts,
          );
          const parsed = "form" in answered.answer ? HarnessConfirmAnswerSchema.safeParse(answered.answer.form) : undefined;
          if (parsed?.success && parsed.data.answer !== "no") {
            const data = HarnessProposalSchema.parse(JSON.parse(row.proposalJson));
            const confirmed = {
              id: parsed.data.id,
              kind: data.kind,
              machine: parsed.data.machine,
              home: data.home,
              ...(data.binary === undefined ? {} : { binary: data.binary }),
            };
            const binding = bindingOf(confirmed);
            checkFree(registry, binding.instance);
            await ctx.emit(HarnessConfirmed, confirmed);
            register(registry, binding);
          }
        }
        api.db.transaction((tx) => {
          tx.client.delete(harnessConfirmPendingTable).where(eq(harnessConfirmPendingTable.requestId, requestId)).run();
        });
      } finally {
        settling.delete(requestId);
      }
    };

    api.on(HarnessProposed, { concurrency: Number.POSITIVE_INFINITY }, async (data, ctx) => {
      const asked = await ctx.call(requestAsk, {
        to: { kind: "owner" },
        question: QuestionName.parse(HARNESS_CONFIRM_QUESTION),
        input: confirmQuestion(data),
      });
      api.db.transaction((tx) => {
        tx.client
          .insert(harnessConfirmPendingTable)
          .values({ requestId: asked.id, proposalJson: JSON.stringify(data) })
          .onConflictDoNothing()
          .run();
      });
      const already = terminalEventOf(asked.id);
      if (already !== undefined) {
        await settleConfirm(asked.id, already, ctx);
      }
    });

    api.on(
      [RequestAnswered, RequestCancelledRecord, RequestExpiredRecord],
      { id: "harness-confirm-resolve", concurrency: Number.POSITIVE_INFINITY },
      async (event, ctx) => {
        await settleConfirm(event.data.id, event, ctx);
      },
    );
  }, { version: "1" });
}

/**
 * Put the confirmed instance into the registry.
 *
 * An id is taken once: a confirmation that is made again finds the instance that is already there
 * and changes nothing. A different instance under the same id is refused — the owner's id names
 * one installation, and two of them cannot both be it.
 */
function register(registry: HarnessInstanceRegistry, binding: HarnessBinding): void {
  if (checkFree(registry, binding.instance)) registry.register(binding);
}

/** True when the id is free; false when the very same instance is there; throws for another one. */
function checkFree(registry: HarnessInstanceRegistry, instance: Harness): boolean {
  const there = registry.get(instance.id);
  if (there === undefined) return true;
  if (stableJson(there) !== stableJson(instance)) {
    throw new Error(
      `harness instance "${instance.id}" is already registered and is not the one that was confirmed`,
    );
  }
  return false;
}
