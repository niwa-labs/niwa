/**
 * describe.ts — niwa's self-description, generated from the registered actions and record types.
 * There is no second list: a plugin that declares an action adds it to the description with no
 * change here.
 *
 * The schemas are rendered as JSON Schema from the same zod schemas the host validates with.
 * A member with no JSON Schema equivalent renders as "anything".
 */

import { createHash } from "node:crypto";

import type {
  Action,
  ActionDescription,
  Description,
  JsonSchema,
  PartialActionDescription,
  PartialDescription,
  PluginName,
  RecordDescription,
  RecordType,
} from "@niwa-labs/core";
import { toJsonSchema } from "@niwa-labs/core";

/** What the description is built from: the registered declarations, not the host. */
export interface Describable {
  actions: Iterable<Action<any, any>>;
  types: Iterable<RecordType<any>>;
}

/** Which action schemas to include when describing one action. */
export interface DescribeActionParts {
  readonly input: boolean;
  readonly output: boolean;
}

/** Explicit retrieval pointer emitted when `output` schemas are omitted by default. */
export const OUTPUT_SCHEMA_HINT =
  'Output schemas are omitted by default; pass includeOutputSchema: true (or schemas: "both") to include them.';

/** Options controlling whether `output` JSON Schemas are included in lean descriptions. */
export interface DescribeOutputOptions {
  /** Include action output JSON Schemas (default `false` in lean mode). */
  readonly includeOutputSchema?: boolean;
}

/** Lean description returned when output schemas are omitted by default. */
export interface LeanDescription extends PartialDescription {
  /** Explicit retrieval pointer emitted when output schemas are omitted. */
  readonly outputSchemaHint?: string;
}

/** Resolved schema inclusion flags for `niwa.describe` with lean output-schema defaults. */
export interface ResolvedDescribeSchemas {
  readonly mode: "none" | "input" | "output" | "both";
  readonly includeInput: boolean;
  readonly includeOutput: boolean;
  readonly outputSchemaHint?: string;
}

/**
 * Resolve schema detail flags for `niwa.describe`:
 * omits `output` schemas by default even on targeted action/names lookups unless
 * `includeOutputSchema: true` (or explicit `schemas`/`parts` requesting `"output"`).
 */
export function resolveDescribeSchemas(opts: {
  readonly schemas?: "none" | "input" | "output" | "both";
  readonly parts?: readonly ("input" | "output" | "records")[];
  readonly includeOutputSchema?: boolean;
  readonly hasExplicitTarget?: boolean;
}): ResolvedDescribeSchemas {
  const partsMode =
    opts.parts === undefined
      ? undefined
      : opts.parts.includes("input") && opts.parts.includes("output")
        ? ("both" as const)
        : opts.parts.includes("input")
          ? ("input" as const)
          : opts.parts.includes("output")
            ? ("output" as const)
            : ("none" as const);
  const defaultMode =
    opts.hasExplicitTarget === true
      ? opts.includeOutputSchema === true
        ? ("both" as const)
        : ("input" as const)
      : opts.includeOutputSchema === true
        ? ("output" as const)
        : ("none" as const);
  let mode = opts.schemas ?? partsMode ?? defaultMode;
  if (opts.includeOutputSchema === true) {
    if (mode === "input") mode = "both";
    else if (mode === "none") mode = "output";
  }
  const includeInput = mode === "input" || mode === "both";
  const includeOutput = mode === "output" || mode === "both";
  return {
    mode,
    includeInput,
    includeOutput,
    ...(includeInput && !includeOutput ? { outputSchemaHint: OUTPUT_SCHEMA_HINT } : {}),
  };
}

/** One action, as the description shows it. */
export function describeAction(action: Action<any, any>, plugin?: PluginName): ActionDescription;
export function describeAction(
  action: Action<any, any>,
  plugin: PluginName | undefined,
  parts: DescribeActionParts,
): PartialActionDescription;
export function describeAction(
  action: Action<any, any>,
  plugin?: PluginName,
  parts?: DescribeActionParts,
): ActionDescription | PartialActionDescription {
  const includeInput = parts === undefined ? true : parts.input;
  const includeOutput = parts === undefined ? true : parts.output;
  return {
    name: action.name,
    description: action.description,
    recovery: action.recovery,
    effect: action.effect,
    ...(action.world === undefined ? {} : { world: action.world }),
    ...(action.idempotent === undefined ? {} : { idempotent: action.idempotent }),
    ...(action.destructive === undefined ? {} : { destructive: action.destructive }),
    ...(action.internal === true ? { internal: true } : {}),
    ...(action.blocking === undefined ? {} : { blocking: action.blocking }),
    ...(plugin === undefined ? {} : { plugin }),
    ...(includeInput ? { input: toJsonSchema(action.input, "input") } : {}),
    ...(includeOutput ? { output: toJsonSchema(action.output, "output") } : {}),
  };
}

