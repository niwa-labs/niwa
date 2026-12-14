/**
 * Observation as actions: the ways to read what happened, declared by the core itself.
 *
 * Reading the journal is something the system does, so it is declared as an action like any
 * other. The surfaces generate their tools and their commands from the list of actions, so an
 * observation action is a tool and a command with no change to either surface — and a surface
 * that kept a list of reading tools of its own would be a second source for the same thing.
 *
 * The actions read and write nothing: they answer with what is committed now.
 */

import { z } from "zod";

import {
  actionName,
  DataFilterSchema,
  FieldChunkSchema,
  JsonSchemaValue,
  RecordFilterInput,
  TypeSelectorSchema,
} from "@niwa-labs/core";
import { callerSchema } from "./wire.ts";
import type { ActionName } from "@niwa-labs/core";

/** The action that reads the records of the journal. */
export const RECORDS_READ_ACTION: ActionName = actionName("niwa.records.read");

/** The action that searches the records of the journal as a person does. */
export const RECORDS_SEARCH_ACTION: ActionName = actionName("niwa.records.search");

/** The action that walks down from a record: what grew from it. */
export const TRACE_ACTION: ActionName = actionName("niwa.trace");

/** The action that walks up from a record: what it depends on. */
export const CAUSES_ACTION: ActionName = actionName("niwa.causes");

/** The action that says what niwa is: its actions and its record types. */
export const DESCRIBE_ACTION: ActionName = actionName("niwa.describe");

/** The action that says whether the host is up and what it holds. */
export const STATUS_ACTION: ActionName = actionName("niwa.host.status");

/** The action that stops the host. */
export const STOP_ACTION: ActionName = actionName("niwa.host.stop");

/** The action that lists the cockpit modules the plugins offer. */
export const CATALOG_ACTION: ActionName = actionName("niwa.cockpit.catalog");

/** What the host lists of a cockpit module: who offers it, where its source is, and the hash of its code. */
export const CockpitModuleListing = z.object({
  /** The id of the module. */
  id: z.string().min(1),
  /** The plugin that offers it, and the version of that plugin. */
  plugin: z.string().min(1),
  version: z.string().min(1),
  /** The module's entry file on the host's machine. */
  entry: z.string().min(1),
  /** The sha256 of the entry file and of every local file it imports, in hex. */
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  /** The stylesheets of the module, each with its own hash. */
  styles: z.array(z.object({ file: z.string().min(1), hash: z.string().regex(/^[0-9a-f]{64}$/) })),
});

export const CatalogOutput = z.object({ modules: z.array(CockpitModuleListing) });
export type CatalogAnswer = z.output<typeof CatalogOutput>;

/** What `niwa.host.status` accepts. */
export const StatusInput = z.strictObject({
  plugin: z.string().min(1).optional().describe("Filter to one installed plugin name"),
  detail: z.enum(["summary", "full"]).optional().describe("Include plugin versions and live summary counts"),
  limit: z.number().int().min(1).max(100).optional().describe("Max plugins returned (default 20, max 100)"),
  cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
});

/** What the host answers about itself: its process, its home, its journal and what each plugin holds. */
export const StatusOutput = z.object({
  pid: z.number().int(),
  home: z.string(),
  /** The position of the last record of the journal. */
  seq: z.number().int().nonnegative(),
  pluginCount: z.number().int().nonnegative().optional(),
  plugins: z.array(
    z.object({
      name: z.string(),
      version: z.string().optional(),
      /** What the plugin counts: runs by state, open requests, live sessions. */
      summary: z.record(z.string(), z.number()).optional(),
    }),
  ),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
});

/** What `niwa.describe` accepts. */
export const DescribeInput = z.strictObject({
  action: z.string().min(1).optional().describe("Exact single action name to inspect (empty actions if absent)"),
  plugin: z.string().min(1).optional().describe("Filter actions, types, and plugins to one plugin name"),
  parts: z
    .array(z.enum(["input", "output", "records"]))
    .optional()
    .describe('Schema parts to include ("input", "output", "records")'),
  names: z.array(z.string().min(1)).max(100).optional().describe("Exact action or record type names to inspect"),
  prefix: z.string().min(1).optional().describe('Name prefix filter (e.g. "workflow.")'),
  section: z
    .enum(["actions", "types"])
    .optional()
    .describe('Catalog section ("actions" or "types", default "actions")'),
  schemas: z
    .enum(["none", "input", "output", "both"])
    .optional()
    .describe('Schema detail ("none", "input", "output", or "both")'),
  includeInternal: z.boolean().optional().describe("Include internal handler and rule registrations"),
  includeGenerated: z.boolean().optional().describe("Include generated flow.* and session.start.* families"),
  limit: z.number().int().min(1).max(100).optional().describe("Max items per page (default 20, max 100)"),
  cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
});

