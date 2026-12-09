/**
 * Rendering a zod schema as JSON Schema: the one conversion the descriptions, the tool catalogues
 * and the surfaces share.
 */

import { z } from "zod";

import { stableJson } from "./record.ts";
import type { JsonSchema } from "./types.ts";

const ADDRESS_KINDS = new Set(["agent", "session", "task", "owner", "client", "strategy"]);
const QUESTION_KINDS = new Set(["choice", "multi", "confirm", "text", "form", "permission"]);
const HOIST_MIN_BYTES = 220;
const encoder = new TextEncoder();

type SchemaObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is SchemaObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength;
}

/** Whether a `type` value is completely redundant alongside `const`. */
function isRedundantConstType(typeValue: unknown, constValue: unknown): boolean {
  if (typeof typeValue !== "string") return false;
  if (constValue === null) return typeValue === "null";
  if (Array.isArray(constValue)) return typeValue === "array";
  switch (typeof constValue) {
    case "string":
      return typeValue === "string";
    case "boolean":
      return typeValue === "boolean";
    case "number":
      return typeValue === "number" || (typeValue === "integer" && Number.isInteger(constValue));
    case "object":
      return typeValue === "object";
    default:
      return false;
  }
}

/** Whether `propertyNames` is purely `{ type: "string" }` with no extra constraints. */
function isTrivialStringPropertyNames(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && value["type"] === "string";
}

/** First pass: deep clone and strip redundant JSON Schema boilerplate without weakening constraints. */
function stripBoilerplate(value: unknown, isRoot: boolean, insideDefs: boolean): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripBoilerplate(item, false, insideDefs));
  }
  if (!isPlainObject(value)) return value;

  const out: SchemaObject = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "$schema") continue;
    if (isRoot && key === "$id") continue;
    if (key === "$defs") {
      if (isPlainObject(child)) {
        const defsOut: SchemaObject = {};
        for (const [defName, defSchema] of Object.entries(child)) {
          defsOut[defName] = stripBoilerplate(defSchema, false, true);
        }
        out[key] = defsOut;
      } else {
        out[key] = stripBoilerplate(child, false, true);
      }
      continue;
    }
    if (key === "propertyNames" && isTrivialStringPropertyNames(child)) continue;
    out[key] = stripBoilerplate(child, false, insideDefs);
  }

  if (Object.hasOwn(out, "const") && isRedundantConstType(out["type"], out["const"])) {
    delete out["type"];
  }
  if (
    out["type"] === "string" &&
    Array.isArray(out["enum"]) &&
    out["enum"].length > 0 &&
    out["enum"].every((item) => typeof item === "string")
  ) {
    delete out["type"];
  }

  return out;
}

/** Whether a subtree contains references or anchors that make hoisting unsafe or ambiguous. */
function hasUnsafeRefs(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasUnsafeRefs);
  if (!isPlainObject(value)) return false;
  if (
    Object.hasOwn(value, "$id") ||
    Object.hasOwn(value, "$anchor") ||
    Object.hasOwn(value, "$dynamicRef") ||
    Object.hasOwn(value, "$dynamicAnchor")
  ) {
    return true;
  }
  const ref = value["$ref"];
  if (typeof ref === "string" && !ref.startsWith("#/$defs/")) return true;
  return Object.values(value).some(hasUnsafeRefs);
}

/** Whether a node is an object/union subschema eligible for deduplication into `$defs`. */
function isHoistableNode(node: SchemaObject): boolean {
  if (Object.hasOwn(node, "$ref")) return false;
  if (hasUnsafeRefs(node)) return false;
  return (
    node["type"] === "object" ||
    Object.hasOwn(node, "properties") ||
    Array.isArray(node["anyOf"]) ||
    Array.isArray(node["oneOf"])
  );
}

