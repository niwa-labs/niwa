/**
 * Pure decision specification compiler: typed `defineDecision`, strict
 * deterministic state schema verification, canonical SHA-256 `specHash`,
 * runtime Zod output schema with mathematical invariants, and `ActionRef`.
 *
 * Imports no host, plugin, or transport code so both host compositions and
 * workflow scripts compute identical schemas and hashes offline.
 */

import { createHash } from "node:crypto";
import { z } from "zod";
import { actionRef } from "@niwa-labs/core";
import type { ActionRef } from "@niwa-labs/core";

import { canonicalJson } from "./json.ts";

export const SPEC_FORMAT_VERSION = 1 as const;
export const SPEC_SEMANTICS_VERSION = 1 as const;
export const PROBABILITY_EPSILON = 1e-6;
export const OBSERVED_MASS_TOLERANCE = 1e-5;

export type PairList<T> = readonly [T, T, ...T[]];
export type Option = readonly [id: string, meaning: string];
export type Question =
  | {
      readonly type: "noul";
      readonly instructions: string;
      readonly criteria?: { readonly yes: string; readonly no: string };
    }
  | {
      readonly type: "choice";
      readonly instructions: string;
      readonly options: PairList<Option>;
    }
  | {
      readonly type: "score";
      readonly instructions: string;
      readonly levels: PairList<string>;
    };
export type Questions = Readonly<Record<string, Question>>;

type LevelKey<T> = Extract<keyof T, `${number}`>;
type Prob<K extends string> = { readonly [P in K]: number };

export type Answer<Q extends Question> =
  Q extends { readonly type: "noul" }
    ? {
        readonly type: "noul";
        readonly yes: number;
        readonly no: number;
        readonly answer: boolean | null;
        readonly confidence: number;
      }
    : Q extends { readonly type: "choice"; readonly options: infer O extends PairList<Option> }
      ? {
          readonly type: "choice";
          readonly choice: O[number][0];
          readonly probabilities: Prob<O[number][0]>;
          readonly confidence: number;
        }
      : Q extends { readonly type: "score"; readonly levels: infer L extends PairList<string> }
        ? {
            readonly type: "score";
            readonly score: number;
            readonly probabilities: Prob<LevelKey<L>>;
            readonly legend: { readonly [K in LevelKey<L>]: L[K] };
            readonly confidence: number;
          }
        : never;

export type Answers<Q extends Questions> = { readonly [K in keyof Q]: Answer<Q[K]> };

export const FAILURE_CODES = [
  "busy",
  "circuit_open",
  "timeout",
  "transport",
  "unavailable",
  "unauthorized",
  "unsupported",
  "model_mismatch",
  "context_overflow",
  "unverified_context",
  "protocol_mismatch",
  "state_too_large",
  "incomplete_input",
  "invalid_media",
  "bad_response",
  "thinking",
  "invalid_token",
  "missing_label",
  "missing_answer",
  "invalid_distribution",
  "ambiguous",
  "deadline_exhausted",
] as const;

export type Failure = (typeof FAILURE_CODES)[number];

export type Timing = Readonly<{
  ms: number;
  httpStatus?: number;
  cacheN?: number;
  promptTokens?: number;
  promptMs?: number;
  predictedMs?: number;
}>;

export type Evidence =
  | {
      readonly kind: "token";
      readonly allowedTokenMass: number;
      readonly selected: string;
      readonly topCount: number;
    }
  | { readonly kind: "native"; readonly dialect: string }
  | { readonly kind: "scripted" };

export type Provider = "llama-server" | "systemone" | "scripted";

export type Meta = Readonly<{
  specHash: string;
  engineId: string;
  model: string;
  revision: string;
  provider: Provider;
  elapsedMs: number;
  dispatch: "batch" | "per-question";
  requests: number;
  timing?: Timing;
}>;

export type Good = Timing & { readonly evidence: Evidence };

export type Bad = Timing & {
  readonly code: Failure;
  readonly totalBytes?: number;
  readonly limitBytes?: number;
  readonly readHint?: string;
};

export type Branch<T> =
  | { readonly kind: "scored"; readonly value: T; readonly diag: Good }
  | { readonly kind: "abstain"; readonly diag: Bad };

export type Result<Q extends Questions> = { readonly meta: Meta } & (
  | {
      readonly kind: "scored";
      readonly answers: Answers<Q>;
      readonly diagnostics: { readonly [K in keyof Q]: Good };
    }
  | {
      readonly kind: "abstain";
      readonly reason: "branches";
      readonly branches: { readonly [K in keyof Q]: Branch<Answer<Q[K]>> };
    }
  | { readonly kind: "abstain"; readonly reason: "request"; readonly diag: Bad }
);