/** What a read of the history asks for: a record query, and how much of what answers it. */
export const RecordsReadInput = z.strictObject({
  from: z.number().int().nonnegative().optional().describe("Read records strictly after this journal seq"),
  types: z.array(TypeSelectorSchema).optional().describe("Exact type names or prefix.* wildcards"),
  filter: DataFilterSchema.optional().describe("Exact equality map on dotted data paths"),
  stream: z.string().min(1).optional().describe("Filter by journal stream key"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe("Max records (default 20, max 200; conflicts with tail)"),
  tail: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe("Read last N matching records (conflicts with limit)"),
  waitMs: z.number().int().positive().optional().describe("Long-poll up to ms for matching commit"),
  id: z.string().min(1).optional().describe("Read one exact record by id"),
  includeData: z.boolean().optional().describe("Include full record data payload"),
  detail: z
    .enum(["summary", "record"])
    .optional()
    .describe('Pass "record" for full canonical StoredRecord fields'),
  cursor: z.string().min(1).max(2048).optional().describe("Backward pagination cursor for historical pages"),
  field: z.string().min(1).optional().describe("Field path inside data for chunked reading"),
  offsetBytes: z.number().int().nonnegative().optional().describe("UTF-8 byte offset for chunked field reading"),
  maxBytes: z.number().int().min(1024).max(65536).optional().describe("Max UTF-8 bytes per chunk (1024-65536)"),
});

/**
 * What a search of the history asks for: what a person looks for, not a record query. Type
 * patterns, an actor, a subject (a run with everything it grew into, a session, a request, a
 * task), a text in the data, a span of time or of positions.
 */
export const RecordsSearchInput = z.strictObject({
  from: z.number().int().nonnegative().optional().describe("Search records strictly after this journal seq"),
  stream: z.string().min(1).optional().describe("Filter by journal stream key"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe("Max records (default 20, max 200; conflicts with tail)"),
  tail: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe("Read last N matching records (conflicts with limit)"),
  filter: RecordFilterInput.optional().describe(
    "Record filter (types, actor, run/session/task, grep, time/seq bounds)",
  ),
  types: z.array(TypeSelectorSchema).optional().describe("Type names or prefix.* patterns intersected with filter"),
  waitMs: z.number().int().positive().optional().describe("Long-poll up to ms for matching commit"),
  includeNoise: z.boolean().optional().describe("Include high-frequency activity and step-intent records"),
  includeData: z.boolean().optional().describe("Include full record data payload"),
  detail: z
    .enum(["summary", "record"])
    .optional()
    .describe('Pass "record" for full canonical StoredRecord fields'),
  cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
});

/** What a walk from a record asks for (`niwa.trace` / `niwa.causes`). */
export const RecordWalkInput = z.strictObject({
  id: z.string().min(1).describe("Root or intermediate journal record id"),
  types: z.array(TypeSelectorSchema).optional().describe("Filter displayed nodes by record type patterns"),
  maxDepth: z.number().int().min(1).max(64).optional().describe("Max causal depth traversed (default 8, max 64)"),
  limit: z.number().int().min(1).max(200).optional().describe("Max nodes per page (default 20, max 200)"),
  includeData: z.boolean().optional().describe("Include full record data payload"),
  detail: z
    .enum(["summary", "record"])
    .optional()
    .describe('Pass "record" for full canonical StoredRecord fields'),
  cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
});

/** Compact record summary (or full canonical StoredRecord when `detail: "record"`). */
export const RecordSummaryOutput = z.object({
  id: z.string().min(1),
  seq: z.number().int().nonnegative(),
  stream: z.string().min(1),
  type: z.string().min(1),
  at: z.number().int().nonnegative(),
  schema: z.number().int().positive().optional(),
  cause: z.string().nullable().optional(),
  root: z.string().min(1).optional(),
  actor: callerSchema.optional(),
  preview: z.string().optional(),
  truncated: z.literal(true).optional(),
  totalBytes: z.number().int().nonnegative().optional(),
  readHint: z.string().optional(),
  data: z.unknown().optional(),
});

/** A list of records. */
export const RecordList = z.array(RecordSummaryOutput);

/** One record as an action answers with it: what a surface that only shows records reads. */
export type RecordAnswer = z.output<typeof RecordSummaryOutput>;

/** The records a read answers with, and the position to read after next time. */
export const RecordsOutput = z.object({
  records: RecordList,
  /** The position the read reached: the `from` of the next read, so none is missed and none read twice. */
  next: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
  chunk: FieldChunkSchema.optional(),
});

/** One traced record node with its causal depth. */
export const TracedRecordSummaryOutput = RecordSummaryOutput.extend({
  depth: z.number().int().nonnegative(),
});

/** One record of a trace as an action answers with it. */
export type TracedRecordAnswer = z.output<typeof TracedRecordSummaryOutput>;

/** Paged downstream trace output (`niwa.trace`). */
export const TracedRecordsOutput = z.object({
  nodes: z.array(TracedRecordSummaryOutput),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
  depthCapped: z.literal(true).optional(),
});
export type TracedRecordsAnswer = z.output<typeof TracedRecordsOutput>;

/** Paged upstream causes output (`niwa.causes`). */
export const CausesOutput = z.object({
  nodes: z.array(RecordSummaryOutput),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
  depthCapped: z.literal(true).optional(),
});
export type CausesAnswer = z.output<typeof CausesOutput>;

/**
 * What the description action answers with: compact by default (no schemas unless requested),
 * paginated, and carrying plugin summaries and hidden generated-family counts.
 */
export const DescriptionOutput = z.object({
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
  types: z
    .array(
      z.object({
        name: z.string(),
        version: z.number().int().positive(),
        provider: z.string().optional(),
        schema: JsonSchemaValue.optional(),
      }),
    )
    .optional(),
  generatedFamilies: z
    .array(
      z.object({
        prefix: z.enum(["flow.", "session.start."]),
        count: z.number().int().nonnegative(),
      }),
    )
    .optional(),
  plugins: z
    .array(
      z.object({
        name: z.string(),
        summary: z.string().optional(),
        skill: z.string().min(1).optional(),
      }),
    )
    .optional(),
  total: z.number().int().nonnegative().optional(),
  hasMore: z.literal(true).optional(),
  nextCursor: z.string().min(1).optional(),
  digest: z.string().min(1).optional(),
});

/** The description as an action answers with it: what a surface that only shows it reads. */
export type DescriptionAnswer = z.output<typeof DescriptionOutput>;
