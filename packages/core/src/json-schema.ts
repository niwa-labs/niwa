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
const DEFS_PREFIX = "#/$defs/";
const encoder = new TextEncoder();

type SchemaObject = Record<string, unknown>;

/**
 * JSON Schema keywords whose values are literal data or annotations rather than nested schemas.
 * Nothing inside these values may ever be stripped, inspected for `$ref`, or hoisted.
 */
const DATA_KEYWORDS = new Set([
  "const",
  "enum",
  "default",
  "examples",
  "example",
  "required",
  "dependentRequired",
  "type",
  "format",
  "title",
  "description",
  "$comment",
  "pattern",
  "contentEncoding",
  "contentMediaType",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minContains",
  "maxContains",
  "minProperties",
  "maxProperties",
  "readOnly",
  "writeOnly",
  "deprecated",
  "$ref",
  "$dynamicRef",
  "$anchor",
  "$dynamicAnchor",
  "$vocabulary",
]);

/** JSON Schema keywords whose value is a map `{ [userKey]: subschema }`. */
const SCHEMA_MAP_KEYWORDS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);

/** JSON Schema keywords whose value is a single subschema (object or boolean schema). */
const SUBSCHEMA_KEYWORDS = new Set([
  "additionalProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "additionalItems",
  "contains",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
  "contentSchema",
]);

/** JSON Schema keywords whose value is an array of subschemas. */
const SCHEMA_ARRAY_KEYWORDS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);

function isPlainObject(value: unknown): value is SchemaObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength;
}

/** Deep-clone literal JSON data without modifying any keys or values. */
function cloneData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneData);
  if (!isPlainObject(value)) return value;
  const out: SchemaObject = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = cloneData(v);
  }
  return out;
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

/**
 * Visit every direct child subschema of a JSON Schema node in schema position,
 * strictly skipping data positions (`const`, `enum`, `default`, `examples`, etc.)
 * and preserving user property names inside schema maps (`properties`, etc.).
 */
function forEachChildSubschema(
  node: SchemaObject,
  skipRootDefs: boolean,
  visit: (child: unknown) => void,
): void {
  for (const [key, child] of Object.entries(node)) {
    if (skipRootDefs && key === "$defs") continue;
    if (DATA_KEYWORDS.has(key)) continue;
    if (SCHEMA_MAP_KEYWORDS.has(key)) {
      if (isPlainObject(child)) {
        for (const member of Object.values(child)) visit(member);
      }
      continue;
    }
    if (key === "dependencies") {
      if (isPlainObject(child)) {
        for (const dep of Object.values(child)) {
          if (!Array.isArray(dep)) visit(dep);
        }
      }
      continue;
    }
    if (SCHEMA_ARRAY_KEYWORDS.has(key)) {
      if (Array.isArray(child)) {
        for (const item of child) visit(item);
      }
      continue;
    }
    if (key === "items") {
      if (Array.isArray(child)) {
        for (const item of child) visit(item);
      } else {
        visit(child);
      }
      continue;
    }
    if (SUBSCHEMA_KEYWORDS.has(key)) {
      visit(child);
    }
  }
}

/**
 * Transform direct child subschemas of a JSON Schema node in schema position while
 * leaving all data positions and user map keys intact.
 */
