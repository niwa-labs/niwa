/**
 * signature.ts — deterministic, compact TypeScript-like action signatures for agents.
 *
 * Renders an action's name, parameter shape (required vs optional, enums, literals, nested keys),
 * effect/recovery contract, and concise description in a single compact line so discovery results
 * stay tiny while giving callers everything needed to invoke ordinary actions directly.
 */

import type { ActionDescription, JsonSchema } from "./types.ts";

type SchemaObject = Record<string, unknown>;

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const DEFS_PREFIX = "#/$defs/";
const DRAFT7_DEFS_PREFIX = "#/definitions/";
const MAX_INLINE_DEPTH = 2;
const MAX_ENUM_VALUES = 6;
const MAX_NESTED_KEYS = 8;

/** Minimal action metadata required to render an agent signature. */
export type SignatureAction = Pick<
  ActionDescription,
  "name" | "description" | "effect" | "recovery" | "input"
> & {
  readonly plugin?: ActionDescription["plugin"];
  readonly world?: ActionDescription["world"];
  readonly idempotent?: ActionDescription["idempotent"];
  readonly destructive?: ActionDescription["destructive"];
};

function isPlainObject(value: unknown): value is SchemaObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function formatKey(key: string): string {
  return IDENTIFIER_RE.test(key) ? key : JSON.stringify(key);
}