/** Strip field-level annotations (`description`, `default`) to compare structural schema identity. */
function structuralBodyOf(node: SchemaObject): {
  readonly body: SchemaObject;
  readonly annotations: SchemaObject;
} {
  const body: SchemaObject = {};
  const annotations: SchemaObject = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "description" || key === "default") {
      annotations[key] = value;
    } else {
      body[key] = value;
    }
  }
  return { body, annotations };
}

/** Identify canonical tagged unions (`Address`, `QuestionSchema`) for readable `$defs` keys. */
function recognizeCanonicalName(body: SchemaObject): "Address" | "QuestionSchema" | undefined {
  const branches = Array.isArray(body["anyOf"])
    ? body["anyOf"]
    : Array.isArray(body["oneOf"])
      ? body["oneOf"]
      : undefined;
  if (branches === undefined || branches.length !== 6) return undefined;
  const kinds = new Set<string>();
  for (const branch of branches) {
    if (!isPlainObject(branch)) return undefined;
    const props = branch["properties"];
    if (!isPlainObject(props)) return undefined;
    const kindProp = props["kind"];
    if (!isPlainObject(kindProp) || typeof kindProp["const"] !== "string") return undefined;
    kinds.add(kindProp["const"]);
  }
  if (kinds.size === ADDRESS_KINDS.size && [...ADDRESS_KINDS].every((k) => kinds.has(k))) return "Address";
  if (kinds.size === QUESTION_KINDS.size && [...QUESTION_KINDS].every((k) => kinds.has(k))) return "QuestionSchema";
  return undefined;
}

/** Walk a schema tree (skipping root itself and root `$defs` keys) collecting hoistable candidates. */
function collectCandidates(
  value: unknown,
  isRoot: boolean,
  counts: Map<string, { body: SchemaObject; bytes: number; count: number }>,
): void {
  if (Array.isArray(value)) {
    for (const item of value) collectCandidates(item, false, counts);
    return;
  }
  if (!isPlainObject(value)) return;

  if (!isRoot && isHoistableNode(value)) {
    const { body } = structuralBodyOf(value);
    const key = stableJson(body);
    const bytes = utf8Bytes(key);
    if (bytes >= HOIST_MIN_BYTES) {
      const existing = counts.get(key);
      if (existing === undefined) {
        counts.set(key, { body, bytes, count: 1 });
      } else {
        existing.count += 1;
      }
    }
  }

  for (const [key, child] of Object.entries(value)) {
    if (isRoot && key === "$defs") continue;
    // Skip non-schema object maps like `enum` or `const`.
    if (key === "const" || key === "enum" || key === "default") continue;
    if (key === "properties" || key === "patternProperties" || key === "dependentSchemas") {
      if (isPlainObject(child)) {
        for (const propSchema of Object.values(child)) {
          collectCandidates(propSchema, false, counts);
        }
      }
      continue;
    }
    collectCandidates(child, false, counts);
  }
}

/** Replace all occurrences of `targetKey` with `{ $ref: "#/$defs/<defName>", ...annotations }`. */
function replaceFingerprint(
  value: unknown,
  isRoot: boolean,
  targetKey: string,
  refTarget: string,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => replaceFingerprint(item, false, targetKey, refTarget));
  }
  if (!isPlainObject(value)) return value;

  if (!isRoot && isHoistableNode(value)) {
    const { body, annotations } = structuralBodyOf(value);
    if (stableJson(body) === targetKey) {
      return { $ref: refTarget, ...annotations };
    }
  }

  const out: SchemaObject = {};
  for (const [key, child] of Object.entries(value)) {
    if (isRoot && key === "$defs") {
      out[key] = child;
      continue;
    }
    if (key === "const" || key === "enum" || key === "default") {
      out[key] = child;
      continue;
    }
    if (key === "properties" || key === "patternProperties" || key === "dependentSchemas") {
      if (isPlainObject(child)) {
        const mapped: SchemaObject = {};
        for (const [propName, propSchema] of Object.entries(child)) {
          mapped[propName] = replaceFingerprint(propSchema, false, targetKey, refTarget);
        }
        out[key] = mapped;
      } else {
        out[key] = child;
      }
      continue;
    }
    out[key] = replaceFingerprint(child, false, targetKey, refTarget);
  }
  return out;
}