export type ImageRef = Readonly<{
  digest: string;
  mime: "image/png" | "image/jpeg";
  size: number;
}>;

export type Input<S> = Readonly<{
  specHash: string;
  state: S;
  images?: readonly ImageRef[];
}>;

export type DecisionName = `decision.${string}.v${number}`;

export interface Spec<N extends DecisionName, S, Q extends Questions> {
  readonly name: N;
  readonly hash: string;
  readonly questions: Q;
  readonly state: z.ZodType<S, S>;
  readonly ref: ActionRef<Input<S>, Result<Q>>;
  input(state: S, images?: readonly ImageRef[]): Input<S>;
}

type IsUnion<T, Whole = T> = T extends unknown ? ([Whole] extends [T] ? false : true) : never;

type FixedIds<O extends readonly Option[], Seen extends string = never> =
  O extends readonly [infer H extends Option, ...infer R extends Option[]]
    ? string extends H[0]
      ? false
      : true extends IsUnion<H[0]>
        ? false
        : H[0] extends Seen
          ? false
          : FixedIds<R, Seen | H[0]>
    : true;

type IsFiniteQuestion<T extends Question> =
  T extends { readonly type: "choice"; readonly options: infer O extends PairList<Option> }
    ? number extends O["length"]
      ? false
      : FixedIds<O>
    : T extends { readonly type: "score"; readonly levels: infer L extends PairList<string> }
      ? number extends L["length"]
        ? false
        : string extends L[number]
          ? false
          : true
      : true;

type StaticQuestions<Q extends Questions> =
  string extends keyof Q
    ? never
    : keyof Q extends never
      ? never
      : false extends { [K in keyof Q]: true extends IsUnion<Q[K]> ? false : IsFiniteQuestion<Q[K]> }[keyof Q]
        ? never
        : Q;

const DECISION_NAME_PATTERN = /^decision\.[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+\.v[1-9][0-9]*$/;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const IMAGE_DIGEST_PATTERN = /^(?:sha256:)?[0-9a-f]{64}$/;

const ProbabilitySchema = z.number().finite().min(0).max(1);

const TIMING_SHAPE = {
  ms: z.number().finite().min(0),
  httpStatus: z.number().int().min(100).max(599).optional(),
  cacheN: z.number().int().min(0).optional(),
  promptTokens: z.number().int().min(0).optional(),
  promptMs: z.number().finite().min(0).optional(),
  predictedMs: z.number().finite().min(0).optional(),
} as const;

export const TimingSchema = z.strictObject(TIMING_SHAPE);

export const EvidenceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("token"),
    allowedTokenMass: z.number().finite().gt(0).max(1 + OBSERVED_MASS_TOLERANCE),
    selected: z.string().min(1),
    topCount: z.number().int().min(1).max(20),
  }),
  z.strictObject({
    kind: z.literal("native"),
    dialect: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal("scripted"),
  }),
]);

export const GoodSchema = z.strictObject({
  ...TIMING_SHAPE,
  evidence: EvidenceSchema,
});

export const FailureSchema = z.enum(FAILURE_CODES);

export const BadSchema = z.strictObject({
  ...TIMING_SHAPE,
  code: FailureSchema,
  totalBytes: z.number().int().min(0).optional(),
  limitBytes: z.number().int().min(0).optional(),
  readHint: z.string().min(1).optional(),
});

export const ImageRefSchema = z.strictObject({
  digest: z.string().regex(IMAGE_DIGEST_PATTERN),
  mime: z.enum(["image/png", "image/jpeg"]),
  size: z.number().int().positive(),
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertNonEmptyText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertIdentifier(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || !IDENTIFIER_PATTERN.test(value)) {
    throw new TypeError(`${label} must be a non-empty ASCII identifier, got ${JSON.stringify(value)}`);
  }
  if (FORBIDDEN_KEYS.has(value)) {
    throw new TypeError(`${label} must not be "${value}"`);
  }
  return value;
}

function assertExactKeys(obj: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new TypeError(`${label} contains forbidden property "${key}"`);
    }
    if (!allowedSet.has(key)) {
      throw new TypeError(`${label} contains unexpected property "${key}"`);
    }
  }
}