function normalizeDescription(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function defsOf(schema: unknown): Record<string, unknown> {
  if (!isPlainObject(schema)) return {};
  const merged: Record<string, unknown> = {};
  if (isPlainObject(schema["definitions"])) {
    Object.assign(merged, schema["definitions"]);
  }
  if (isPlainObject(schema["$defs"])) {
    Object.assign(merged, schema["$defs"]);
  }
  return merged;
}

function resolveRef(
  ref: string,
  rootDefs: Readonly<Record<string, unknown>>,
): { readonly name: string; readonly target?: unknown } | undefined {
  if (ref.startsWith(DEFS_PREFIX)) {
    const name = ref.slice(DEFS_PREFIX.length);
    return { name, target: rootDefs[name] };
  }
  if (ref.startsWith(DRAFT7_DEFS_PREFIX)) {
    const name = ref.slice(DRAFT7_DEFS_PREFIX.length);
    return { name, target: rootDefs[name] };
  }
  return undefined;
}

/** Detect large discriminated unions of object branches sharing a literal `kind`/`type` tag. */
function formatTaggedUnion(branches: readonly unknown[]): string | undefined {
  if (branches.length < 4) return undefined;
  for (const tagKey of ["kind", "type", "status"] as const) {
    const literals: string[] = [];
    let allMatched = true;
    for (const branch of branches) {
      if (!isPlainObject(branch)) {
        allMatched = false;
        break;
      }
      const props = branch["properties"];
      if (!isPlainObject(props)) {
        allMatched = false;
        break;
      }
      const tagProp = props[tagKey];
      if (!isPlainObject(tagProp) || !Object.hasOwn(tagProp, "const")) {
        allMatched = false;
        break;
      }
      literals.push(JSON.stringify(tagProp["const"]));
    }
    if (allMatched && literals.length === branches.length) {
      const unique = [...new Set(literals)];
      const rendered =
        unique.length <= MAX_ENUM_VALUES
          ? unique.join("|")
          : `${unique.slice(0, MAX_ENUM_VALUES).join("|")}|...(+${String(unique.length - MAX_ENUM_VALUES)})`;
      return `{${tagKey}:${rendered},...}`;
    }
  }
  return undefined;
}

function needsParensForArray(typeExpr: string): boolean {
  return typeExpr.includes("|") || typeExpr.includes("&");
}

function orderedEntries(
  props: SchemaObject,
  required: ReadonlySet<string>,
): Array<[string, unknown, boolean]> {
  const reqEntries: Array<[string, unknown, boolean]> = [];
  const optEntries: Array<[string, unknown, boolean]> = [];
  for (const [key, val] of Object.entries(props)) {
    if (required.has(key)) reqEntries.push([key, val, true]);
    else optEntries.push([key, val, false]);
  }
  return [...reqEntries, ...optEntries];
}

function formatObjectFields(
  schema: SchemaObject,
  rootDefs: Readonly<Record<string, unknown>>,
  depth: number,
  seenRefs: ReadonlySet<string>,
  topLevel: boolean,
): string {
  const props = schema["properties"];
  const required = new Set<string>(
    Array.isArray(schema["required"])
      ? schema["required"].filter((r): r is string => typeof r === "string")
      : [],
  );

  if (isPlainObject(props)) {
    const entries = orderedEntries(props, required);
    if (entries.length === 0) {
      const addl = schema["additionalProperties"];
      if (isPlainObject(addl)) {
        const valType = renderType(addl, rootDefs, depth + 1, seenRefs);
        return topLevel ? `...Record<string, ${valType}>` : `Record<string, ${valType}>`;
      }
      return topLevel ? "" : "{}";
    }

    if (!topLevel && depth >= MAX_INLINE_DEPTH) {
      const preview = entries
        .slice(0, 4)
        .map(([k, , isReq]) => `${formatKey(k)}${isReq ? "" : "?"}`);
      const rest = entries.length > 4 ? `,...(+${String(entries.length - 4)})` : "";
      return `{${preview.join(",")}${rest}}`;
    }

    const cap = topLevel ? entries.length : MAX_NESTED_KEYS;
    const shown = entries.slice(0, cap).map(([k, v, isReq]) => {
      const t = renderType(v, rootDefs, topLevel ? depth : depth + 1, seenRefs);
      return topLevel ? `${formatKey(k)}${isReq ? "" : "?"}: ${t}` : `${formatKey(k)}${isReq ? "" : "?"}:${t}`;
    });
    if (entries.length > cap) {
      shown.push(`...(+${String(entries.length - cap)})`);
    }
    return topLevel ? shown.join(", ") : `{${shown.join(",")}}`;
  }

  const addl = schema["additionalProperties"];
  if (isPlainObject(addl)) {
    const valType = renderType(addl, rootDefs, depth + 1, seenRefs);
    return topLevel ? `args: Record<string, ${valType}>` : `Record<string, ${valType}>`;
  }
  if (addl === false) return topLevel ? "" : "{}";
  return topLevel ? "" : "Record<string, unknown>";
}

function renderType(
  schema: unknown,
  rootDefs: Readonly<Record<string, unknown>>,
  depth: number,
  seenRefs: ReadonlySet<string>,
): string {
  if (schema === true) return "unknown";
  if (schema === false) return "never";
  if (!isPlainObject(schema)) return "unknown";

  const ref = schema["$ref"];
  if (typeof ref === "string") {
    if (seenRefs.has(ref)) {
      const resolved = resolveRef(ref, rootDefs);
      return resolved?.name ?? "unknown";
    }
    const resolved = resolveRef(ref, rootDefs);
    if (resolved !== undefined) {
      if (resolved.target === undefined || depth >= MAX_INLINE_DEPTH) {
        return resolved.name;
      }
      const nextSeen = new Set(seenRefs);
      nextSeen.add(ref);
      return renderType(resolved.target, rootDefs, depth, nextSeen);
    }
    return "unknown";
  }

  if (Object.hasOwn(schema, "const")) {
    return JSON.stringify(schema["const"]);
  }

  if (Array.isArray(schema["enum"]) && schema["enum"].length > 0) {
    const values = schema["enum"].map((item) => JSON.stringify(item));
    if (values.length <= MAX_ENUM_VALUES) return values.join("|");
    return `${values.slice(0, MAX_ENUM_VALUES).join("|")}|...(+${String(values.length - MAX_ENUM_VALUES)})`;
  }

  const unionBranches = Array.isArray(schema["anyOf"])
    ? schema["anyOf"]
    : Array.isArray(schema["oneOf"])
      ? schema["oneOf"]
      : undefined;
  if (unionBranches !== undefined && unionBranches.length > 0) {
    const tagged = formatTaggedUnion(unionBranches);
    if (tagged !== undefined) return tagged;
    const parts: string[] = [];
    const seen = new Set<string>();
    for (const branch of unionBranches) {
      const rendered = renderType(branch, rootDefs, depth, seenRefs);
      if (!seen.has(rendered)) {
        seen.add(rendered);
        parts.push(rendered);
      }
    }
    if (parts.length <= MAX_ENUM_VALUES) return parts.join("|");
    return `${parts.slice(0, MAX_ENUM_VALUES).join("|")}|...(+${String(parts.length - MAX_ENUM_VALUES)})`;
  }

  if (Array.isArray(schema["allOf"]) && schema["allOf"].length > 0) {
    const parts = schema["allOf"].map((branch) => renderType(branch, rootDefs, depth, seenRefs));
    return [...new Set(parts)].join("&");
  }

  const rawType = schema["type"];
  if (Array.isArray(rawType) && rawType.length > 0) {
    return rawType.map((t) => compactPrimitive(String(t))).join("|");
  }

  if (rawType === "array" || Object.hasOwn(schema, "items") || Object.hasOwn(schema, "prefixItems")) {
    if (Array.isArray(schema["prefixItems"])) {
      const tuple = schema["prefixItems"].map((item) => renderType(item, rootDefs, depth + 1, seenRefs));
      return `[${tuple.join(", ")}]`;
    }
    if (Array.isArray(schema["items"])) {
      const tuple = schema["items"].map((item) => renderType(item, rootDefs, depth + 1, seenRefs));
      return `[${tuple.join(", ")}]`;
    }
    if (schema["items"] !== undefined) {
      const elem = renderType(schema["items"], rootDefs, depth + 1, seenRefs);
      return needsParensForArray(elem) ? `(${elem})[]` : `${elem}[]`;
    }
    return "unknown[]";
  }

  if (rawType === "object" || Object.hasOwn(schema, "properties") || Object.hasOwn(schema, "additionalProperties")) {
    return formatObjectFields(schema, rootDefs, depth, seenRefs, false);
  }

  if (typeof rawType === "string") return compactPrimitive(rawType);

  return "unknown";
}

function compactPrimitive(typeName: string): string {
  if (typeName === "integer") return "int";
  if (typeName === "boolean") return "bool";
  return typeName;
}

/** Render a JSON Schema node as a compact TypeScript-like type expression. */
export function formatSchemaType(
  schema: JsonSchema,
  defs: Readonly<Record<string, unknown>> = defsOf(schema),
  depth = 0,
): string {
  return renderType(schema, defs, depth, new Set());
}

/** Render an action's input JSON Schema as a compact parameter list `(...)`. */
export function formatParamsSignature(schema: JsonSchema): string {
  const rootDefs = defsOf(schema);
  if (!isPlainObject(schema)) return "()";

  const rawType = schema["type"];
  const isObjectRoot =
    rawType === "object" ||
    Object.hasOwn(schema, "properties") ||
    (rawType === undefined && !Object.hasOwn(schema, "items") && !Object.hasOwn(schema, "const") && !Object.hasOwn(schema, "enum") && !Array.isArray(schema["anyOf"]) && !Array.isArray(schema["oneOf"]));

  if (isObjectRoot && !Array.isArray(schema["anyOf"]) && !Array.isArray(schema["oneOf"])) {
    const inner = formatObjectFields(schema, rootDefs, 0, new Set(), true);
    return `(${inner})`;
  }

  if (Array.isArray(schema["anyOf"]) || Array.isArray(schema["oneOf"])) {
    return `(${renderType(schema, rootDefs, 0, new Set())})`;
  }

  return `(input: ${renderType(schema, rootDefs, 0, new Set())})`;
}

/**
 * Deterministic compact TypeScript-like signature for one action.
 *
 * Format:
 *   `<name>(<params>) [<effect>, <recovery>] — <concise description>`
 */
export function agentSignature(action: SignatureAction): string {
  const params = formatParamsSignature(action.input);
  const desc = normalizeDescription(action.description);
  const contract = `[${action.effect}, ${action.recovery}]`;
  return desc.length > 0
    ? `${String(action.name)}${params} ${contract} — ${desc}`
    : `${String(action.name)}${params} ${contract}`;
}
