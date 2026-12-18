/**
 * The niwa side of every insert: the action "insert.report" and the records it writes.
 *
 * An insert runs inside a harness and cannot write to niwa's journal. It calls this action with
 * an insert event, and the host writes the record of that event. The contract is the same for
 * every harness kind: kinds differ in what they learn and how, not in what they say.
 *
 * A tool that asks for permission becomes a question for the owner: the owner is asked, and the
 * answer goes back to the side that asked. The request is made by its name, as a step of the
 * handler: this module does not import the requests module.
 */

import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import { OptionIdSchema, action, record, timestamp } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import type { ActionContext, Question, Timestamp } from "@niwa-labs/core";
import type { Plugin, PluginMigration } from "@niwa-labs/plugin";
import {
  QuestionName,
  RequestAnswered,
  RequestCancelledRecord,
  RequestExpiredRecord,
  requestAsk,
} from "@niwa-labs/requests/records";
import {
  CompactedEventSchema,
  INSERT_REPORT_ACTION,
  InsertEventSchema,
  NestedSpawnedEventSchema,
  OpenedByHandEventSchema,
  PermissionAskedEventSchema,
  SessionEndedEventSchema,
  SessionIdSchema,
} from "@niwa-labs/harness";
import type { InsertEvent, PermissionAnswer, PermissionAskedEvent, SessionId } from "@niwa-labs/harness";

import { PermissionIdSchema } from "./insert-routing.ts";
import type { PermissionRouter } from "./insert-routing.ts";
import { hydrateRequestAnswered } from "./hydrate.ts";

/** A nested session was spawned inside a session. */
export const NestedSpawned = record(
  "insert.nested-spawned",
  NestedSpawnedEventSchema.omit({ kind: true }),
);

/** The harness compacted the context of a session. */
export const Compacted = record("insert.compacted", CompactedEventSchema.omit({ kind: true }));

/** The owner opened a session by hand. */
export const OpenedByHand = record(
  "insert.opened-by-hand",
  OpenedByHandEventSchema.omit({ kind: true }),
);

/** A tool asks for permission. */
export const PermissionAsked = record(
  "insert.permission-asked",
  PermissionAskedEventSchema.omit({ kind: true }),
);

/** The harness ended a session. */
export const SessionEndedByHarness = record("insert.session-ended", SessionEndedEventSchema.omit({ kind: true }));

const INSERT_RECORDS = [NestedSpawned, Compacted, OpenedByHand, PermissionAsked, SessionEndedByHarness] as const;

/** What the action answers: the record that was written. */
export const InsertReportOutputSchema = z.object({
  reported: z.literal(true),
  record: z.string(),
});

export type InsertReportOutput = z.output<typeof InsertReportOutputSchema>;

/** The name of the question the owner is asked about a tool that wants to go on. */
export const PERMISSION_QUESTION = "insert.permission";

const insertPermissionPendingTable = sqliteTable("insert_permission_pending", {
  requestId: text("request_id").primaryKey(),
  eventJson: text("event_json").notNull(),
});

const INSERT_PERMISSION_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_insert_permission_pending",
    sql: `CREATE TABLE IF NOT EXISTS insert_permission_pending (
      request_id TEXT PRIMARY KEY,
      event_json TEXT NOT NULL
    );`,
  },
];

/** The ids of the options the owner picks from about a tool that asks for permission. */
const ALLOW = OptionIdSchema.parse("allow");
const DENY = OptionIdSchema.parse("deny");

/** The question about a tool that asks for permission: allow it or deny it. */
function permissionQuestion(event: PermissionAskedEvent): Question {
  return {
    kind: "permission",
    title: `${event.tool} asks for permission`,
    ...(event.detail === undefined ? {} : { detail: event.detail }),
    options: [
      { id: ALLOW, label: "Allow", flavor: "allow_once" },
      { id: DENY, label: "Deny", flavor: "reject_once" },
    ],
    subject: { tool: event.tool, kind: "tool", target: event.detail ?? "" },
  };
}

/** What the plugin needs to turn a permission question into a question for the owner. */
export interface InsertPluginOptions {
  /**
   * The routing that carries the answer back to the side that asked.
   *
   * Without it the plugin only reports: a question whose answer has nowhere to go is not asked.
   */
  readonly router?: PermissionRouter;
  /**
   * How long the owner may take to answer, in milliseconds.
   *
   * A question nobody answers in time ends as expired, and the side is told "deny" for it.
   * Without this the question waits for ever.
   */
  readonly permissionTimeoutMs?: number;
}