function mapChildSubschemas(
  node: SchemaObject,
  skipRootDefs: boolean,
  transform: (child: unknown, insideDefs: boolean) => unknown,
  insideDefs: boolean,
): SchemaObject {
  const out: SchemaObject = {};
  for (const [key, child] of Object.entries(node)) {
    if (skipRootDefs && key === "$defs") {
      out[key] = child;
      continue;
    }
    if (DATA_KEYWORDS.has(key)) {
      out[key] = cloneData(child);
      continue;
    }
    if (SCHEMA_MAP_KEYWORDS.has(key)) {
      if (isPlainObject(child)) {
        const mapped: SchemaObject = {};
        const childInDefs = insideDefs || key === "$defs" || key === "definitions";
        for (const [memberName, memberSchema] of Object.entries(child)) {
          mapped[memberName] = transform(memberSchema, childInDefs);
        }
        out[key] = mapped;
      } else {
        out[key] = cloneData(child);
      }
      continue;
    }
    if (key === "dependencies") {
      if (isPlainObject(child)) {
        const mapped: SchemaObject = {};
        for (const [depName, depVal] of Object.entries(child)) {
          mapped[depName] = Array.isArray(depVal) ? cloneData(depVal) : transform(depVal, insideDefs);
        }
        out[key] = mapped;
      } else {
        out[key] = cloneData(child);
      }
      continue;
    }
    if (SCHEMA_ARRAY_KEYWORDS.has(key)) {
      out[key] = Array.isArray(child) ? child.map((item) => transform(item, insideDefs)) : cloneData(child);
      continue;
    }
    if (key === "items") {
      if (Array.isArray(child)) {
        out[key] = child.map((item) => transform(item, insideDefs));
      } else if (isPlainObject(child)) {
        out[key] = transform(child, insideDefs);
      } else {
        out[key] = cloneData(child);
      }
      continue;
    }
    if (SUBSCHEMA_KEYWORDS.has(key)) {
      out[key] = isPlainObject(child) ? transform(child, insideDefs) : cloneData(child);
      continue;
    }
    // Unknown extension keyword (e.g. x-* metadata): preserve verbatim as data.
    out[key] = cloneData(child);
  }
  return out;
}

/**
 * First pass: deep clone and strip redundant JSON Schema boilerplate strictly in schema
 * keyword positions without ever corrupting data values (`const`, `enum`, `default`, `examples`)
 * or user property names inside `properties` / `patternProperties` / `$defs`.
 */
function stripBoilerplate(value: unknown, isRoot: boolean, insideDefs: boolean): unknown {
  if (!isPlainObject(value)) return cloneData(value);

  const filtered: SchemaObject = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "$schema") continue;
    if (isRoot && key === "$id") continue;
    if (key === "propertyNames" && isTrivialStringPropertyNames(child)) continue;
    filtered[key] = child;
  }

  const out = mapChildSubschemas(
    filtered,
    false,
    (child, childInDefs) => stripBoilerplate(child, false, childInDefs),
    insideDefs,
  );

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

/** Whether a schema subtree contains references or anchors that make hoisting unsafe or ambiguous. */
function hasUnsafeRefs(value: unknown): boolean {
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
  if (typeof ref === "string" && !ref.startsWith(DEFS_PREFIX)) return true;
  let unsafe = false;
  forEachChildSubschema(value, false, (child) => {
    if (!unsafe && hasUnsafeRefs(child)) unsafe = true;
  });
  return unsafe;
}

/** Collect all `#/$defs/<name>` target names referenced in schema positions of `value`. */
function collectDefRefs(value: unknown, out: Set<string>): void {
  if (!isPlainObject(value)) return;
  const ref = value["$ref"];
  if (typeof ref === "string" && ref.startsWith(DEFS_PREFIX)) {
    out.add(ref.slice(DEFS_PREFIX.length));
  }
  forEachChildSubschema(value, false, (child) => collectDefRefs(child, out));
}

/** Rewrite `#/$defs/<oldName>` -> `#/$defs/<newName>` strictly in schema positions. */
function rewriteDefRef(value: unknown, fromName: string, toName: string, skipRootDefs: boolean): unknown {
  if (!isPlainObject(value)) return cloneData(value);
  const out = mapChildSubschemas(
    value,
    skipRootDefs,
    (child) => rewriteDefRef(child, fromName, toName, false),
    false,
  );
  if (out["$ref"] === `${DEFS_PREFIX}${fromName}`) {
    out["$ref"] = `${DEFS_PREFIX}${toName}`;
  }
  return out;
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

  forEachChildSubschema(value, isRoot, (child) => collectCandidates(child, false, counts));
}

/** Replace all occurrences of `targetKey` with `{ $ref: "#/$defs/<defName>", ...annotations }`. */
function replaceFingerprint(
  value: unknown,
  isRoot: boolean,
  targetKey: string,
  refTarget: string,
): unknown {
  if (!isPlainObject(value)) return cloneData(value);

  if (!isRoot && isHoistableNode(value)) {
    const { body, annotations } = structuralBodyOf(value);
    if (stableJson(body) === targetKey) {
      return { $ref: refTarget, ...(cloneData(annotations) as SchemaObject) };
    }
  }

  return mapChildSubschemas(
    value,
    isRoot,
    (child) => replaceFingerprint(child, false, targetKey, refTarget),
    false,
  );
}