function normalizeAndFreezeQuestions<Q extends Questions>(raw: unknown): Q {
  if (!isPlainObject(raw)) {
    throw new TypeError("decision questions must be a plain object");
  }
  const ownNames = Object.getOwnPropertyNames(raw);
  for (const key of ownNames) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new TypeError(`decision question key must not be "${key}"`);
    }
  }
  const keys = Object.keys(raw);
  if (keys.length === 0) {
    throw new TypeError("decision must declare at least one question");
  }

  const normalized: Record<string, Question> = {};
  for (const key of keys) {
    assertIdentifier(key, "question key");
    const entry = raw[key];
    if (!isPlainObject(entry)) {
      throw new TypeError(`question "${key}" must be an object`);
    }
    const kind = entry["type"];
    if (kind === "noul") {
      assertExactKeys(entry, ["type", "instructions", "criteria"], `question "${key}"`);
      const instructions = assertNonEmptyText(entry["instructions"], `question "${key}".instructions`);
      const rawCriteria = entry["criteria"];
      let criteria: { readonly yes: string; readonly no: string } | undefined;
      if (rawCriteria !== undefined) {
        if (!isPlainObject(rawCriteria)) {
          throw new TypeError(`question "${key}".criteria must be an object`);
        }
        assertExactKeys(rawCriteria, ["yes", "no"], `question "${key}".criteria`);
        const yes = assertNonEmptyText(rawCriteria["yes"], `question "${key}".criteria.yes`);
        const no = assertNonEmptyText(rawCriteria["no"], `question "${key}".criteria.no`);
        criteria = Object.freeze({ yes, no });
      }
      normalized[key] = Object.freeze(
        criteria === undefined
          ? { type: "noul" as const, instructions }
          : { type: "noul" as const, instructions, criteria },
      );
    } else if (kind === "choice") {
      assertExactKeys(entry, ["type", "instructions", "options"], `question "${key}"`);
      const instructions = assertNonEmptyText(entry["instructions"], `question "${key}".instructions`);
      const rawOptions = entry["options"];
      if (!Array.isArray(rawOptions) || rawOptions.length < 2) {
        throw new TypeError(`question "${key}".options must contain at least two [id, meaning] pairs`);
      }
      const seenIds = new Set<string>();
      const options: Option[] = [];
      for (let i = 0; i < rawOptions.length; i += 1) {
        const pair: unknown = rawOptions[i];
        if (!Array.isArray(pair) || pair.length !== 2) {
          throw new TypeError(`question "${key}".options[${String(i)}] must be a [id, meaning] pair`);
        }
        const id = assertIdentifier(pair[0], `question "${key}".options[${String(i)}][0]`);
        if (seenIds.has(id)) {
          throw new TypeError(`question "${key}" contains duplicate option id "${id}"`);
        }
        seenIds.add(id);
        const meaning = assertNonEmptyText(pair[1], `question "${key}".options[${String(i)}][1]`);
        options.push(Object.freeze([id, meaning] as const));
      }
      normalized[key] = Object.freeze({
        type: "choice" as const,
        instructions,
        options: Object.freeze(options) as unknown as PairList<Option>,
      });
    } else if (kind === "score") {
      assertExactKeys(entry, ["type", "instructions", "levels"], `question "${key}"`);
      const instructions = assertNonEmptyText(entry["instructions"], `question "${key}".instructions`);
      const rawLevels = entry["levels"];
      if (!Array.isArray(rawLevels) || rawLevels.length < 2) {
        throw new TypeError(`question "${key}".levels must contain at least two level labels`);
      }
      const levels: string[] = [];
      for (let i = 0; i < rawLevels.length; i += 1) {
        levels.push(assertNonEmptyText(rawLevels[i], `question "${key}".levels[${String(i)}]`));
      }
      normalized[key] = Object.freeze({
        type: "score" as const,
        instructions,
        levels: Object.freeze(levels) as unknown as PairList<string>,
      });
    } else {
      throw new TypeError(`question "${key}" has unsupported type ${JSON.stringify(kind)}`);
    }
  }

  return Object.freeze(normalized) as unknown as Q;
}

interface ZodDefLike {
  readonly type?: unknown;
  readonly coerce?: unknown;
  readonly checks?: readonly unknown[];
  readonly format?: unknown;
  readonly pattern?: unknown;
  readonly shape?: Record<string, unknown>;
  readonly catchall?: unknown;
  readonly element?: unknown;
  readonly items?: readonly unknown[];
  readonly rest?: unknown;
  readonly innerType?: unknown;
  readonly keyType?: unknown;
  readonly valueType?: unknown;
  readonly options?: readonly unknown[];
  readonly discriminator?: unknown;
  readonly values?: readonly unknown[];
  readonly entries?: Record<string, unknown>;
}