/** Choose a non-colliding `$defs` name, reusing an identical existing definition when present. */
function allocateDefName(
  defs: SchemaObject,
  body: SchemaObject,
  fingerprint: string,
  sharedCounter: { next: number },
): string {
  for (const [existingName, existingSchema] of Object.entries(defs)) {
    if (isPlainObject(existingSchema) && stableJson(existingSchema) === fingerprint) {
      return existingName;
    }
  }
  const preferred = recognizeCanonicalName(body);
  if (preferred !== undefined && !Object.hasOwn(defs, preferred)) {
    return preferred;
  }
  for (;;) {
    const candidate = `Shared${String(sharedCounter.next)}`;
    sharedCounter.next += 1;
    if (!Object.hasOwn(defs, candidate)) return candidate;
  }
}

/**
 * Render a zod schema as JSON Schema. An action's input is what the caller writes and its
 * output is what the caller reads, so the two use the matching side of the schema.
 */
export function toJsonSchema(schema: z.ZodType, io: "input" | "output"): JsonSchema {
  return z.toJSONSchema(schema, { io, unrepresentable: "any" }) as JsonSchema;
}

/**
 * Compact a JSON Schema for MCP tool catalogs and human/agent reference output.
 *
 * Pure and non-mutating: strips `$schema`, root `$id`, redundant `type` beside `const` or string
 * `enum`, and trivial string `propertyNames`, and hoists repeated large subschemas (such as
 * `Address` and `QuestionSchema`) into root `$defs` while keeping all validation constraints intact.
 */
export function compactJsonSchema(schema: JsonSchema): JsonSchema {
  const stripped = stripBoilerplate(schema, true, false);
  if (!isPlainObject(stripped)) return stripped as JsonSchema;
  let root: SchemaObject = stripped;

  const existingDefs = isPlainObject(root["$defs"]) ? { ...root["$defs"] } : {};
  const addedDefs = new Set<string>();
  const sharedCounter = { next: 1 };

  for (;;) {
    const counts = new Map<string, { body: SchemaObject; bytes: number; count: number }>();
    collectCandidates(root, true, counts);
    // Also count repeated subschemas inside definitions we hoisted (e.g. QuestionOptionSchema inside QuestionSchema).
    for (const defName of addedDefs) {
      collectCandidates(existingDefs[defName], true, counts);
    }

    let best: { fingerprint: string; body: SchemaObject; bytes: number; count: number } | undefined;
    for (const [fingerprint, info] of counts) {
      if (info.count < 2) continue;
      if (
        best === undefined ||
        info.bytes > best.bytes ||
        (info.bytes === best.bytes && fingerprint < best.fingerprint)
      ) {
        best = { fingerprint, ...info };
      }
    }
    if (best === undefined) break;

    const defName = allocateDefName(existingDefs, best.body, best.fingerprint, sharedCounter);
    const refTarget = `#/$defs/${defName}`;
    const alreadyExisted = Object.hasOwn(existingDefs, defName);
    if (!alreadyExisted) {
      existingDefs[defName] = best.body;
      addedDefs.add(defName);
    }

    root = replaceFingerprint(root, true, best.fingerprint, refTarget) as SchemaObject;
    for (const otherDef of addedDefs) {
      if (otherDef === defName) continue;
      existingDefs[otherDef] = replaceFingerprint(existingDefs[otherDef], true, best.fingerprint, refTarget);
    }
  }

  if (Object.keys(existingDefs).length > 0) {
    root["$defs"] = existingDefs;
  }

  return root as JsonSchema;
}
