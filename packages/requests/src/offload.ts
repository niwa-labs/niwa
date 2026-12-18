/**
 * Keeping a request's large fields out of the journal: an input or answer past the artifact
 * threshold goes to the host's artifact store, and the record holds a bounded value of the same
 * shape, the reference beside it, and every other field as it was. Reading hydrates from the
 * reference, which wins over any inline value; legacy inline records stay whole.
 */

import { OptionIdSchema, keptJson, keptText, storedJson, storedText } from "@niwa-labs/core";
import type { Answer, ArtifactRef, ArtifactStore, JsonValue, Question, QuestionOption, QuestionSubject } from "@niwa-labs/core";

import type { Created } from "./state.ts";

/** The most bytes one string field of a stored question keeps inline. */
const STUB_STRING_BYTES = 512;

/** The most bytes one JSON field of a stored question keeps inline. */
const STUB_JSON_BYTES = 2048;

/** The most options a stored question keeps inline. */
const STUB_OPTIONS = 8;

function bytesOf(text: string): number {
  return Buffer.byteLength(text);
}

function jsonBytes(value: unknown): number {
  return bytesOf(JSON.stringify(value) ?? "null");
}

/** The first part of a text, cut on a character boundary. */
function previewOf(text: string, max: number): string {
  if (text.length <= max) return text;
  let kept = "";
  for (const character of text) {
    if (kept.length + character.length > max) break;
    kept += character;
  }
  return kept;
}

/** Where the host keeps the bytes of an artifact: `<home>/artifacts/<digest without sha256:>`. */
function artifactPath(ref: ArtifactRef): string {
  return `<home>/artifacts/${ref.digest.slice("sha256:".length)}`;
}

/** How a caller reads a field that `request.get` shows whole. */
function exposedHint(id: string): string {
  return `read request.get "${id}" with detail "full"`;
}

/** What a bounded value says about the whole one: its full size and how to read it. */
function pointerNote(totalBytes: number, ref: ArtifactRef, what: string, readHint: string): string {
  return `[${String(totalBytes)} bytes total; full ${what} is kept as artifact ${artifactPath(ref)} (${String(ref.size)} bytes); ${readHint}]`;
}

function boundedString(text: string, ref: ArtifactRef, id: string, what: string, exposed = true): string {
  if (bytesOf(text) <= STUB_STRING_BYTES) return text;
  const hint = exposed ? exposedHint(id) : "read that artifact file under the host home";
  return `${previewOf(text, 160)}… ${pointerNote(bytesOf(text), ref, what, hint)}`;
}

function boundJson(value: unknown, ref: ArtifactRef, id: string, what: string): JsonValue {
  if (jsonBytes(value) <= STUB_JSON_BYTES) return value as JsonValue;
  return {
    artifact: { digest: ref.digest, size: ref.size, type: ref.type },
    artifactPath: artifactPath(ref),
    totalBytes: jsonBytes(value),
    readHint: `${exposedHint(id)}; ${what} is also at ${artifactPath(ref)}`,
  };
}

function boundedOptions(options: readonly QuestionOption[], ref: ArtifactRef, id: string): QuestionOption[] {
  return options.slice(0, STUB_OPTIONS).map((option, index) => ({
    id:
      bytesOf(option.id) <= 128
        ? option.id
        : OptionIdSchema.parse(
            pointerNote(bytesOf(option.id), ref, "option id", `${exposedHint(id)}; option ${String(index + 1)}`),
          ),
    label: boundedString(option.label, ref, id, "option label"),
    ...(option.description === undefined
      ? {}
      : { description: boundedString(option.description, ref, id, "option description") }),
    flavor: option.flavor,
  }));
}

function boundedSubject(subject: QuestionSubject, ref: ArtifactRef, id: string): QuestionSubject {
  if (jsonBytes(subject) <= STUB_JSON_BYTES) return subject;
  if ("kind" in subject) {
    return {
      ...(subject.tool === undefined ? {} : { tool: boundedString(subject.tool, ref, id, "subject tool name") }),
      kind: boundedString(subject.kind, ref, id, "subject kind"),
      target: boundedString(subject.target, ref, id, "subject target"),
    };
  }
  return {
    who: boundedString(subject.who, ref, id, "subject caller"),
    action: boundedString(subject.action, ref, id, "subject action"),
    rule: boundedString(subject.rule, ref, id, "subject rule"),
    input: boundJson(subject.input, ref, id, "subject input"),
    ...(subject.reason === undefined ? {} : { reason: boundedString(subject.reason, ref, id, "subject reason") }),
  } as QuestionSubject;
}