function getZodDef(schema: unknown, path: string): ZodDefLike {
  if (typeof schema !== "object" || schema === null) {
    throw new TypeError(`state schema at ${path} must be a Zod schema`);
  }
  const zodInternal = (schema as { _zod?: { def?: unknown } })._zod;
  if (zodInternal === undefined || typeof zodInternal.def !== "object" || zodInternal.def === null) {
    throw new TypeError(`state schema at ${path} is not a recognized Zod v4 schema`);
  }
  return zodInternal.def as ZodDefLike;
}

function canonicalizeChecks(
  checks: readonly unknown[] | undefined,
  allowedChecks: ReadonlySet<string>,
  path: string,
): unknown[] {
  if (checks === undefined || checks.length === 0) return [];
  const result: unknown[] = [];
  for (const check of checks) {
    const def = (check as { _zod?: { def?: Record<string, unknown> } })?._zod?.def;
    if (def === undefined || typeof def !== "object") {
      throw new TypeError(`state schema at ${path} contains an opaque check`);
    }
    const kind = def["check"];
    if (typeof kind !== "string" || !allowedChecks.has(kind)) {
      throw new TypeError(
        `state schema at ${path} uses unsupported check "${String(kind)}" (transforms, overwrites, and custom refinements are not allowed)`,
      );
    }
    switch (kind) {
      case "min_length": {
        const minimum = def["minimum"];
        if (typeof minimum !== "number" || !Number.isInteger(minimum) || minimum < 0) {
          throw new TypeError(`state schema at ${path} has invalid min_length`);
        }
        result.push({ check: "min_length", minimum });
        break;
      }
      case "max_length": {
        const maximum = def["maximum"];
        if (typeof maximum !== "number" || !Number.isInteger(maximum) || maximum < 0) {
          throw new TypeError(`state schema at ${path} has invalid max_length`);
        }
        result.push({ check: "max_length", maximum });
        break;
      }
      case "length_equals": {
        const length = def["length"];
        if (typeof length !== "number" || !Number.isInteger(length) || length < 0) {
          throw new TypeError(`state schema at ${path} has invalid length_equals`);
        }
        result.push({ check: "length_equals", length });
        break;
      }
      case "string_format": {
        const format = def["format"];
        if (typeof format !== "string" || format.length === 0) {
          throw new TypeError(`state schema at ${path} has invalid string_format`);
        }
        const entry: Record<string, unknown> = { check: "string_format", format };
        if (typeof def["prefix"] === "string") entry["prefix"] = def["prefix"];
        if (typeof def["suffix"] === "string") entry["suffix"] = def["suffix"];
        if (typeof def["includes"] === "string") entry["includes"] = def["includes"];
        if (typeof def["position"] === "number" && Number.isInteger(def["position"])) {
          entry["position"] = def["position"];
        }
        if (def["pattern"] instanceof RegExp) {
          entry["pattern"] = { source: def["pattern"].source, flags: def["pattern"].flags };
        }
        result.push(entry);
        break;
      }
      case "number_format": {
        const format = def["format"];
        if (typeof format !== "string" || format.length === 0) {
          throw new TypeError(`state schema at ${path} has invalid number_format`);
        }
        result.push({ check: "number_format", format });
        break;
      }
      case "greater_than": {
        const value = def["value"];
        const inclusive = def["inclusive"];
        if (typeof value !== "number" || !Number.isFinite(value) || typeof inclusive !== "boolean") {
          throw new TypeError(`state schema at ${path} has non-finite or invalid greater_than bound`);
        }
        result.push({ check: "greater_than", inclusive, value });
        break;
      }
      case "less_than": {
        const value = def["value"];
        const inclusive = def["inclusive"];
        if (typeof value !== "number" || !Number.isFinite(value) || typeof inclusive !== "boolean") {
          throw new TypeError(`state schema at ${path} has non-finite or invalid less_than bound`);
        }
        result.push({ check: "less_than", inclusive, value });
        break;
      }
      case "multiple_of": {
        const value = def["value"];
        if (typeof value !== "number" || !Number.isFinite(value) || value === 0) {
          throw new TypeError(`state schema at ${path} has invalid multiple_of value`);
        }
        result.push({ check: "multiple_of", value });
        break;
      }
      default:
        throw new TypeError(`state schema at ${path} uses unsupported check "${kind}"`);
    }
  }
  return result;
}

const STRING_CHECKS = new Set(["min_length", "max_length", "length_equals", "string_format"]);
const NUMBER_CHECKS = new Set(["number_format", "greater_than", "less_than", "multiple_of"]);
const ARRAY_CHECKS = new Set(["min_length", "max_length", "length_equals"]);
const NO_CHECKS = new Set<string>();

