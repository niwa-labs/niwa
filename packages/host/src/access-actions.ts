/**
 * The actions of access: profiles, a grant changed or
 * closed, the switch, and the two that say what a subject may do and why a call was refused.
 *
 * What changes a grant or a profile is the owner's: the host itself and its handlers are too,
 * a client that is not the owner is not. Whether a subject may call these at all is its grant's
 * business, like any other action.
 */

import { z } from "zod";

import {
  accessMine,
  action,
  actionName,
  decodeCursor,
  DEFAULT_PAGE_LIMIT,
  DeniedError,
  encodeCursor,
  hashCursorFilter,
  match,
  newId,
  principalSchema,
  recordId,
  RuleSpecSchema,
  specsOf,
  ValidationError,
} from "@niwa-labs/core";
import type { Action, Caller, Principal } from "@niwa-labs/core";
import type { AccessControl } from "./access-control.ts";
import type { Doors } from "./doors.ts";

const PROFILE_SET = actionName("access.profile.set");
const PROFILE_GET = actionName("access.profile.get");
const GRANT_CHANGE = actionName("access.grant.change");
const GRANT_CLOSE = actionName("access.grant.close");
const SWITCH = actionName("access.switch");
const EXPLAIN = actionName("access.explain");
const MINE = accessMine;

const DEFAULT_DETAIL_LIMIT = 10;
const MAX_LIMIT = 100;
const MAX_CACHED_CLOSED_BATCHES = 64;

const Rules = z.array(RuleSpecSchema);

const GrantSummaryView = z.object({
  id: z.string(),
  principal: principalSchema,
  parent: z.object({ principal: principalSchema, grant: z.string() }).optional(),
  closed: z.string().optional(),
  ruleCount: z.number().int().nonnegative(),
  rules: Rules.optional(),
});

const OffsetCursorKey = z.number().int().nonnegative();
const NameCursorKey = z.string().min(1);
const ClosedBatchCursorKey = z.tuple([z.string().min(1), z.number().int().nonnegative()]);

function requireOwner(caller: Caller, what: string): void {
  if (caller.kind === "client" && caller.principal?.kind !== "owner") {
    throw new DeniedError(`only the owner ${what}`);
  }
}

function paginateArray<T>(
  all: readonly T[],
  opts: {
    readonly action: string;
    readonly filterHash?: string;
    readonly limit: number;
    readonly cursor?: string;
  },
): { readonly items: T[]; readonly nextCursor?: string; readonly hasMore?: true } {
  const offset =
    opts.cursor === undefined
      ? 0
      : decodeCursor(opts.cursor, {
          action: opts.action,
          filterHash: opts.filterHash,
          keySchema: OffsetCursorKey,
        }).key;
  const slice = all.slice(offset, offset + opts.limit + 1);
  const hasMore = slice.length > opts.limit;
  const items = hasMore ? slice.slice(0, opts.limit) : slice;
  if (!hasMore) return { items };
  return {
    items,
    hasMore: true,
    nextCursor: encodeCursor({
      a: opts.action,
      ...(opts.filterHash === undefined ? {} : { f: opts.filterHash }),
      k: offset + items.length,
    }),
  };
}