/** A bounded question input of the same kind, naming the artifact that holds the whole one. */
export function summarizeQuestion(question: Question, ref: ArtifactRef, id: string): Question {
  const note = pointerNote(ref.size, ref, "question input", exposedHint(id));
  const title = boundedString(question.title, ref, id, "question title");
  const detail = question.detail === undefined
    ? note
    : `${boundedString(question.detail, ref, id, "question detail")} ${note}`;
  const area = question.area === undefined ? undefined : boundedString(question.area, ref, id, "question area");
  const common = { title, detail, ...(area === undefined ? {} : { area }) };
  switch (question.kind) {
    case "text":
      return { kind: "text", ...common };
    case "form":
      return {
        kind: "form",
        ...common,
        schema:
          jsonBytes(question.schema) <= STUB_JSON_BYTES
            ? question.schema
            : { $comment: pointerNote(jsonBytes(question.schema), ref, "form schema", exposedHint(id)) },
      };
    case "choice":
    case "multi":
    case "confirm":
      return {
        kind: question.kind,
        ...common,
        options: boundedOptions(question.options, ref, id),
        allowOther: question.allowOther,
      };
    case "permission":
      return {
        kind: "permission",
        ...common,
        options: boundedOptions(question.options, ref, id),
        subject: boundedSubject(question.subject, ref, id),
      };
  }
}

/** A bounded answer of the same shape, naming the artifact that holds the whole one. */
export function summarizeAnswer(answer: Answer, ref: ArtifactRef, id: string): Answer {
  if ("text" in answer) {
    return { text: boundedString(answer.text, ref, id, "answer text") };
  }
  if ("form" in answer) {
    return { form: boundJson(answer.form, ref, id, "answer form") };
  }
  if ("ids" in answer) {
    return { text: pointerNote(bytesOf(JSON.stringify(answer)), ref, "answer ids", exposedHint(id)) };
  }
  return answer;
}

/** The request as a record keeps it: the input goes to the store when it is past the threshold. */
export function storedCreated(created: Created, artifacts: ArtifactStore | undefined): Created {
  if (created.inputArtifact !== undefined) return created;
  const kept = keptJson(created.input, artifacts);
  const artifact = kept.artifact;
  if (artifact === undefined) return created;
  const { inputArtifact: _none, input: _input, ...rest } = created;
  return { ...rest, input: summarizeQuestion(created.input, artifact, created.id), inputArtifact: artifact };
}

/** The whole request input a record holds: the artifact wins over the bounded input. */
export function hydratedCreated(created: Created, artifacts: ArtifactStore | undefined): Created {
  const input = storedJson<Question>(created.input, created.inputArtifact, artifacts);
  const { inputArtifact: _artifact, ...rest } = created;
  return { ...rest, input };
}

/** The answer as a record keeps it: the answer goes to the store when it is past the threshold. */
export function storedAnswer(
  answer: Answer,
  artifacts: ArtifactStore | undefined,
  id: string,
): { answer: Answer; answerArtifact?: ArtifactRef } {
  const kept = keptJson(answer, artifacts);
  const artifact = kept.artifact;
  if (artifact === undefined) return { answer };
  return { answer: summarizeAnswer(answer, artifact, id), answerArtifact: artifact };
}

/** The whole answer a record holds: the artifact wins over the bounded answer. */
export function hydratedAnswer(
  answer: Answer,
  answerArtifact: ArtifactRef | undefined,
  artifacts: ArtifactStore | undefined,
): Answer {
  return storedJson<Answer>(answer, answerArtifact, artifacts);
}

/** A large optional text: the inline value stays bounded and the reference holds the whole. */
export function storedOptionalText(
  value: string | undefined,
  artifacts: ArtifactStore | undefined,
  id: string,
  what: string,
): { text?: string; artifact?: ArtifactRef } {
  if (value === undefined) return {};
  const kept = keptText(value, artifacts);
  const artifact = kept.artifact;
  if (artifact === undefined) return { text: value };
  return { text: boundedString(value, artifact, id, what, false), artifact };
}

/** The whole optional text: the artifact wins over the bounded inline value. */
export function hydratedOptionalText(
  value: string | undefined,
  artifact: ArtifactRef | undefined,
  artifacts: ArtifactStore | undefined,
): string | undefined {
  if (value === undefined && artifact === undefined) return undefined;
  return storedText(value, artifact, artifacts);
}

/** An answered record with its answer and provenance read whole from their references. */
export function hydratedAnswered<
  T extends {
    answer: Answer;
    answerArtifact?: ArtifactRef;
    how?: string;
    howArtifact?: ArtifactRef;
    area?: string;
    areaArtifact?: ArtifactRef;
    source?: string;
    sourceArtifact?: ArtifactRef;
  },
>(data: T, artifacts: ArtifactStore | undefined): T {
  const { answerArtifact, howArtifact, areaArtifact, sourceArtifact, ...rest } = data;
  const answer = hydratedAnswer(data.answer, answerArtifact, artifacts);
  const how = hydratedOptionalText(data.how, howArtifact, artifacts);
  const area = hydratedOptionalText(data.area, areaArtifact, artifacts);
  const source = hydratedOptionalText(data.source, sourceArtifact, artifacts);
  return {
    ...rest,
    answer,
    ...(how === undefined ? {} : { how }),
    ...(area === undefined ? {} : { area }),
    ...(source === undefined ? {} : { source }),
  } as T;
}