function canonicalizeStateSchemaNode(
  schema: unknown,
  path: string,
  allowOptional: boolean,
  visiting: Set<object>,
): unknown {
  const def = getZodDef(schema, path);
  const obj = schema as object;
  if (visiting.has(obj)) {
    throw new TypeError(`state schema at ${path} must not be cyclic`);
  }
  if (def.coerce === true) {
    throw new TypeError(`state schema at ${path} must not use coercion`);
  }

  visiting.add(obj);
  try {
    const type = def.type;
    switch (type) {
      case "string": {
        const checks = canonicalizeChecks(def.checks, STRING_CHECKS, path);
        const node: Record<string, unknown> = { type: "string" };
        if (typeof def.format === "string") node["format"] = def.format;
        if (def.pattern instanceof RegExp) {
          node["pattern"] = { source: def.pattern.source, flags: def.pattern.flags };
        }
        if (checks.length > 0) node["checks"] = checks;
        return node;
      }
      case "number": {
        const checks = canonicalizeChecks(def.checks, NUMBER_CHECKS, path);
        const node: Record<string, unknown> = { type: "number" };
        if (typeof def.format === "string") node["format"] = def.format;
        if (checks.length > 0) node["checks"] = checks;
        return node;
      }
      case "boolean": {
        canonicalizeChecks(def.checks, NO_CHECKS, path);
        return { type: "boolean" };
      }
      case "null": {
        canonicalizeChecks(def.checks, NO_CHECKS, path);
        return { type: "null" };
      }
      case "literal": {
        canonicalizeChecks(def.checks, NO_CHECKS, path);
        const values = def.values;
        if (!Array.isArray(values) || values.length === 0) {
          throw new TypeError(`state schema at ${path} has empty literal values`);
        }
        const valid: (string | number | boolean | null)[] = [];
        for (const v of values) {
          if (
            v === null ||
            typeof v === "string" ||
            typeof v === "boolean" ||
            (typeof v === "number" && Number.isFinite(v))
          ) {
            valid.push(v);
          } else {
            throw new TypeError(
              `state schema at ${path} contains non-JSON or non-finite literal value: ${String(v)}`,
            );
          }
        }
        const sorted = [...valid].sort((a, b) => {
          const sa = canonicalJson(a);
          const sb = canonicalJson(b);
          return sa < sb ? -1 : sa > sb ? 1 : 0;
        });
        return { type: "literal", values: sorted };
      }
      case "enum": {
        canonicalizeChecks(def.checks, NO_CHECKS, path);
        const entries = def.entries;
        if (entries === undefined || typeof entries !== "object") {
          throw new TypeError(`state schema at ${path} has invalid enum entries`);
        }
        const values = Object.values(entries);
        if (values.length === 0) {
          throw new TypeError(`state schema at ${path} has empty enum`);
        }
        const seen = new Set<string>();
        const unique: (string | number)[] = [];
        for (const v of values) {
          if (typeof v === "string" || (typeof v === "number" && Number.isFinite(v))) {
            const key = `${typeof v}:${String(v)}`;
            if (!seen.has(key)) {
              seen.add(key);
              unique.push(v);
            }
          } else {
            throw new TypeError(`state schema at ${path} contains unsupported enum value: ${String(v)}`);
          }
        }
        unique.sort((a, b) => {
          const sa = canonicalJson(a);
          const sb = canonicalJson(b);
          return sa < sb ? -1 : sa > sb ? 1 : 0;
        });
        return { type: "enum", values: unique };
      }
      case "array": {
        const checks = canonicalizeChecks(def.checks, ARRAY_CHECKS, path);
        const element = canonicalizeStateSchemaNode(def.element, `${path}[]`, false, visiting);
        return checks.length > 0 ? { type: "array", element, checks } : { type: "array", element };
      }
      case "tuple": {
        canonicalizeChecks(def.checks, NO_CHECKS, path);
        if (!Array.isArray(def.items)) {
          throw new TypeError(`state schema at ${path} has invalid tuple items`);
        }
        const items = def.items.map((item, i) =>
          canonicalizeStateSchemaNode(item, `${path}[${String(i)}]`, false, visiting),
        );
        const rest =
          def.rest !== undefined && def.rest !== null
            ? canonicalizeStateSchemaNode(def.rest, `${path}[...rest]`, false, visiting)
            : undefined;
        return rest === undefined ? { type: "tuple", items } : { type: "tuple", items, rest };
      }
      case "object": {
        canonicalizeChecks(def.checks, NO_CHECKS, path);
        const catchallType =
          def.catchall !== undefined && def.catchall !== null
            ? getZodDef(def.catchall, `${path}.$catchall`).type
            : undefined;
        if (catchallType !== "never") {
          throw new TypeError(
            `state schema at ${path} must be a strict object (use z.strictObject(...) so unknown keys are rejected)`,
          );
        }
        const shape = def.shape;
        if (shape === undefined || typeof shape !== "object") {
          throw new TypeError(`state schema at ${path} has invalid object shape`);
        }
        const properties: Record<string, unknown> = {};
        for (const propKey of Object.keys(shape).sort()) {
          if (FORBIDDEN_KEYS.has(propKey)) {
            throw new TypeError(`state schema at ${path} must not declare property "${propKey}"`);
          }
          const propSchema = shape[propKey];
          const propDef = getZodDef(propSchema, `${path}.${propKey}`);
          if (propDef.type === "optional") {
            canonicalizeChecks(propDef.checks, NO_CHECKS, `${path}.${propKey}`);
            properties[propKey] = {
              optional: true,
              schema: canonicalizeStateSchemaNode(propDef.innerType, `${path}.${propKey}`, false, visiting),
            };
          } else {
            properties[propKey] = {
              optional: false,
              schema: canonicalizeStateSchemaNode(propSchema, `${path}.${propKey}`, false, visiting),
            };
          }
        }
        return { type: "strictObject", properties };
      }
      case "record": {
        canonicalizeChecks(def.checks, NO_CHECKS, path);
        const keyDef = getZodDef(def.keyType, `${path}.$key`);
        if (keyDef.type !== "string" && keyDef.type !== "enum" && keyDef.type !== "literal") {
          throw new TypeError(
            `state schema at ${path} record keys must be string, string enum, or string literal`,
          );
        }
        const keySchema = canonicalizeStateSchemaNode(def.keyType, `${path}.$key`, false, visiting);
        const valueSchema = canonicalizeStateSchemaNode(def.valueType, `${path}.$value`, false, visiting);
        return { type: "record", key: keySchema, value: valueSchema };
      }
      case "union": {
        canonicalizeChecks(def.checks, NO_CHECKS, path);
        if (!Array.isArray(def.options) || def.options.length < 2) {
          throw new TypeError(`state schema at ${path} union must have at least two options`);
        }
        const options = def.options.map((opt, i) =>
          canonicalizeStateSchemaNode(opt, `${path}|${String(i)}`, false, visiting),
        );
        const node: Record<string, unknown> = { type: "union", options };
        if (typeof def.discriminator === "string") {
          node["discriminator"] = def.discriminator;
        }
        return node;
      }
      case "nullable": {
        canonicalizeChecks(def.checks, NO_CHECKS, path);
        return {
          type: "nullable",
          inner: canonicalizeStateSchemaNode(def.innerType, `${path}|null`, false, visiting),
        };
      }
      case "readonly": {
        canonicalizeChecks(def.checks, NO_CHECKS, path);
        return canonicalizeStateSchemaNode(def.innerType, path, allowOptional, visiting);
      }
      case "optional": {
        if (!allowOptional) {
          throw new TypeError(
            `state schema at ${path} cannot use .optional() outside a strictObject property (use .nullable() for JSON null)`,
          );
        }
        canonicalizeChecks(def.checks, NO_CHECKS, path);
        return {
          type: "optional",
          inner: canonicalizeStateSchemaNode(def.innerType, path, false, visiting),
        };
      }
      default:
        throw new TypeError(
          `state schema at ${path} uses unsupported Zod type "${String(type)}" (only deterministic JSON-compatible strict schemas with identical input and output types are allowed)`,
        );
    }
  } finally {
    visiting.delete(obj);
  }
}