/** Assemble a single action description from pre-built optional schemas without calling `toJsonSchema`. */
export function buildActionDescription(
  action: Action<any, any>,
  plugin: PluginName | undefined,
  schemas: { readonly input?: JsonSchema; readonly output?: JsonSchema },
): PartialActionDescription {
  return {
    name: action.name,
    description: action.description,
    recovery: action.recovery,
    effect: action.effect,
    ...(action.world === undefined ? {} : { world: action.world }),
    ...(action.idempotent === undefined ? {} : { idempotent: action.idempotent }),
    ...(action.destructive === undefined ? {} : { destructive: action.destructive }),
    ...(action.internal === true ? { internal: true } : {}),
    ...(action.blocking === undefined ? {} : { blocking: action.blocking }),
    ...(plugin === undefined ? {} : { plugin }),
    ...(schemas.input === undefined ? {} : { input: schemas.input }),
    ...(schemas.output === undefined ? {} : { output: schemas.output }),
  };
}

/** One record type, as the description shows it. */
export function describeRecordType(type: RecordType<any>): RecordDescription {
  return {
    name: type.name,
    version: type.version,
    schema: toJsonSchema(type.schema, "input"),
  };
}

/** The actions and the record types, in the order they were declared. */
export function describe(source: Describable): Description;
export function describe(source: Describable, options: DescribeOutputOptions): LeanDescription;
export function describe(
  source: Describable,
  options?: DescribeOutputOptions,
): Description | LeanDescription {
  if (options !== undefined) return describeLean(source, options);
  return {
    actions: [...source.actions].map((entry) => describeAction(entry)),
    types: [...source.types].map(describeRecordType),
  };
}

/**
 * Lean description that omits `output` JSON Schemas by default unless
 * `includeOutputSchema: true` is passed, returning an explicit `outputSchemaHint`
 * retrieval pointer when output schemas are omitted.
 */
export function describeLean(
  source: Describable,
  options: DescribeOutputOptions = {},
): LeanDescription {
  const includeOutput = options.includeOutputSchema === true;
  const actions = [...source.actions].map((entry) =>
    describeAction(entry, undefined, { input: true, output: includeOutput }),
  );
  return {
    actions,
    types: [...source.types].map(describeRecordType),
    ...(includeOutput || actions.length === 0 ? {} : { outputSchemaHint: OUTPUT_SCHEMA_HINT }),
  };
}

const schemaFingerprints = new WeakMap<object, string>();

