/**
 * The records of the messages module: a message sent, and a message received, and the helpers that
 * read them: the ids of messages and the messages the journal holds.
 *
 * Both records carry the whole envelope. The envelope is the message; the record says that it
 * happened, and who did it. The journal keeps the truth, so nothing about a message lives
 * anywhere else.
 */

import { z } from "zod";

import { EntityDescription, record, recordId } from "@niwa-labs/core";
import type { ActionContext, RecordId } from "@niwa-labs/core";
import { trigger } from "@niwa-labs/plugin";
import type { Trigger } from "@niwa-labs/plugin";
import { DeliveryReceiptSchema } from "@niwa-labs/sessions/records";

import { Message } from "./envelope.ts";
import type { Message as MessageType } from "./envelope.ts";
import { resultValue } from "./text.ts";

/**
 * A message was sent.
 *
 * The envelope is inside the record as it was sent, so the record of a sent message is the
 * message itself.
 */
export const MessageSent = record("message.sent", Message, { providerOnly: "messages" });

/**
 * A message was received.
 *
 * The same envelope, on the other side of the delivery.
 */
export const MessageReceived = record("message.received", Message, { providerOnly: "messages" });

/**
 * A message was delivered to a session.
 *
 * The receipt says what became of it: delivered into the running turn, queued after the current
 * turn, or started a new turn. The message is inside the record, so the receipt belongs to the
 * message it is about.
 */
export const MessageDelivered = record(
  "message.delivered",
  z.object({
    /** The message that was delivered. */
    message: Message,
    /** What became of it. */
    receipt: DeliveryReceiptSchema,
  }),
);

/**
 * A trigger over the messages that are sent to a session.
 *
 * It is the type "message.sent" narrowed to the messages a session is to receive: a handler of
 * it is woken by exactly those messages and by no others, so a message to another address
 * costs nothing.
 */
export const MessageToSession: Trigger<MessageType> = trigger(MessageSent, {
  name: "message.sent:session",
  filter: { "to.kind": "session" },
});

/**
 * A trigger over the messages that came in for a session.
 *
 * The same narrowing of "message.received": a message from outside is delivered to a session as
 * a message from inside is.
 */
export const MessageReceivedForSession: Trigger<MessageType> = trigger(MessageReceived, {
  name: "message.received:session",
  filter: { "to.kind": "session" },
});

/*
 * The helpers below are pure over the records above: the ids of messages, and of the modules that
 * issue their ids the same way. An entity is born in the record its creating call writes first.
 */

/** The record an action writes first: the one its entity is born in, and the seed of the entity's id. */
export function birthOf(ctx: ActionContext): RecordId {
  return recordId(`${ctx.operationId}/emit/1`);
}

/**
 * A few words about a message, for a list: how its text begins, without repeating the kind prefix.
 */
export function describeMessage(message: Message): EntityDescription {
  const { body } = message;
  const result = body.type === "result" ? resultValue(body.text) : undefined;
  const preview = result === undefined
    ? body.text
    : Array.isArray(result) ? "" : ["summary", "outcome", "description", "text"].map((key) => result[key]).find(
      (value): value is string => typeof value === "string" && value.trim() !== "" && resultValue(value) === undefined,
    ) ?? "";
  const firstLine = preview.split(/[\r\n]/, 1)[0]?.trim() ?? "";
  const firstNonEmpty = firstLine.length > 0
    ? firstLine
    : preview.split(/[\r\n]+/).map((part) => part.trim()).find((part) => part.length > 0) ?? "";
  const line = firstNonEmpty.length >= 3
    ? firstNonEmpty
    : firstNonEmpty.length > 0
      ? `${firstNonEmpty} (${message.body.type})`
      : message.body.type;
  const cut = line.length <= 60 ? line : `${line.slice(0, 59).trimEnd()}…`;
  return EntityDescription.parse(cut);
}