function compileAnswerSchema(question: Question): z.ZodType {
  if (question.type === "noul") {
    return z
      .strictObject({
        type: z.literal("noul"),
        yes: ProbabilitySchema,
        no: ProbabilitySchema,
        answer: z.boolean().nullable(),
        confidence: ProbabilitySchema,
      })
      .superRefine((val, ctx) => {
        if (Math.abs(val.yes + val.no - 1) > PROBABILITY_EPSILON) {
          ctx.addIssue({
            code: "custom",
            message: `noul probabilities must sum to 1 within ${String(PROBABILITY_EPSILON)} (got ${String(val.yes + val.no)})`,
          });
        }
        const expectedAnswer = val.yes > val.no ? true : val.yes < val.no ? false : null;
        if (val.answer !== expectedAnswer) {
          ctx.addIssue({
            code: "custom",
            message: `noul answer ${String(val.answer)} does not match yes=${String(val.yes)}, no=${String(val.no)}`,
          });
        }
        const expectedConf = Math.abs(2 * val.yes - 1);
        if (Math.abs(val.confidence - expectedConf) > PROBABILITY_EPSILON) {
          ctx.addIssue({
            code: "custom",
            message: `noul confidence ${String(val.confidence)} does not match |2*yes - 1| = ${String(expectedConf)}`,
          });
        }
      });
  }

  if (question.type === "choice") {
    const ids = question.options.map(([id]) => id) as [string, string, ...string[]];
    const probShape: Record<string, z.ZodType> = {};
    for (const id of ids) {
      probShape[id] = ProbabilitySchema;
    }
    const probabilities = z.strictObject(probShape);
    return z
      .strictObject({
        type: z.literal("choice"),
        choice: z.enum(ids),
        probabilities,
        confidence: ProbabilitySchema,
      })
      .superRefine((val, ctx) => {
        const entries = ids.map((id) => [id, (val.probabilities as Record<string, number>)[id]!] as const);
        const sum = entries.reduce((acc, [, p]) => acc + p, 0);
        if (Math.abs(sum - 1) > PROBABILITY_EPSILON) {
          ctx.addIssue({
            code: "custom",
            message: `choice probabilities must sum to 1 within ${String(PROBABILITY_EPSILON)} (got ${String(sum)})`,
          });
        }
        const sorted = [...entries].sort((a, b) => b[1] - a[1]);
        const [topId, p1] = sorted[0]!;
        const [, p2] = sorted[1]!;
        if (p1 === p2) {
          ctx.addIssue({
            code: "custom",
            message: "choice answer cannot have tied maximum probabilities (must abstain as ambiguous)",
          });
          return;
        }
        if (val.choice !== topId) {
          ctx.addIssue({
            code: "custom",
            message: `choice "${val.choice}" does not match argmax "${topId}"`,
          });
        }
        const expectedConf = p1 - p2;
        if (Math.abs(val.confidence - expectedConf) > PROBABILITY_EPSILON) {
          ctx.addIssue({
            code: "custom",
            message: `choice confidence ${String(val.confidence)} does not match p1 - p2 = ${String(expectedConf)}`,
          });
        }
      });
  }

  const levelCount = question.levels.length;
  const probShape: Record<string, z.ZodType> = {};
  const legendShape: Record<string, z.ZodType> = {};
  for (let i = 0; i < levelCount; i += 1) {
    const key = String(i);
    probShape[key] = ProbabilitySchema;
    legendShape[key] = z.literal(question.levels[i]!);
  }
  return z
    .strictObject({
      type: z.literal("score"),
      score: z.number().finite().min(0).max(levelCount - 1),
      probabilities: z.strictObject(probShape),
      legend: z.strictObject(legendShape),
      confidence: ProbabilitySchema,
    })
    .superRefine((val, ctx) => {
      const probs: number[] = [];
      let sum = 0;
      let expectedScore = 0;
      for (let i = 0; i < levelCount; i += 1) {
        const p = (val.probabilities as Record<string, number>)[String(i)]!;
        probs.push(p);
        sum += p;
        expectedScore += i * p;
      }
      if (Math.abs(sum - 1) > PROBABILITY_EPSILON) {
        ctx.addIssue({
          code: "custom",
          message: `score probabilities must sum to 1 within ${String(PROBABILITY_EPSILON)} (got ${String(sum)})`,
        });
      }
      if (Math.abs(val.score - expectedScore) > PROBABILITY_EPSILON) {
        ctx.addIssue({
          code: "custom",
          message: `score ${String(val.score)} does not match expected value ${String(expectedScore)}`,
        });
      }
      const sorted = [...probs].sort((a, b) => b - a);
      const expectedConf = sorted[0]! - sorted[1]!;
      if (Math.abs(val.confidence - expectedConf) > PROBABILITY_EPSILON) {
        ctx.addIssue({
          code: "custom",
          message: `score confidence ${String(val.confidence)} does not match p1 - p2 = ${String(expectedConf)}`,
        });
      }
    });
}