function safeScalar(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "bigint") return `${value.toString()}n`;
  if (value instanceof RegExp) return value.toString();
  if (Array.isArray(value)) return `[${value.map(safeScalar).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => typeof v !== "function" && typeof v !== "symbol")
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${safeScalar(v)}`).join(",")}}`;
  }
  return typeof value;
}

function fingerprintChecks(checks: unknown): string {
  if (!Array.isArray(checks) || checks.length === 0) return "";
  const parts: string[] = [];
  for (const check of checks) {
    if (check === null || typeof check !== "object") continue;
    const def = (check as { _zod?: { def?: Record<string, unknown> } })._zod?.def ?? (check as Record<string, unknown>);
    parts.push(safeScalar(def));
  }
  return parts.length === 0 ? "" : `[${parts.join(";")}]`;
}

function walkSchema(schema: unknown, seen: WeakSet<object>): { text: string; cyclic: boolean } {
  if (schema === null || typeof schema !== "object") return { text: safeScalar(schema), cyclic: false };
  const cached = schemaFingerprints.get(schema);
  if (cached !== undefined) return { text: cached, cyclic: false };
  if (seen.has(schema)) return { text: "cycle", cyclic: true };

  const def = (schema as { _zod?: { def?: Record<string, unknown> } })._zod?.def;
  if (def === undefined || typeof def !== "object") {
    return { text: "unknown", cyclic: false };
  }

  seen.add(schema);
  let cyclic = false;
  const sub = (child: unknown): string => {
    const res = walkSchema(child, seen);
    if (res.cyclic) cyclic = true;
    return res.text;
  };

  const type = String(def["type"] ?? "");
  let body: string;
  switch (type) {
    case "object": {
      const shape = def["shape"] as Record<string, unknown> | undefined;
      const keys = shape === undefined ? [] : Object.keys(shape).sort();
      const catchall = def["catchall"] === undefined ? "" : `;*:${sub(def["catchall"])}`;
      body = `object{${keys.map((k) => `${JSON.stringify(k)}:${sub(shape![k])}`).join(",")}${catchall}}`;
      break;
    }
    case "optional":
    case "nullable":
    case "readonly":
    case "catch":
    case "default":
    case "prefault":
      body = `${type}(${sub(def["innerType"])})`;
      break;
    case "array":
    case "set":
      body = `${type}(${sub(def["element"] ?? def["valueType"])})`;
      break;
    case "record":
    case "map":
      body = `${type}(${sub(def["keyType"])},${sub(def["valueType"])})`;
      break;
    case "tuple": {
      const items = Array.isArray(def["items"]) ? (def["items"] as unknown[]).map(sub).join(",") : "";
      const rest = def["rest"] === undefined || def["rest"] === null ? "" : `,...${sub(def["rest"])}`;
      body = `tuple(${items}${rest})`;
      break;
    }
    case "enum":
      body = `enum(${safeScalar(def["entries"])})`;
      break;
    case "literal":
      body = `literal(${safeScalar(def["values"])})`;
      break;
    case "union": {
      const disc = typeof def["discriminator"] === "string" ? `@${JSON.stringify(def["discriminator"])}:` : "";
      const options = Array.isArray(def["options"]) ? (def["options"] as unknown[]).map(sub).join("|") : "";
      body = `union(${disc}${options})`;
      break;
    }
    case "intersection":
      body = `intersection(${sub(def["left"])}&${sub(def["right"])})`;
      break;
    case "pipe":
      body = `pipe(${sub(def["in"])}=>${sub(def["out"])})`;
      break;
    case "lazy":
      body = "lazy";
      break;
    default:
      body = type;
      break;
  }

  const checks = fingerprintChecks(def["checks"]);
  const desc = (schema as { description?: unknown }).description;
  const descPart = typeof desc === "string" ? `#${JSON.stringify(desc)}` : "";
  const text = `${body}${checks}${descPart}`;
  seen.delete(schema);
  if (!cyclic) schemaFingerprints.set(schema, text);
  return { text, cyclic };
}

/**
 * Fast, deterministic structural fingerprint of a Zod schema.
 * Never calls `toJsonSchema` and never evaluates `z.lazy` getters, so targeted `describe()`
 * calls can compute a stable catalog digest without compiling unrequested JSON Schemas.
 */
export function fingerprintSchema(schema: unknown): string {
  return walkSchema(schema, new WeakSet<object>()).text;
}

/** Stable content fingerprint of one registered action (metadata + input/output schema shape). */
export function fingerprintAction(action: Action<any, any>, plugin?: PluginName): string {
  return JSON.stringify([
    action.name,
    plugin ?? null,
    action.description,
    action.recovery,
    action.effect,
    action.world ?? null,
    action.idempotent ?? null,
    action.destructive ?? null,
    action.internal === true,
    action.blocking ?? null,
    fingerprintSchema(action.input),
    fingerprintSchema(action.output),
  ]);
}

/** Stable content fingerprint of one declared record type. */
export function fingerprintRecordType(type: RecordType<any>, owner?: PluginName): string {
  return JSON.stringify([
    type.name,
    type.version,
    type.provider ?? null,
    owner ?? null,
    type.open === true,
    type.providerOnly ?? null,
    fingerprintSchema(type.schema),
  ]);
}

/** Hash canonical catalog parts into a 64-char SHA-256 hex digest. */
export function hashDigestParts(parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part);
    hash.update("\n");
  }
  return hash.digest("hex");
}
