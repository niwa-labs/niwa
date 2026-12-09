/**
 * The actions of the messages module, as typed references: name, description and the two schemas.
 *
 * A caller imports these to call `message.send` or `message.receive` with the input and the output
 * checked by the type checker, on the host and on a client. The module's factories build the real
 * actions from the same references.
 */

import { z } from "zod";

import {
  Address,
  EntityDescription,
  FieldChunkSchema,
  IdText,
  SUMMARY_HARD_MAX_BYTES,
  actionRef,
  idSchema,
} from "@niwa-labs/core";

import {
  Answer,
  Assignment,
  Failure,
  MessageBody,
  MessageId,
  Question,
  ReplyRoute,
  Result,
  Update,
} from "./envelope.ts";

const TaskRef = idSchema("task");

/** Input of `message.send` with optional receipt body echo. */
export const MessageSendInput = z.strictObject({
  from: Address.optional().describe("Sender address (defaults to caller binding)"),
  to: Address.describe("Recipient address ({ kind: \"owner\" | \"agent\" | ... })"),
  task: TaskRef.optional().describe("Associated task id (task-...)"),
  replyTo: ReplyRoute.optional().describe("Reply channel route (conversation or Telegram chat/message)"),
  body: MessageBody.describe("Typed message payload (note, task assignment, question, result, failure)"),
  includeBody: z.boolean().optional().describe("Echo full sent message envelope"),
});
export type MessageSendInput = z.infer<typeof MessageSendInput>;

/** Input of `message.receive` with optional receipt body echo. */
export const MessageReceiveInput = z.strictObject({
  from: Address.optional().describe("External sender address"),
  to: Address.describe("Recipient address ({ kind: \"owner\" | \"agent\" | ... })"),
  task: TaskRef.optional().describe("Associated task id (task-...)"),
  replyTo: ReplyRoute.optional().describe("External reply route"),
  body: MessageBody.describe("Typed message payload"),
  includeBody: z.boolean().optional().describe("Echo full recorded message envelope"),
});
export type MessageReceiveInput = z.infer<typeof MessageReceiveInput>;

/** Receipt returned by `message.send` and `message.receive` (full envelope when `includeBody: true`). */
export const MessageReceipt = z.strictObject({
  id: MessageId,
  from: Address,
  to: Address,
  task: TaskRef.optional(),
  replyTo: ReplyRoute.optional(),
  body: MessageBody.optional(),
});
export type MessageReceipt = z.infer<typeof MessageReceipt>;

/** Send a message to an address. */
export const messageSendRef = actionRef("message.send", {
  description:
    "Send an addressed message envelope, optionally linked to a task or reply route. Returns receipt id; pass includeBody to echo envelope.",
  input: MessageSendInput,
  output: MessageReceipt,
});

/** Record a message that came in from outside. */
export const messageReceiveRef = actionRef("message.receive", {
  description:
    "Record an inbound external message envelope into the journal. Returns receipt id; pass includeBody to echo envelope.",
  input: MessageReceiveInput,
  output: MessageReceipt,
});

/** What a message is, as a list says it: the tag of its body. */
export const MessageKind = z.enum(["assignment", "update", "question", "answer", "result", "failure"]);

/** One message summary row returned by `message.list`. */
export const MessageListItem = z.object({
  id: MessageId,
  description: EntityDescription,
  from: Address,
  to: Address,
  kind: MessageKind,
  task: TaskRef.optional(),
});

/** List the messages: id, description, who and what at a glance. */
export const messageListRef = actionRef("message.list", {
  description:
    "List sent and received message summaries, newest first. Defaults to 20 items; filter by task, to, from, or kind, and use message.get for bodies.",
  input: z.object({
    task: TaskRef.optional().describe("Filter by task id (task-...)"),
    to: Address.optional().describe("Filter by recipient address"),
    from: Address.optional().describe("Filter by sender address"),
    kind: MessageKind.optional().describe("Filter by message body type"),
    afterSeq: z.number().int().nonnegative().optional().describe("Read forward after this journal sequence"),
    limit: z.number().int().min(1).max(100).optional().describe("Max messages per page (default 20, max 100)"),
    cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    items: z.array(MessageListItem),
    nextCursor: z.string().min(1).optional(),
    next: z.number().int().nonnegative().optional(),
    hasMore: z.literal(true).optional(),
  }),
});

/** Message body returned by `message.get`, allowing duplicated `text` or chunked fields to be omitted. */
export const MessageViewBody = z.discriminatedUnion("type", [
  Assignment.partial({ text: true }),
  Update.partial({ text: true }),
  Question.partial({ text: true }),
  Answer.partial({ text: true }),
  Result.partial({ text: true }),
  Failure.partial({ text: true }),
]);
export type MessageViewBody = z.infer<typeof MessageViewBody>;

/** Response returned by `message.get`. */
export const MessageView = z.strictObject({
  id: MessageId,
  from: Address,
  to: Address,
  task: TaskRef.optional(),
  replyTo: ReplyRoute.optional(),
  body: MessageViewBody,
  chunk: FieldChunkSchema.optional(),
});
export type MessageView = z.infer<typeof MessageView>;

/** Get one message by its id, or any text that names one id. */
export const messageGetRef = actionRef("message.get", {
  description: "Read a message envelope and payload by id or unique id prefix/suffix.",
  input: z.object({
    id: IdText.describe("Message id (msg-...) or unique fragment"),
    detail: z.enum(["summary", "full"]).optional().describe("Include uncompacted raw body fields when duplicated"),
    field: z.enum(["text", "data"]).optional().describe("Field name (\"text\" or \"data\") for chunked read"),
    offsetBytes: z.number().int().nonnegative().optional().describe("UTF-8 byte offset for chunked field read"),
    maxBytes: z
      .number()
      .int()
      .min(1024)
      .max(SUMMARY_HARD_MAX_BYTES)
      .optional()
      .describe("Max UTF-8 bytes per chunk (1024-65536)"),
  }),
  output: MessageView,
});
