/**
 * render.ts — printing records, traces and requests.
 *
 * Two ways to print: what a person reads, and what a machine reads. The human form is the
 * default; `--json` asks for the machine form. Both come from the same value, so the two never
 * disagree about what happened.
 *
 * The human form is deliberately plain: a line per record, the data on one line, nothing that
 * needs a terminal to understand. A person reads it in a terminal and a script reads it in a
 * pipe, and neither needs the other.
 */

import type { z } from "zod";

import { shortForm } from "@niwa-labs/core";
import type {
  CausesAnswer,
  DescriptionAnswer,
  RecordAnswer,
  StatusOutput,
  TracedRecordAnswer,
  TracedRecordsAnswer,
} from "@niwa-labs/client";
import type { JsonSchema } from "@niwa-labs/core";

/** How something is printed. */
export type Format = "text" | "json";

/** The value of one field, as it is printed. */
function field(value: unknown): string {
  if (value === undefined) return "";
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

/** One record as a person reads it: the position, the type, and what it says. */
export function recordLine(record: RecordAnswer): string {
  const who =
    record.actor === undefined ? "-" : record.actor.kind === "host" ? "host" : record.actor.kind;
  const body = record.data !== undefined ? field(record.data) : (record.preview ?? "");
  return `${String(record.seq).padStart(6)}  ${record.type}  ${who}  ${body}`.trimEnd();
}

/** The records, one per line. */
export function renderRecords(records: RecordAnswer[]): string {
  if (records.length === 0) return "no records";
  return records.map(recordLine).join("\n");
}

/** One traced record: how deep it was found. */
export function tracedLine(record: TracedRecordAnswer): string {
  return `${"  ".repeat(record.depth)}${recordLine(record)}`;
}

/** The causes of a record, one per line. */
export function renderCauses(input: CausesAnswer | RecordAnswer[]): string {
  const nodes = Array.isArray(input) ? input : input.nodes;
  if (nodes.length === 0) return "no recorded causes";
  const lines = nodes.map(recordLine);
  if (!Array.isArray(input)) {
    if (input.depthCapped === true) lines.push("depthCapped: true");
    if (input.nextCursor !== undefined) lines.push(`nextCursor: ${input.nextCursor}`);
  }
  return lines.join("\n");
}

/** The trace, one record per line, deeper first. */
export function renderTrace(input: TracedRecordsAnswer | TracedRecordAnswer[]): string {
  const nodes = Array.isArray(input) ? input : input.nodes;
  if (nodes.length === 0) return "nothing grew from that record";
  const lines = nodes.map(tracedLine);
  if (!Array.isArray(input)) {
    if (input.depthCapped === true) lines.push("depthCapped: true");
    if (input.nextCursor !== undefined) lines.push(`nextCursor: ${input.nextCursor}`);
  }
  return lines.join("\n");
}

/** The fields of an input schema, with their types. */
export function fieldsOf(schema: JsonSchema): string[] {
  const properties = (schema as { properties?: Record<string, unknown> }).properties;
  if (properties === undefined) return [];
  const required = (schema as { required?: string[] }).required ?? [];
  return Object.entries(properties).map(([name, value]) => {
    const type = (value as { type?: unknown }).type;
    const shown = typeof type === "string" ? type : "any";
    return required.includes(name) ? `${name}: ${shown}` : `${name}?: ${shown}`;
  });
}

/** One action of the description, as a person reads it. */
export function actionLine(action: NonNullable<DescriptionAnswer["actions"]>[number]): string {
  if (action.input === undefined) {
    return `${action.name}\n    ${action.description}\n    recovery: ${action.recovery}`;
  }
  const fields = fieldsOf(action.input);
  const shown = fields.length === 0 ? "no fields" : fields.join(", ");
  return `${action.name}\n    ${action.description}\n    fields: ${shown}  recovery: ${action.recovery}`;
}

/** The description, as a person reads it. */
export function renderDescription(description: DescriptionAnswer): string {
  const lines: string[] = [];
  if (description.actions !== undefined) {
    lines.push("actions:");
    for (const action of description.actions) lines.push(`  ${actionLine(action)}`);
  }
  if (description.types !== undefined) {
    lines.push("types:");
    for (const record of description.types) {
      lines.push(`  ${record.name} (v${String(record.version)})`);
    }
  }
  if (description.generatedFamilies !== undefined && description.generatedFamilies.length > 0) {
    lines.push(
      `generated: ${description.generatedFamilies.map((f) => `${f.prefix}* (${String(f.count)})`).join(", ")}`,
    );
  }
  if (description.nextCursor !== undefined) {
    lines.push(`nextCursor: ${description.nextCursor}`);
  }
  return lines.join("\n");
}

function isInlineScalar(value: unknown): boolean {
  if (value === null || typeof value === "number" || typeof value === "boolean") return true;
  return typeof value === "string" && !value.includes("\n");
}

function formatScalar(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return shortForm(value);
  return String(value);
}

function renderMultiline(text: string, pad: string): string {
  return `\n${text
    .split("\n")
    .map((line) => `${pad}  ${line}`)
    .join("\n")}`;
}

function renderEntry(key: string, value: unknown, depth: number, prefix: string): string {
  const pad = "  ".repeat(depth);
  if (value === null) return `${prefix}${key}: null`;
  if (typeof value === "string") {
    const formatted = shortForm(value);
    return formatted.includes("\n")
      ? `${prefix}${key}:${renderMultiline(formatted, pad)}`
      : `${prefix}${key}: ${formatted}`;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return `${prefix}${key}: ${String(value)}`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return `${prefix}${key}: []`;
    if (value.every(isInlineScalar)) return `${prefix}${key}: ${value.map(formatScalar).join(", ")}`;
    return `${prefix}${key}:\n${renderNode(value, depth + 1)}`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined);
    if (entries.length === 0) return `${prefix}${key}: {}`;
    return `${prefix}${key}:\n${renderNode(value, depth + 1)}`;
  }
  return `${prefix}${key}: ${String(value)}`;
}