function compileOutputSchema<Q extends Questions>(hash: string, questions: Q): z.ZodType<Result<Q>> {
  const keys = Object.keys(questions).sort();
  const metaSchema = z.strictObject({
    specHash: z.literal(hash),
    engineId: z.string().min(1),
    model: z.string().min(1),
    revision: z.string().min(1),
    provider: z.enum(["llama-server", "systemone", "scripted"]),
    elapsedMs: z.number().finite().min(0),
    dispatch: z.enum(["batch", "per-question"]),
    requests: z.number().int().min(0),
    timing: TimingSchema.optional(),
  });

  const answersShape: Record<string, z.ZodType> = {};
  const diagnosticsShape: Record<string, z.ZodType> = {};
  const branchesShape: Record<string, z.ZodType> = {};

  for (const key of keys) {
    const answerSchema = compileAnswerSchema(questions[key]!);
    answersShape[key] = answerSchema;
    diagnosticsShape[key] = GoodSchema;
    branchesShape[key] = z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("scored"),
        value: answerSchema,
        diag: GoodSchema,
      }),
      z.strictObject({
        kind: z.literal("abstain"),
        diag: BadSchema,
      }),
    ]);
  }

  // Verify compiled shape keys match the spec 1-to-1.
  const builtKeys = Object.keys(answersShape).sort();
  if (builtKeys.length !== keys.length || builtKeys.some((k, i) => k !== keys[i])) {
    throw new Error("internal error: compiled decision output schema keys drifted from spec");
  }

  const scoredSchema = z.strictObject({
    meta: metaSchema,
    kind: z.literal("scored"),
    answers: z.strictObject(answersShape),
    diagnostics: z.strictObject(diagnosticsShape),
  });

  const branchesAbstainSchema = z
    .strictObject({
      meta: metaSchema,
      kind: z.literal("abstain"),
      reason: z.literal("branches"),
      branches: z.strictObject(branchesShape),
    })
    .superRefine((val, ctx) => {
      const branches = val.branches as Record<string, { kind: string }>;
      if (!Object.values(branches).some((b) => b.kind === "abstain")) {
        ctx.addIssue({
          code: "custom",
          message: 'abstain with reason "branches" requires at least one abstained branch',
        });
      }
    });

  const requestAbstainSchema = z.strictObject({
    meta: metaSchema,
    kind: z.literal("abstain"),
    reason: z.literal("request"),
    diag: BadSchema,
  });

  return z.union([scoredSchema, branchesAbstainSchema, requestAbstainSchema]) as unknown as z.ZodType<Result<Q>>;
}

