/**
 * The plugin that finds the installed harnesses.
 *
 * The finding itself, `discover()`, is the harness module's: it looks at the machine and says what
 * it found. This is the niwa side of it: the record of a proposal, and the action
 * `harness.discover` that makes the finding and writes the proposals.
 */

import { createHash } from "node:crypto";

import { z } from "zod";

import { action, actionRef, decodeCursor, encodeCursor, hashCursorFilter, record, recordId, stableJson } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import type { Plugin } from "@niwa-labs/plugin";
import { HarnessMissingSchema, HarnessProposalSchema, discover } from "@niwa-labs/harness";
import type { DiscoverEnv, HarnessKindDefinition, HarnessProposal } from "@niwa-labs/harness";

/** An installation was found. The owner confirms it, and the instance it becomes is the owner's. */
export const HarnessProposed = record("harness.proposed", HarnessProposalSchema);

const DEFAULT_DISCOVER_LIMIT = 10;
const MAX_DISCOVER_LIMIT = 100;

const DiscoverCursorKeySchema = z.object({
  offset: z.number().int().nonnegative(),
});

/**
 * The id of the record of a proposal.
 */
export function proposalIdOf(proposal: HarnessProposal): string {
  const hash = createHash("sha256")
    .update(
      stableJson({
        kind: proposal.kind,
        path: proposal.binary?.path ?? "",
        version: proposal.binary?.version ?? "",
        home: proposal.home,
      }),
    )
    .digest("hex");
  return recordId(`prop_${hash.slice(0, 32)}`);
}

/** The name of the action the finding is called by. */
export const HARNESS_DISCOVER_ACTION = "harness.discover";

/** What the action answers: the installations that are there, and the kinds that are not. */
export const HarnessDiscoverOutputSchema = z.object({
  proposals: z.array(HarnessProposalSchema),
  missing: z.array(HarnessMissingSchema),
  hasMore: z.literal(true).optional(),
  nextCursor: z.string().min(1).optional(),
});
export type HarnessDiscoverOutput = z.output<typeof HarnessDiscoverOutputSchema>;

/** The finding, as a typed reference: what a caller imports to call `harness.discover`. */
export const harnessDiscover = actionRef(HARNESS_DISCOVER_ACTION, {
  description: "Scan the local machine for installed agent CLIs and propose harness bindings (default limit 10).",
  input: z.object({
    kinds: z.array(z.string().min(1)).optional().describe("Restrict scan to specific harness kinds"),
    limit: z.number().int().positive().max(MAX_DISCOVER_LIMIT).optional().describe("Max proposals/missing entries per page (default 10, max 100)"),
    cursor: z.string().min(1).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: HarnessDiscoverOutputSchema,
});

/** What the finding is given. */
export interface HarnessDiscoveryOptions {
  /** The kinds to look for. Each of them says how it is found. */
  readonly kinds: readonly HarnessKindDefinition[];
  /** The environment to look in. The environment of the process when it is absent. */
  readonly env?: DiscoverEnv;
}

/**
 * The plugin that finds the installed harnesses.
 */
export function harnessDiscovery(options: HarnessDiscoveryOptions): Plugin {
  const env = options.env ?? process.env;
  return plugin(
    "harness-discovery",
    (api) => {
      api.declare(HarnessProposed);

      api.action(
        action(harnessDiscover, {
          recovery: "repeat",
          effect: "read",
          world: "local",
          run: async (input): Promise<HarnessDiscoverOutput> => {
            const wanted = input.kinds;
            const normalizedKinds = wanted === undefined ? null : [...new Set(wanted)].sort();
            const filterHash = hashCursorFilter({ kinds: normalizedKinds });
            const offset =
              input.cursor === undefined
                ? 0
                : decodeCursor(input.cursor, {
                    action: HARNESS_DISCOVER_ACTION,
                    filterHash,
                    keySchema: DiscoverCursorKeySchema,
                  }).key.offset;
            const limit = input.limit ?? DEFAULT_DISCOVER_LIMIT;

            const kinds =
              wanted === undefined
                ? options.kinds
                : options.kinds.filter((kind) => wanted.includes(String(kind.kind)));
            const { proposals, missing } = await discover(kinds, env);
            for (const proposal of proposals) {
              await api.emit(HarnessProposed, proposal, { id: proposalIdOf(proposal) });
            }

            const combined = [
              ...proposals.map((item) => ({ kind: "proposal" as const, item })),
              ...missing.map((item) => ({ kind: "missing" as const, item })),
            ];
            const slice = combined.slice(offset, offset + limit);
            const hasMore = offset + limit < combined.length;
            const nextCursor = hasMore
              ? encodeCursor({ a: HARNESS_DISCOVER_ACTION, f: filterHash, k: { offset: offset + limit } })
              : undefined;

            const pageProposals: HarnessProposal[] = [];
            const pageMissing: Array<z.output<typeof HarnessMissingSchema>> = [];
            for (const entry of slice) {
              if (entry.kind === "proposal") pageProposals.push(entry.item);
              else pageMissing.push(entry.item);
            }

            return {
              proposals: pageProposals,
              missing: pageMissing,
              ...(hasMore ? { hasMore: true as const } : {}),
              ...(nextCursor === undefined ? {} : { nextCursor }),
            };
          },
        }),
      );
    },
    { summary: "Discover installed local agent harnesses" },
  );
}
