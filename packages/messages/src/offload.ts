/**
 * Keeping a message body that is larger than a record may hold: the body is written to the host's
 * artifact store and the record holds a bounded body that names the artifact, plus its reference.
 * Reading gives the whole body back, whether it was kept inline (legacy) or as an artifact.
 */

import { keptJson, storedJson } from "@niwa-labs/core";
import type { ArtifactRef, ArtifactStore } from "@niwa-labs/core";

import type { Message, MessageBody } from "./envelope.ts";

/** The most bytes one field of a stored body keeps inline. */
const STUB_FIELD_BYTES = 1024;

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

function boundedText(text: string, ref: ArtifactRef, id: string, field: string): string {
  if (bytesOf(text) <= STUB_FIELD_BYTES) return text;
  return `${previewOf(text, 160)}… [${String(bytesOf(text))} bytes total; full ${field} is in artifact ${ref.digest} (${String(ref.size)} bytes); read message.get "${id}"]`;
}

function smallJson(value: unknown): boolean {
  return jsonBytes(value) <= STUB_FIELD_BYTES;
}

/** A bounded body of the same kind: small fields stay, large ones give way to a pointer. */
function storedBody(body: MessageBody, ref: ArtifactRef, id: string): MessageBody {
  const note = `[${String(ref.size)} bytes total; full body is kept as artifact ${ref.digest}; read it whole with message.get "${id}"]`;
  const text = bytesOf(body.text) <= STUB_FIELD_BYTES
    ? `${body.text}\n${note}`
    : `${boundedText(body.text, ref, id, "text")}`;
  const data = body.data !== undefined && smallJson(body.data) ? { data: body.data } : {};
  switch (body.type) {
    case "assignment":
      return {
        type: "assignment",
        text,
        ...(body.kind !== undefined && bytesOf(body.kind) <= STUB_FIELD_BYTES ? { kind: body.kind } : {}),
        ...(body.result !== undefined && smallJson(body.result) ? { result: body.result } : {}),
        ...data,
      };
    case "update":
      return { type: "update", text, ...data };
    case "question":
      return {
        type: "question",
        text,
        ...(body.question !== undefined && bytesOf(body.question) <= STUB_FIELD_BYTES ? { question: body.question } : {}),
        ...data,
      };
    case "answer":
      return {
        type: "answer",
        text,
        ...(body.question !== undefined && bytesOf(body.question) <= STUB_FIELD_BYTES ? { question: body.question } : {}),
        ...data,
      };
    case "result":
      return { type: "result", text, ...data };
    case "failure":
      return {
        type: "failure",
        text,
        ...(body.reason === undefined ? {} : { reason: boundedText(body.reason, ref, id, "reason") }),
        ...data,
      };
  }
}

/**
 * The message as a record keeps it: a body past the artifact threshold goes to the store, and the
 * record keeps a bounded body of the same kind, the reference, and every other field as it was.
 */
export function keptMessage(message: Message, artifacts: ArtifactStore | undefined): Message {
  if (message.bodyArtifact !== undefined) return message;
  const kept = keptJson(message.body, artifacts);
  const artifact = kept.artifact;
  if (artifact === undefined) return message;
  const { bodyArtifact: _none, body: _body, ...rest } = message;
  return { ...rest, body: storedBody(message.body, artifact, message.id), bodyArtifact: artifact };
}

/** The whole message a record holds: the artifact wins over the bounded body it was stored with. */
export function hydratedMessage(message: Message, artifacts: ArtifactStore | undefined): Message {
  const body = storedJson<MessageBody>(message.body, message.bodyArtifact, artifacts);
  const { bodyArtifact: _artifact, ...rest } = message;
  return { ...rest, body };
}