/** Choose a non-colliding `$defs` name, reusing an identical existing definition when present. */
function allocateDefName(
  defs: SchemaObject,
  body: SchemaObject,
  fingerprint: string,
  sharedCounter: { next: number },
  reserved?: ReadonlySet<string>,
  hintName?: string,
): string {
  for (const [existingName, existingSchema] of Object.entries(defs)) {
    if (isPlainObject(existingSchema) && stableJson(existingSchema) === fingerprint) {
      return existingName;
    }
  }
  const preferred = recognizeCanonicalName(body) ?? hintName;
  if (preferred !== undefined && !Object.hasOwn(defs, preferred) && !(reserved?.has(preferred) ?? false)) {
    return preferred;
  }
  for (;;) {
    const candidate = `Shared${String(sharedCounter.next)}`;
    sharedCounter.next += 1;
    if (!Object.hasOwn(defs, candidate) && !(reserved?.has(candidate) ?? false)) return candidate;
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
 * `enum`, and trivial string `propertyNames` strictly in JSON Schema keyword positions, and hoists
 * repeated large subschemas (such as `Address` and `QuestionSchema`) into root `$defs` while
 * keeping all validation constraints, user property names, and literal data intact.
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
    const refTarget = `${DEFS_PREFIX}${defName}`;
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

/** Result of lifting repeated definitions across a batch of JSON Schemas. */
export interface DeduplicatedSchemaBatch {
  readonly schemas: JsonSchema[];
  readonly defs?: Record<string, JsonSchema>;
}

const SELF_DEF_SENTINEL = "__SELF__";

/** Canonicalize a definition body by replacing self-references `#/$defs/<selfName>` with a stable sentinel. */
function canonicalDefBody(body: SchemaObject, selfName?: string): SchemaObject {
  if (selfName === undefined) return body;
  const refs = new Set<string>();
  collectDefRefs(body, refs);
  if (!refs.has(selfName)) return body;
  return rewriteDefRef(body, selfName, SELF_DEF_SENTINEL, false) as SchemaObject;
}

/**
 * Deduplicate shared `$defs` and repeated large subschemas across a batch of tool schemas.
 *
 * Pure and non-mutating: any definition (from per-tool `$defs`, including self-recursive defs,
 * or inline hoistable subschema) shared by two or more schemas in the batch is lifted once into
 * the returned top-level `defs` map with collision-free names and rewritten `#/$defs/<name>`
 * references. Single-tool definitions remain local so individual schemas stay self-contained
 * when nothing is shared.
 */
export function deduplicateSchemaDefs(schemas: readonly JsonSchema[]): DeduplicatedSchemaBatch {
  if (schemas.length < 2) {
    return { schemas: schemas.map((s) => cloneData(s) as JsonSchema) };
  }

  const working: SchemaObject[] = schemas.map((s) =>
    isPlainObject(s) ? (cloneData(s) as SchemaObject) : {},
  );
  const sharedDefs: SchemaObject = {};
  const sharedCounter = { next: 1 };

  for (;;) {
    const candidates = new Map<
      string,
      {
        body: SchemaObject;
        bytes: number;
        hintName?: string;
        tools: Set<number>;
      }
    >();

    const recordCandidate = (
      toolIndex: number,
      body: SchemaObject,
      fingerprint: string,
      bytes: number,
      hintName?: string,
    ): void => {
      const existing = candidates.get(fingerprint);
      if (existing === undefined) {
        candidates.set(fingerprint, {
          body,
          bytes,
          ...(hintName === undefined ? {} : { hintName }),
          tools: new Set([toolIndex]),
        });
      } else {
        existing.tools.add(toolIndex);
        if (existing.hintName === undefined && hintName !== undefined) {
          existing.hintName = hintName;
        }
      }
    };

    const refsAllShared = (body: SchemaObject, selfName?: string): boolean => {
      if (hasUnsafeRefs(body)) return false;
      const refs = new Set<string>();
      collectDefRefs(body, refs);
      for (const refName of refs) {
        if (refName === selfName) continue;
        if (!Object.hasOwn(sharedDefs, refName)) return false;
      }
      return true;
    };

    for (let i = 0; i < working.length; i += 1) {
      const schema = working[i]!;
      // 1. Inspect local $defs entries whose own references are self-references or already in sharedDefs.
      const localDefs = schema["$defs"];
      if (isPlainObject(localDefs)) {
        for (const [defName, defBody] of Object.entries(localDefs)) {
          if (!isPlainObject(defBody)) continue;
          if (!refsAllShared(defBody, defName)) continue;
          const canonBody = canonicalDefBody(defBody, defName);
          const fp = stableJson(canonBody);
          const bytes = utf8Bytes(fp);
          recordCandidate(i, canonBody, fp, bytes, defName);
        }
      }
      // 2. Inspect inline hoistable subschemas (including ones that only appeared once per tool).
      const inlineCounts = new Map<string, { body: SchemaObject; bytes: number; count: number }>();
      collectCandidates(schema, true, inlineCounts);
      for (const [fp, info] of inlineCounts) {
        if (!refsAllShared(info.body)) continue;
        recordCandidate(i, info.body, fp, info.bytes);
      }
    }

    let best:
      | { fingerprint: string; body: SchemaObject; bytes: number; hintName?: string; tools: Set<number> }
      | undefined;
    for (const [fingerprint, info] of candidates) {
      if (info.tools.size < 2) continue;
      if (
        best === undefined ||
        info.bytes > best.bytes ||
        (info.bytes === best.bytes && fingerprint < best.fingerprint)
      ) {
        best = { fingerprint, ...info };
      }
    }
    if (best === undefined) break;

    // Reserve names currently used for DIFFERENT bodies in any tool's local `$defs`.
    const reserved = new Set<string>();
    for (const schema of working) {
      const localDefs = schema["$defs"];
      if (!isPlainObject(localDefs)) continue;
      for (const [localName, localBody] of Object.entries(localDefs)) {
        if (!isPlainObject(localBody) || stableJson(canonicalDefBody(localBody, localName)) !== best.fingerprint) {
          reserved.add(localName);
        }
      }
    }

    const defName = allocateDefName(sharedDefs, best.body, best.fingerprint, sharedCounter, reserved, best.hintName);
    const refTarget = `${DEFS_PREFIX}${defName}`;
    sharedDefs[defName] = rewriteDefRef(best.body, SELF_DEF_SENTINEL, defName, false) as SchemaObject;

    for (let i = 0; i < working.length; i += 1) {
      let schema = working[i]!;
      const localDefs = schema["$defs"];
      if (isPlainObject(localDefs)) {
        const matchedNames: string[] = [];
        for (const [localName, localBody] of Object.entries(localDefs)) {
          if (isPlainObject(localBody) && stableJson(canonicalDefBody(localBody, localName)) === best.fingerprint) {
            matchedNames.push(localName);
          }
        }
        if (matchedNames.length > 0) {
          const remainingDefs: SchemaObject = {};
          for (const [localName, localBody] of Object.entries(localDefs)) {
            if (!matchedNames.includes(localName)) {
              remainingDefs[localName] = localBody;
            }
          }
          for (const oldName of matchedNames) {
            if (oldName !== defName) {
              schema = rewriteDefRef(schema, oldName, defName, true) as SchemaObject;
              for (const [remName, remBody] of Object.entries(remainingDefs)) {
                remainingDefs[remName] = rewriteDefRef(remBody, oldName, defName, false);
              }
            }
          }
          if (Object.keys(remainingDefs).length > 0) {
            schema["$defs"] = remainingDefs;
          } else {
            delete schema["$defs"];
          }
        }
      }
      schema = replaceFingerprint(schema, true, best.fingerprint, refTarget) as SchemaObject;
      working[i] = schema;
    }
  }

  const hasShared = Object.keys(sharedDefs).length > 0;
  return {
    schemas: working as JsonSchema[],
    ...(hasShared ? { defs: sharedDefs as Record<string, JsonSchema> } : {}),
  };
}
