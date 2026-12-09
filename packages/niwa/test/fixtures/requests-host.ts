// The host program for the requests test of a kill: the executor asks, the work sleeps, the
// question is in the list of open requests, and an answer continues the work.
//
// The plugin declares Start, which wakes the handler, and Answered, which the handler writes
// once the answer has arrived. The home comes from argv[2]; the test imports this file for the
// record types and the binding, so the host only starts when the file is run directly.

import { createNiwa } from "@niwa-labs/host";
import { plugin } from "@niwa-labs/plugin";
import { record, owner } from "@niwa-labs/core";
import type { CallerBinding } from "@niwa-labs/plugin";
import {
  Deadline,
  RequestAnswered,
  RequestCancelledRecord,
  RequestCreated,
  RequestExpiredRecord,
  requestAsk,
  question,
  requests,
} from "@niwa-labs/requests";
import { z } from "zod";

import { opt } from "@niwa-labs/testing";

/** Wakes the handler. */
export const Start = record(
  "requests.start",
  z.object({ release: z.string(), deadline: Deadline.optional(), ownerOnly: z.boolean().optional() }),
  { open: true },
);

/** The work that continues once the answer has arrived. */
export const Answered = record(
  "requests.answered",
  z.object({ release: z.string(), branch: z.enum(["main", "next"]) }),
);

/** The work that ends because the request was cancelled or expired. */
export const Ended = record(
  "requests.ended",
  z.object({ release: z.string(), ended: z.enum(["cancelled", "expired"]) }),
);

export const ReleaseBranch = question("release.branch", {
  kind: "choice",
  title: "Which branch?",
  options: [opt("main"), opt("next")],
});

/** The label the owner's page connects with; the host adds the number of the connection. */
export const OWNER_CLIENT = "owner-ui";

/** The owner's client speaks as the owner; every other client speaks as itself. */
export const bind: CallerBinding = (caller) => {
  if (caller.kind !== "client") return undefined;
  return caller.id.startsWith(`${OWNER_CLIENT}#`) ? owner : { kind: "client", id: caller.id };
};

/**
 * The executor: asks which branch to release on, and reacts when the request settles.
 *
 * A request created on `Start` carries the `Start` record as its cause, so settlement events
 * (`RequestAnswered`, `RequestCancelledRecord`, `RequestExpiredRecord`) look up the originating
 * `Start` record from the journal even across host restarts.
 */
export function executor() {
  return plugin("requests-check", (api) => {
    api.declare(Start, Answered, Ended);
    api.on(Start, { concurrency: Number.POSITIVE_INFINITY }, async (data, ctx) => {
      const deadline = data.deadline;
      await ctx.call(requestAsk, {
        to: owner,
        ...(data.ownerOnly ? { answerPolicy: "owner-only" as const } : {}),
        ...ReleaseBranch,
        input: { ...ReleaseBranch.input, detail: data.release },
        ...(deadline === undefined ? {} : { deadline }),
      });
    });
    api.on(
      [RequestAnswered, RequestCancelledRecord, RequestExpiredRecord],
      { id: "settled", concurrency: Number.POSITIVE_INFINITY },
      async (event, ctx) => {
        const journal = api.journal?.();
        if (journal === undefined) return;
        const created = journal.find({ type: RequestCreated.name, field: "id", equals: event.data.id }).at(-1);
        if (created?.cause === undefined || created.cause === null) return;
        const start = journal.get(created.cause);
        if (start?.type !== Start.name) return;
        const { release } = Start.schema.parse(start.data);
        if (event.type === RequestAnswered.name) {
          const raw = event.data.answer as { ids?: string[] };
          await ctx.emit(Answered, {
            release,
            branch: Array.isArray(raw?.ids) && raw.ids[0] === "next" ? "next" : "main",
          });
          return;
        }
        await ctx.emit(Ended, {
          release,
          ended: event.type === RequestCancelledRecord.name ? "cancelled" : "expired",
        });
      },
    );
  });
}

if (import.meta.main) {
  const home = process.argv[2];
  if (home === undefined) {
    console.error("usage: bun requests-host.ts <home>");
    process.exit(2);
  }

  const niwa = createNiwa({ home });
  niwa.use(requests({ bind }));
  niwa.use(executor());
  await niwa.serve();

  process.on("SIGTERM", () => {
    void niwa.close().then(() => process.exit(0));
  });
}