/** The actions, over the control that keeps the table. */
export function accessActions(control: AccessControl, doors: () => Doors): Action<any, any>[] {
  // Bounded cache of cascade-closed principal lists so follow-up cursor calls never repeat a mutation.
  const closedBatches = new Map<string, { readonly grant?: string; readonly closed: readonly Principal[] }>();

  const rememberClosedBatch = (grant: string | undefined, closed: readonly Principal[]): string => {
    if (closedBatches.size >= MAX_CACHED_CLOSED_BATCHES) {
      const oldest = closedBatches.keys().next().value;
      if (oldest !== undefined) closedBatches.delete(oldest);
    }
    const batchId = newId("acl");
    closedBatches.set(batchId, { ...(grant === undefined ? {} : { grant }), closed });
    return batchId;
  };

  const pageClosedBatch = (
    actionKey: string,
    batchId: string,
    grantValue: string | undefined,
    allClosed: readonly Principal[],
    offset: number,
    limit: number,
    includeClosed: boolean,
  ) => {
    if (!includeClosed) {
      return {
        ...(grantValue === undefined ? {} : { grant: grantValue }),
        closedCount: allClosed.length,
        closed: [] as Principal[],
      };
    }
    const slice = allClosed.slice(offset, offset + limit + 1);
    const hasMore = slice.length > limit;
    const closed = hasMore ? slice.slice(0, limit) : slice;
    return {
      ...(grantValue === undefined ? {} : { grant: grantValue }),
      closedCount: allClosed.length,
      closed,
      ...(hasMore
        ? {
            hasMore: true as const,
            nextCursor: encodeCursor({ a: actionKey, k: [batchId, offset + closed.length] }),
          }
        : {}),
    };
  };

  return [
    action(PROFILE_SET, {
      description:
        "Set grant rules on a named access profile for future sessions or runs (owner only).",
      input: z.object({
        name: z.string().min(1).describe('Profile name (e.g. "default", "rin", "wf:sub-...")'),
        rules: Rules.describe("Grant rule specs (allow strings or { do, ask })"),
        includeRules: z.boolean().optional().describe("Echo stored rules array in receipt"),
      }),
      output: z.object({
        name: z.string(),
        ruleCount: z.number().int().nonnegative(),
        seq: z.number().int().nonnegative(),
        rules: Rules.optional(),
      }),
      recovery: "repeat",
      effect: "record",
      world: "niwa",
      run: async (input, ctx) => {
        requireOwner(ctx.caller, "sets a profile");
        const { grant: checked, seq: committedSeq } = control.setProfileRecorded(
          ctx.caller,
          input.name,
          input.rules,
        );
        return {
          name: input.name,
          ruleCount: checked.rules.length,
          seq: committedSeq,
          ...(input.includeRules === true ? { rules: specsOf(checked) } : {}),
        };
      },
    }),
    action(PROFILE_GET, {
      description:
        "Read grant rules for a named access profile, or list profile names when name is omitted.",
      input: z.object({
        name: z.string().min(1).optional().describe("Profile name (omit to list profile names)"),
        prefix: z.string().min(1).optional().describe("Filter profile names by prefix when listing"),
        includeRules: z.boolean().optional().describe("Include rules when reading a named profile"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_LIMIT)
          .optional()
          .describe("Max profile names or rules (default 20, max 100)"),
        cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
      }),
      output: z.object({
        default: z.string().optional(),
        names: z.array(z.string()).optional(),
        name: z.string().optional(),
        set: z.boolean().optional(),
        ruleCount: z.number().int().nonnegative().optional(),
        rules: Rules.optional(),
        nextCursor: z.string().min(1).optional(),
        hasMore: z.literal(true).optional(),
      }),
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: async (input) => {
        const limit = input.limit ?? DEFAULT_PAGE_LIMIT;
        if (input.name !== undefined) {
          const found = control.profile(input.name);
          if (found === undefined) throw new TypeError(`there is no profile "${input.name}"`);
          const allRules = specsOf(found.rules);
          const includeRules = input.includeRules ?? true;
          if (!includeRules) {
            return { name: input.name, set: found.set, ruleCount: allRules.length };
          }
          const paged = paginateArray(allRules, {
            action: PROFILE_GET,
            filterHash: hashCursorFilter({ name: input.name }),
            limit,
            cursor: input.cursor,
          });
          return {
            name: input.name,
            set: found.set,
            ruleCount: allRules.length,
            rules: paged.items,
            ...(paged.nextCursor === undefined ? {} : { nextCursor: paged.nextCursor, hasMore: true as const }),
          };
        }

        const allNames = control.profileNames();
        const filtered =
          input.prefix === undefined ? allNames : allNames.filter((n) => n.startsWith(input.prefix!));
        const filterHash = hashCursorFilter({ prefix: input.prefix ?? null });
        const afterName =
          input.cursor === undefined
            ? undefined
            : decodeCursor(input.cursor, {
                action: PROFILE_GET,
                filterHash,
                keySchema: NameCursorKey,
              }).key;
        const remaining = afterName === undefined ? filtered : filtered.filter((n) => n > afterName);
        const slice = remaining.slice(0, limit + 1);
        const hasMore = slice.length > limit;
        const names = hasMore ? slice.slice(0, limit) : slice;
        const showDefault =
          input.cursor === undefined && input.prefix === undefined && allNames.includes("default");
        return {
          ...(showDefault ? { default: "default" } : {}),
          names,
          ...(hasMore
            ? {
                hasMore: true as const,
                nextCursor: encodeCursor({ a: PROFILE_GET, f: filterHash, k: names[names.length - 1]! }),
              }
            : {}),
        };
      },
    }),
    action(GRANT_CHANGE, {
      description:
        "Replace a principal's active grant rules, cascade-closing narrowed child grants (owner only).",
      input: z.object({
        principal: principalSchema.describe("Target principal ({ kind, id })"),
        rules: Rules.describe("Replacement grant rule specs"),
        includeClosed: z.boolean().optional().describe("Include page of cascade-closed child principals"),
        limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe("Max closed principals per page (default 10, max 100)"),
        cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
      }),
      output: z.object({
        grant: z.string().optional(),
        closedCount: z.number().int().nonnegative(),
        closed: z.array(principalSchema),
        nextCursor: z.string().min(1).optional(),
        hasMore: z.literal(true).optional(),
      }),
      recovery: "do-not-repeat",
      effect: "record",
      world: "niwa",
      run: async (input, ctx) => {
        requireOwner(ctx.caller, "changes a grant");
        const limit = input.limit ?? DEFAULT_DETAIL_LIMIT;
        const includeClosed = input.includeClosed ?? true;
        if (input.cursor !== undefined) {
          const [batchId, offset] = decodeCursor(input.cursor, {
            action: GRANT_CHANGE,
            keySchema: ClosedBatchCursorKey,
          }).key;
          const batch = closedBatches.get(batchId);
          if (batch === undefined) {
            throw new ValidationError(
              `the cursor is not valid for "${GRANT_CHANGE}": closed batch has expired`,
            );
          }
          return pageClosedBatch(GRANT_CHANGE, batchId, batch.grant, batch.closed, offset, limit, includeClosed);
        }
        const changed = control.change(ctx.caller, input.principal, input.rules);
        const batchId =
          includeClosed && changed.closed.length > limit
            ? rememberClosedBatch(changed.grant, changed.closed)
            : "";
        return pageClosedBatch(GRANT_CHANGE, batchId, changed.grant, changed.closed, 0, limit, includeClosed);
      },
    }),
    action(GRANT_CLOSE, {
      description:
        "Revoke a principal's grant and cascade-close living child grants (owner only).",
      input: z.object({
        principal: principalSchema.describe("Target principal ({ kind, id })"),
        reason: z.string().min(1).optional().describe("Audit reason for revoking the grant"),
        includeClosed: z.boolean().optional().describe("Include page of cascade-closed child principals"),
        limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe("Max closed principals per page (default 10, max 100)"),
        cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
      }),
      output: z.object({
        closedCount: z.number().int().nonnegative(),
        closed: z.array(principalSchema),
        nextCursor: z.string().min(1).optional(),
        hasMore: z.literal(true).optional(),
      }),
      recovery: "do-not-repeat",
      effect: "record",
      world: "niwa",
      run: async (input, ctx) => {
        requireOwner(ctx.caller, "closes a grant");
        const limit = input.limit ?? DEFAULT_DETAIL_LIMIT;
        const includeClosed = input.includeClosed ?? true;
        if (input.cursor !== undefined) {
          const [batchId, offset] = decodeCursor(input.cursor, {
            action: GRANT_CLOSE,
            keySchema: ClosedBatchCursorKey,
          }).key;
          const batch = closedBatches.get(batchId);
          if (batch === undefined) {
            throw new ValidationError(
              `the cursor is not valid for "${GRANT_CLOSE}": closed batch has expired`,
            );
          }
          return pageClosedBatch(GRANT_CLOSE, batchId, undefined, batch.closed, offset, limit, includeClosed);
        }
        const allClosed = control.close(ctx.caller, input.principal, input.reason ?? "closed by the owner");
        const batchId =
          includeClosed && allClosed.length > limit ? rememberClosedBatch(undefined, allClosed) : "";
        return pageClosedBatch(GRANT_CLOSE, batchId, undefined, allClosed, 0, limit, includeClosed);
      },
    }),
    action(SWITCH, {
      description:
        'Toggle the host emergency switch to block ("off") or restore ("on") non-owner calls (owner only).',
      input: z.object({
        all: z.enum(["on", "off"]).describe('Switch state ("off" blocks non-owner calls, "on" restores)'),
      }),
      output: z.object({ all: z.enum(["on", "off"]) }),
      recovery: "repeat",
      effect: "record",
      world: "niwa",
      run: async (input, ctx) => {
        requireOwner(ctx.caller, "moves the switch");
        control.setSwitch(ctx.caller, input.all);
        return { all: input.all };
      },
    }),
    action(MINE, {
      description:
        "Read the caller's principal, grant status, and active permission rules (default 20 rules; pass cursor or includeRules for all).",
      input: z.object({
        includeRules: z.boolean().optional().describe("Include active grant rule page"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_LIMIT)
          .optional()
          .describe("Max rules per page (default 20, max 100)"),
        cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
      }),
      output: z.object({
        principal: principalSchema.optional(),
        grant: z.string().optional(),
        unlimited: z.boolean(),
        closed: z.string().optional(),
        ruleCount: z.number().int().nonnegative(),
        rules: Rules.optional(),
        nextCursor: z.string().min(1).optional(),
        hasMore: z.literal(true).optional(),
      }),
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: async (input, ctx) => {
        const mine = control.mine(ctx.caller);
        const includeRules = input.includeRules ?? true;
        const limit = input.limit ?? DEFAULT_PAGE_LIMIT;
        const base = {
          ...(mine.principal === undefined ? {} : { principal: mine.principal }),
          ...(mine.grant === undefined ? {} : { grant: mine.grant }),
          unlimited: mine.unlimited,
          ...(mine.closed === undefined ? {} : { closed: mine.closed }),
          ruleCount: mine.rules.length,
        };
        if (!includeRules) return base;
        const paged = paginateArray(mine.rules, {
          action: MINE,
          filterHash: hashCursorFilter({ grant: mine.grant ?? null }),
          limit,
          cursor: input.cursor,
        });
        return {
          ...base,
          rules: paged.items,
          ...(paged.nextCursor === undefined ? {} : { nextCursor: paged.nextCursor, hasMore: true as const }),
        };
      },
    }),
    action(EXPLAIN, {
      description:
        "Explain why an access decision or record was allowed or denied, showing matched rule and grant chain. Pass sectionGrant or includeRules for ancestor rules.",
      input: z.object({
        record: z.string().min(1).describe("Decision record id from denial or target record id"),
        sectionGrant: z.string().min(1).optional().describe("Grant id from chain whose rules to inspect"),
        includeRules: z.boolean().optional().describe("Include full rules of inspected grant"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_LIMIT)
          .optional()
          .describe("Max rules or chain entries (default 10, max 100)"),
        cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
      }),
      output: z.object({
        outcome: z.enum(["allowed", "denied", "written"]),
        verb: z.string().optional(),
        name: z.string().optional(),
        target: z.string().optional(),
        rule: z.string().optional(),
        reason: z.string().optional(),
        missing: z.string().optional(),
        grant: GrantSummaryView.optional(),
        chain: z.array(GrantSummaryView).optional(),
        nextCursor: z.string().min(1).optional(),
        hasMore: z.literal(true).optional(),
      }),
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: async (input) => {
        const table = doors();
        const at = control.recordOf(recordId(input.record));
        if (at === undefined) throw new TypeError(`there is no record "${input.record}"`);
        const decision = control.decisionOf(at);
        const id = decision?.grant ?? (at.actor.kind === "client" ? at.actor.grant : undefined);
        if (decision === undefined && id === undefined) {
          throw new TypeError(`"${input.record}" is neither a decision nor a record written under a grant`);
        }
        const own = id === undefined ? undefined : table.grantById(id);
        // A record a subject wrote has no decision of its own: the rule is the one for its type now.
        const written = decision === undefined && own !== undefined ? match(own.grant, "emit", at.type) : undefined;
        const fullChain = id === undefined ? [] : table.chainOf(id).slice(1);
        const limit = input.limit ?? DEFAULT_DETAIL_LIMIT;
        const includeRules = input.includeRules ?? false;

        const base = {
          outcome: decision?.outcome ?? ("written" as const),
          ...(decision === undefined ? {} : { verb: decision.verb, name: decision.name }),
          ...(decision?.rule === undefined ? {} : { rule: decision.rule }),
          ...(written === undefined ? {} : { rule: `${written.verb}:${written.name}` }),
          ...(decision?.reason === undefined ? {} : { reason: decision.reason }),
          ...(decision?.missing === undefined ? {} : { missing: decision.missing }),
        };

        const summarizeGrant = (
          entry: NonNullable<ReturnType<typeof table.grantById>>,
          rules?: z.infer<typeof Rules>,
        ): z.infer<typeof GrantSummaryView> => ({
          id: entry.id,
          principal: entry.principal,
          ...(entry.parent === undefined ? {} : { parent: entry.parent }),
          ...(entry.closed === undefined ? {} : { closed: entry.closed }),
          ruleCount: entry.grant.rules.length,
          ...(rules === undefined ? {} : { rules }),
        });

        if (input.sectionGrant !== undefined) {
          const candidates = [...(own === undefined ? [] : [own]), ...fullChain];
          const chosen = candidates.find((entry) => entry.id === input.sectionGrant);
          if (chosen === undefined) {
            throw new ValidationError(
              `grant "${input.sectionGrant}" is not in the chain of record "${input.record}"`,
            );
          }
          const allRules = specsOf(chosen.grant);
          const paged = paginateArray(allRules, {
            action: EXPLAIN,
            filterHash: hashCursorFilter({ record: input.record, sectionGrant: input.sectionGrant }),
            limit,
            cursor: input.cursor,
          });
          return {
            ...base,
            grant: summarizeGrant(chosen, paged.items),
            ...(paged.nextCursor === undefined ? {} : { nextCursor: paged.nextCursor, hasMore: true as const }),
          };
        }

        if (includeRules && own !== undefined) {
          const allRules = specsOf(own.grant);
          const paged = paginateArray(allRules, {
            action: EXPLAIN,
            filterHash: hashCursorFilter({ record: input.record, includeRules: true }),
            limit,
            cursor: input.cursor,
          });
          const chainSummaries = fullChain.slice(0, limit).map((entry) => summarizeGrant(entry));
          return {
            ...base,
            grant: summarizeGrant(own, paged.items),
            ...(chainSummaries.length === 0 ? {} : { chain: chainSummaries }),
            ...(paged.nextCursor === undefined ? {} : { nextCursor: paged.nextCursor, hasMore: true as const }),
          };
        }

        const pagedChain = paginateArray(fullChain, {
          action: EXPLAIN,
          filterHash: hashCursorFilter({ record: input.record, includeRules: false }),
          limit,
          cursor: input.cursor,
        });
        const chainViews = pagedChain.items.map((entry) => summarizeGrant(entry));
        return {
          ...base,
          ...(own === undefined ? {} : { grant: summarizeGrant(own) }),
          ...(chainViews.length === 0 ? {} : { chain: chainViews }),
          ...(pagedChain.nextCursor === undefined
            ? {}
            : { nextCursor: pagedChain.nextCursor, hasMore: true as const }),
        };
      },
    }),
  ];
}