function renderNode(value: unknown, depth: number): string {
  const pad = "  ".repeat(depth);
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return shortForm(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (value.every(isInlineScalar)) return value.map(formatScalar).join(", ");
    return value
      .map((item) => {
        if (item === null || typeof item === "number" || typeof item === "boolean") {
          return `${pad}- ${formatScalar(item)}`;
        }
        if (typeof item === "string") {
          const formatted = shortForm(item);
          return formatted.includes("\n")
            ? `${pad}-${renderMultiline(formatted, pad)}`
            : `${pad}- ${formatted}`;
        }
        if (Array.isArray(item)) {
          if (item.length === 0) return `${pad}- []`;
          if (item.every(isInlineScalar)) return `${pad}- ${item.map(formatScalar).join(", ")}`;
          return `${pad}-\n${renderNode(item, depth + 1)}`;
        }
        const entries = Object.entries(item as Record<string, unknown>).filter(([, v]) => v !== undefined);
        if (entries.length === 0) return `${pad}- {}`;
        const [firstKey, firstVal] = entries[0]!;
        const firstLine = renderEntry(firstKey, firstVal, depth + 1, `${pad}- `);
        if (entries.length === 1) return firstLine;
        const restLines = entries.slice(1).map(([k, v]) => renderEntry(k, v, depth + 1, `${pad}  `));
        return [firstLine, ...restLines].join("\n");
      })
      .join("\n");
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined);
    if (entries.length === 0) return "{}";
    return entries.map(([key, item]) => renderEntry(key, item, depth, pad)).join("\n");
  }
  return String(value);
}

/**
 * The value of a command, in the format that was asked for.
 *
 * The machine form is the value itself: the same JSON the host returned, so a script sees the
 * facts and not a rendering of them.
 */