/**
 * Declares a typed, versioned decision document: a strict JSON state schema
 * paired with named `noul`, `choice`, and `score` questions, compiled into a
 * real Niwa `ActionRef` with deterministic SHA-256 `specHash` and full runtime
 * validation.
 */
export function defineDecision<const N extends DecisionName, S, const Q extends Questions>(definition: {
  readonly name: N;
  readonly description: string;
  readonly state: z.ZodType<S, S>;
  readonly questions: Q & StaticQuestions<Q>;
}): Spec<N, S, Q> {
  if (!isPlainObject(definition)) {
    throw new TypeError("defineDecision requires a definition object");
  }
  const { name, description, state, questions: rawQuestions } = definition;
  if (typeof name !== "string" || !DECISION_NAME_PATTERN.test(name)) {
    throw new TypeError(
      `decision name must match "decision.<namespace>.<purpose>.v<positive-integer>", got ${JSON.stringify(name)}`,
    );
  }
  const cleanDescription = assertNonEmptyText(description, `decision "${name}".description`);
  const canonicalStateSchema = canonicalizeStateSchemaNode(state, "state", false, new Set());
  const questions = normalizeAndFreezeQuestions<Q>(rawQuestions);

  const hashPayload = {
    formatVersion: SPEC_FORMAT_VERSION,
    name,
    questions,
    semanticsVersion: SPEC_SEMANTICS_VERSION,
    stateSchema: canonicalStateSchema,
  };
  const hash = createHash("sha256").update(canonicalJson(hashPayload), "utf8").digest("hex");

  const inputSchema = z.strictObject({
    specHash: z.literal(hash),
    state,
    images: z.array(ImageRefSchema).optional(),
  }) as unknown as z.ZodType<Input<S>, Input<S>>;

  const outputSchema = compileOutputSchema<Q>(hash, questions);
  const ref = actionRef<Input<S>, Result<Q>, Input<S>>(name, {
    description: cleanDescription,
    input: inputSchema,
    output: outputSchema,
    internal: true,
  });

  return Object.freeze({
    name,
    hash,
    questions,
    state,
    ref,
    input(value: S, images?: readonly ImageRef[]): Input<S> {
      const candidate: Input<S> =
        images === undefined
          ? { specHash: hash, state: value }
          : { specHash: hash, state: value, images: [...images] };
      const parsed = inputSchema.parse(candidate);
      return Object.freeze(parsed);
    },
  });
}