/** The plugin every harness kind with an insert uses. */
export function insertPlugin(options: InsertPluginOptions = {}): Plugin {
  const router = options.router;
  const timeoutMs = options.permissionTimeoutMs;
  return plugin("insert", (api) => {
    for (const type of INSERT_RECORDS) api.declare(type);

    api.action(
      action(INSERT_REPORT_ACTION, {
        description:
          "Report what a harness did inside itself: a nested session was spawned, the context was compacted, the owner opened a session by hand, a tool asks for permission, or a session ended.",
        input: InsertEventSchema,
        output: InsertReportOutputSchema,
        // The record is written under the id of the operation, so a report that was cut off
        // may be made again: the same record is found instead of a second one.
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        internal: true,
        run: async (event, ctx): Promise<InsertReportOutput> => {
          const written = await write(ctx, event);
          return { reported: true, record: written.id };
        },
      }),
    );

    // Without a routing there is nowhere to carry the answer, so the question stays a record.
    if (router === undefined) return;
    api.db.migrate(INSERT_PERMISSION_MIGRATIONS);

    // Restore pending permission questions on the router after a host restart.
    api.service(() => {
      if (api.db.open) {
        for (const row of api.db.client.select().from(insertPermissionPendingTable).all()) {
          const event = PermissionAskedEventSchema.parse(JSON.parse(row.eventJson));
          const side = router.sideOf(event.session);
          if (side !== undefined) router.ask(side, event);
        }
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
    const settlePermission = async (requestId: string, event: { readonly type: string; readonly data: unknown }): Promise<void> => {
      if (!api.db.open || settling.has(requestId)) return;
      settling.add(requestId);
      try {
        const row = api.db.client
          .select()
          .from(insertPermissionPendingTable)
          .where(eq(insertPermissionPendingTable.requestId, requestId))
          .get();
        if (row === undefined) return;
        const askedEvent = PermissionAskedEventSchema.parse(JSON.parse(row.eventJson));
        if (event.type === RequestAnswered.name) {
          const answered = hydrateRequestAnswered(
            event.data as z.output<typeof RequestAnswered.schema>,
            api.artifacts,
          );
          const carried: PermissionAnswer = {
            requestId: askedEvent.requestId,
            allow: "ids" in answered.answer && answered.answer.ids[0] === ALLOW,
          };
          await router.answer(askedEvent.session, carried);
        } else {
          const reason = event.type === RequestCancelledRecord.name ? "cancelled" : "expired";
          await router.answer(askedEvent.session, { requestId: askedEvent.requestId, allow: false, reason });
        }
        api.db.transaction((tx) => {
          tx.client.delete(insertPermissionPendingTable).where(eq(insertPermissionPendingTable.requestId, requestId)).run();
        });
      } finally {
        settling.delete(requestId);
      }
    };

    // Open a non-blocking owner request for each permission prompt; deliver the answer reactively.
    api.on(PermissionAsked, { concurrency: Number.POSITIVE_INFINITY }, async (data, ctx) => {
      const side = router.sideOf(data.session);
      if (side === undefined) return;
      const event: PermissionAskedEvent = { kind: "permission-asked", ...data };
      router.ask(side, event);
      const deadline: Timestamp | undefined = timeoutMs === undefined ? undefined : timestamp(ctx.now() + timeoutMs);
      const asked = await ctx.call(requestAsk, {
        to: { kind: "owner" },
        question: QuestionName.parse(PERMISSION_QUESTION),
        input: permissionQuestion(event),
        ...(deadline === undefined ? {} : { deadline }),
      });
      api.db.transaction((tx) => {
        tx.client
          .insert(insertPermissionPendingTable)
          .values({
            requestId: asked.id,
            eventJson: JSON.stringify(event),
          })
          .onConflictDoNothing()
          .run();
      });
      const already = terminalEventOf(asked.id);
      if (already !== undefined) {
        await settlePermission(asked.id, already);
      }
    });

    api.on(
      [RequestAnswered, RequestCancelledRecord, RequestExpiredRecord],
      { id: "permission-resolve", concurrency: Number.POSITIVE_INFINITY },
      async (event) => {
        await settlePermission(event.data.id, event);
      },
    );
  }, { version: "1" });
}

function write(ctx: ActionContext, event: InsertEvent) {
  switch (event.kind) {
    case "nested-spawned":
      return ctx.emit(NestedSpawned, withoutKind(event));
    case "compacted":
      return ctx.emit(Compacted, withoutKind(event));
    case "opened-by-hand":
      return ctx.emit(OpenedByHand, withoutKind(event));
    case "permission-asked":
      return ctx.emit(PermissionAsked, withoutKind(event));
    case "session-ended":
      return ctx.emit(SessionEndedByHarness, withoutKind(event));
  }
}

function withoutKind<E extends { kind: string }>(event: E): Omit<E, "kind"> {
  const { kind: _kind, ...data } = event;
  return data;
}