export function renderValue(value: unknown, format: Format): string {
  if (format === "json") return JSON.stringify(value ?? null);
  return renderNode(value, 0);
}

/** The status of the host: one line for the host, one for each plugin that counts something. */
export function renderStatus(status: z.infer<typeof StatusOutput>): string {
  const counts = (summary: Record<string, number>): string =>
    Object.entries(summary).map(([name, count]) => `${name}=${String(count)}`).join(" ");
  const labels = status.plugins.map((plugin) => {
    const version = plugin.version ?? "1";
    return version === "1" ? plugin.name : `${plugin.name}@${version}`;
  });
  const width = labels.reduce((max, label) => Math.max(max, label.length), 0);
  const lines = [
    `up  pid ${String(status.pid)}  ${status.home}  journal seq ${String(status.seq)}`,
    ...status.plugins.map((plugin, index) => {
      const label = labels[index]!;
      const suffix = plugin.summary === undefined ? "" : counts(plugin.summary);
      return suffix === "" ? label : `${label.padEnd(width)}  ${suffix}`;
    }),
  ];
  if (status.nextCursor !== undefined) lines.push(`nextCursor: ${status.nextCursor}`);
  return lines.join("\n");
}

/** The kinds of subject a line names, in the order it names them. */
const SUBJECT_FIELDS = ["run", "session", "request", "task", "invocation"] as const;

const UUID_TAIL = /^(.*?)([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** An id short enough to read in a line: a uuid keeps its first eight characters, a session its harness and the start of its own id. */
export function shortId(id: string): string {
  const [harness, native] = id.split(" ");
  if (native !== undefined) return `${harness}:${shortId(native)}`;
  return id.replace(UUID_TAIL, "$1$2");
}

/**
 * What a record is about, as `run:1a2b3c4d session:s-9f8e7d`: a session niwa started is named by its
 * id (`sessions`, by its pair), another by its harness and the start of its own id.
 */
function subjectOf(data: Record<string, unknown>, id: string | undefined, sessions: ReadonlyMap<string, string>): string {
  const named = SUBJECT_FIELDS.flatMap((kind) => {
    const value = data[kind];
    const text = typeof value === "string" ? value : undefined;
    if (text === undefined) return [];
    if (kind === "session") return [`session:${sessions.get(text) ?? shortId(text)}`];
    return [`${kind}:${kind === "invocation" ? shortForm(text) : shortId(text)}`];
  });
  return named.length > 0 || id === undefined ? named.join(" ") : shortForm(shortId(id));
}

/** The data of a record as `key=value` pairs: the subject fields are in the subject, a long value is cut. */
function dataText(data: unknown): string {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return field(data);
  return Object.entries(data)
    .filter(([key]) => !(SUBJECT_FIELDS as readonly string[]).includes(key))
    .map(([key, value]) => `${key}=${cut(shortForm(field(value)), 80)}`)
    .join(" ");
}

function cut(text: string, width: number): string {
  const line = text.replace(/\s+/g, " ");
  return line.length <= width ? line : `${line.slice(0, Math.max(0, width - 1))}…`;
}

/**
 * One record as a line to read in a terminal: the time, a short type, what it is about, and the
 * data cut to the width. The same shape for every type, so no type is special to it.
 */
export function logLine(record: RecordAnswer, width: number, sessions: ReadonlyMap<string, string> = new Map()): string {
  const time = new Date(record.at).toTimeString().slice(0, 8);
  const data = typeof record.data === "object" && record.data !== null ? (record.data as Record<string, unknown>) : {};
  const id = typeof data["id"] === "string" && record.type.includes(".") ? data["id"] : undefined;
  const type = cut(record.type.replace(/^niwa\./, ""), 26).padEnd(26);
  const subject = subjectOf(data, id, sessions);
  const line = `${time}  ${type}  ${subject}${subject === "" ? "" : "  "}${dataText(data)}`.trimEnd();
  return line.length <= width ? line : `${line.slice(0, width - 1)}…`;
}
