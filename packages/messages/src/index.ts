/**
 * The messages module: a message is an envelope sent to an address.
 *
 * The module owns two facts: a message was sent, and a message was received. Both records
 * carry the whole envelope, so the envelope is the message and the record says that it
 * happened.
 *
 * The action "message.send" takes the envelope without its id and writes the record
 * "message.sent". The action "message.receive" does the same for a message that came in from
 * outside, and writes "message.received". The two differ only in the direction; the sender is
 * the same in both.
 *
 * **Who sent it.** A message always carries who sent it. When the caller is known, the caller
 * is the sender: the binding says what address that caller speaks as, and a payload that
 * claims to come from somebody else does not change it. When the caller is not known, the
 * sender must be given, and a message without a sender is refused.
 *
 * **Ids.** A message id is `msg-<hex>`, issued here when the message is written; the sender never
 * chooses it. "message.list" shows the messages and "message.get" gives one by its id or any text
 * that names it.
 *
 * One agent writes to another by address.
 */

import { z } from "zod";

import {
  DEFAULT_PAGE_LIMIT,
  NotSent,
  ValidationError,
  action,
  actionName,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  issueId,
  sliceFieldUtf8,
} from "@niwa-labs/core";
import type { Action, ActionContext, ActionName, Address, ArtifactStore, Caller, RecordId } from "@niwa-labs/core";
import { bindingOf, plugin } from "@niwa-labs/plugin";
import type { CallerBinding, MessagesOptions, Plugin } from "@niwa-labs/plugin";
import { sessionSend } from "@niwa-labs/sessions/records";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/surface/contract";

import {
  messageGetRef,
  messageListRef,
  messageReceiveRef,
  messageSendRef,
} from "./actions.ts";
import type {
  MessageReceipt,
  MessageReceiveInput,
  MessageSendInput,
  MessageView,
  MessageViewBody,
} from "./actions.ts";
import { Message, MessageInput } from "./envelope.ts";
import type { MessageId } from "./envelope.ts";
import { hydratedMessage, keptMessage } from "./offload.ts";
import { MessageDelivered, MessageReceived, MessageReceivedForSession, MessageSent, MessageToSession, birthOf, describeMessage } from "./records.ts";
import { render } from "./render.ts";
import { MESSAGES_MIGRATIONS, MessageStore, messagesTable } from "./store.ts";
import { createMessagesSurface } from "./surface.ts";

export {
  Assignment,
  Answer,
  Failure,
  Message,
  MessageBody,
  MessageId,
  MessageInput,
  Question,
  Result,
  ReplyRoute,
  ResultSchema,
  Update,
} from "./envelope.ts";
export type { MessageBodyType } from "./envelope.ts";
export {
  MessageDelivered,
  MessageReceived,
  MessageReceivedForSession,
  MessageSent,
  MessageToSession,
  birthOf,
  describeMessage,
} from "./records.ts";
export { contentText, render } from "./render.ts";
export {
  MessageKind,
  MessageListItem,
  MessageReceipt,
  MessageReceiveInput,
  MessageSendInput,
  MessageView,
  MessageViewBody,
  messageGetRef,
  messageListRef,
  messageReceiveRef,
  messageSendRef,
} from "./actions.ts";
export { MESSAGES_MIGRATIONS, MessageStore, messagesTable } from "./store.ts";
export { createMessagesSurface, messagesUiModule } from "./surface.ts";
export type { MessageSafeRow, MessageSurfaceRow } from "./surface.ts";

/** The name of the action that sends a message. */
export const MESSAGE_SEND: ActionName = actionName("message.send");

/** The name of the action that receives a message from outside. */
export const MESSAGE_RECEIVE: ActionName = actionName("message.receive");

/**
 * The sender of a message.
 *
 * A bound caller is the address it is bound to: a payload that claims another sender does not
 * change that, and the returned envelope shows the address really used.
 * A client the binding does not know is refused: it must not pick its own address. The host and
 * handlers are in-process and must say who sends.
 */
function senderOf(caller: Caller, given: Address | undefined, bind: CallerBinding): Address {
  if (caller.kind === "client" && caller.principal?.kind === "run") return { kind: "client", id: `run:${caller.principal.id}` };
  const bound = bind(caller);
  if (bound !== undefined) return bound;
  if (caller.kind === "client") {
    throw new NotSent("the client is not bound to an address, so it cannot send a message");
  }
  if (given === undefined) {
    throw new NotSent("the sender of the message is not known: the caller is not bound to an address");
  }
  return given;
}

/**
 * The envelope of a message, from the input of the action and the sender that was resolved.
 *
 * The id is issued here and nowhere else, so a caller cannot say which id its message has. It is
 * seeded by the record the call writes, and the operation of a step is stable across repeats: a
 * call that was cut off and made again gets the same id and writes the same record once, not two
 * messages.
 */
interface MessageIdIssuer {
  issue(seed: RecordId): MessageId;
}

function envelopeOf(input: MessageInput, from: Address, ctx: ActionContext, ids: MessageIdIssuer): Message {
  if (input.replyTo !== undefined && (from.kind !== "owner" || input.to.kind !== "agent")) {
    throw new NotSent("Only an owner message to an agent may carry a reply route");
  }
  return {
    id: ids.issue(birthOf(ctx)),
    from,
    to: input.to,
    ...(input.task === undefined ? {} : { task: input.task }),
    ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
    body: input.body,
  };
}

function receiptOf(envelope: Message, includeBody: boolean | undefined): MessageReceipt {
  if (includeBody === true) return envelope;
  return {
    id: envelope.id,
    from: envelope.from,
    to: envelope.to,
    ...(envelope.task === undefined ? {} : { task: envelope.task }),
  };
}

function compactBody(body: Message["body"], detail: "summary" | "full" | undefined): MessageViewBody {
  if (detail === "full") return body;
  if (body.type === "result" && body.data !== undefined && body.text === JSON.stringify(body.data)) {
    const { text: _omitted, ...rest } = body;
    return rest;
  }
  if (body.type === "failure" && body.reason !== undefined && body.text === body.reason) {
    const { text: _omitted, ...rest } = body;
    return rest;
  }
  return body;
}

const MESSAGE_LIST_CURSOR_KEY = z.tuple([z.number().int().nonnegative(), z.string().min(1)]);

/**
 * The action that sends a message: the system sends it out.
 *
 * The input is the envelope without its id. The sender is the caller when the caller is
 * known, and the payload's own sender when it is not.
 */
const defaultIssuer: MessageIdIssuer = { issue: (seed) => issueId("message", seed, []) };

export function messageSend(
  opts?: MessagesOptions,
  ids: MessageIdIssuer = defaultIssuer,
  store?: MessageStore,
  artifacts?: ArtifactStore,
): Action<MessageSendInput, MessageReceipt, z.input<typeof MessageSendInput>> {
  const bind = bindingOf(opts);
  return action(messageSendRef, {
    // The write is idempotent by the id of the message, so the call may be made again.
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    async run(input, ctx): Promise<MessageReceipt> {
      const from = senderOf(ctx.caller, input.from, bind);
      const envelope = envelopeOf(input, from, ctx, ids);
      const stored = keptMessage(envelope, artifacts ?? store?.artifacts);
      if (store !== undefined) {
        ctx.db.transaction((tx) => {
          const record = tx.emit(MessageSent, stored);
          store.insert(tx.client, "sent", stored, record);
        });
      } else {
        await ctx.emit(MessageSent, stored);
      }
      return receiptOf(envelope, input.includeBody);
    },
  });
}

/**
 * The action that receives a message: a message came in from outside.
 *
 * The input is the envelope without its id, exactly as for sending. The sender is the caller
 * when the caller is known — the outsider who sent it — and the payload's own sender when it
 * is not.
 */
export function messageReceive(
  opts?: MessagesOptions,
  ids: MessageIdIssuer = defaultIssuer,
  store?: MessageStore,
  artifacts?: ArtifactStore,
): Action<MessageReceiveInput, MessageReceipt, z.input<typeof MessageReceiveInput>> {
  const bind = bindingOf(opts);
  return action(messageReceiveRef, {
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    async run(input, ctx): Promise<MessageReceipt> {
      const from = senderOf(ctx.caller, input.from, bind);
      const envelope = envelopeOf(input, from, ctx, ids);
      const stored = keptMessage(envelope, artifacts ?? store?.artifacts);
      if (store !== undefined) {
        ctx.db.transaction((tx) => {
          const record = tx.emit(MessageReceived, stored);
          store.insert(tx.client, "received", stored, record);
        });
      } else {
        await ctx.emit(MessageReceived, stored);
      }
      return receiptOf(envelope, input.includeBody);
    },
  });
}

/**
 * The plugin of the messages module.
 *
 * It declares the three records of the module and registers the two actions. The binding says
 * what address a caller speaks as; the same binding belongs to the actions a handler uses
 * (`messageSend({ bind })`), so that a message sent from a handler carries the same sender as
 * a message sent from outside.
 *
 * A message to a session is delivered as text: the envelope is unfolded into what an agent
 * reads, and the sessions module is told to send it. A message to any other address is left where
 * it is: the addressee of its kind reads it in its own way.
 */
export function messages(opts?: MessagesOptions): Plugin {
  const bind = bindingOf(opts);
  return plugin("messages", (api) => {
    api.db.migrate(MESSAGES_MIGRATIONS);
    const store = new MessageStore(api.db, api.artifacts);
    const surface = createMessagesSurface({ store, bind });
    api.offer(SURFACE_SOURCE, surface.source);
    for (const slice of surface.slices) {
      api.offer(GLANCE_SLICE, slice);
    }
    api.offer(UI_MODULE, surface.uiModule);
    const issuer: MessageIdIssuer = { issue: (seed) => store.issueId(seed) };
    api.declare(MessageSent, MessageReceived, MessageDelivered);
    api.action(messageSend(opts, issuer, store, api.artifacts));
    api.action(messageReceive(opts, issuer, store, api.artifacts));
    api.action(
      action(messageListRef, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input) => {
          if (input.afterSeq !== undefined && input.cursor !== undefined) {
            throw new ValidationError("afterSeq and cursor cannot be used together");
          }
          const pageLimit = input.limit ?? DEFAULT_PAGE_LIMIT;
          const filterHash = hashCursorFilter({
            task: input.task ?? null,
            to: input.to ?? null,
            from: input.from ?? null,
            kind: input.kind ?? null,
          });
          const beforeCursor =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: "message.list",
                  filterHash,
                  keySchema: MESSAGE_LIST_CURSOR_KEY,
                }).key;

          const forward = input.afterSeq !== undefined;
          const rows = store.listEntries({
            task: input.task,
            to: input.to,
            from: input.from,
            kind: input.kind,
            afterSeq: input.afterSeq,
            beforeCursor,
            order: forward ? "asc" : "desc",
            limit: pageLimit + 1,
          });
          const hasMore = rows.length > pageLimit;
          const page = rows.slice(0, pageLimit);
          const last = page.at(-1);
          return {
            items: page.map(({ message }) => ({
              id: message.id,
              description: describeMessage(message),
              from: message.from,
              to: message.to,
              kind: message.body.type,
              ...(message.task === undefined ? {} : { task: message.task }),
            })),
            ...(hasMore && last !== undefined
              ? forward
                ? { next: last.seq, hasMore: true as const }
                : {
                    nextCursor: encodeCursor({
                      a: "message.list",
                      f: filterHash,
                      k: [last.seq, last.message.id],
                    }),
                    hasMore: true as const,
                  }
              : {}),
          };
        },
      }),
    );
    api.action(
      action(messageGetRef, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input): Promise<MessageView> => {
          if (input.field === undefined && (input.offsetBytes !== undefined || input.maxBytes !== undefined)) {
            throw new ValidationError('offsetBytes and maxBytes require field ("text" or "data")');
          }
          const message = store.get(input.id);
          if (input.field === "text") {
            const chunk = sliceFieldUtf8({
              field: "text",
              content: message.body.text,
              offsetBytes: input.offsetBytes,
              maxBytes: input.maxBytes,
            });
            const { text: _omitted, ...bodyRest } = message.body;
            return {
              id: message.id,
              from: message.from,
              to: message.to,
              ...(message.task === undefined ? {} : { task: message.task }),
              ...(message.replyTo === undefined ? {} : { replyTo: message.replyTo }),
              body: bodyRest as MessageViewBody,
              chunk,
            };
          }
          if (input.field === "data") {
            if (message.body.data === undefined) {
              throw new ValidationError(`message "${message.id}" has no data field`);
            }
            const chunk = sliceFieldUtf8({
              field: "data",
              content: JSON.stringify(message.body.data),
              offsetBytes: input.offsetBytes,
              maxBytes: input.maxBytes,
            });
            const { data: _omitted, ...bodyRest } = message.body;
            return {
              id: message.id,
              from: message.from,
              to: message.to,
              ...(message.task === undefined ? {} : { task: message.task }),
              ...(message.replyTo === undefined ? {} : { replyTo: message.replyTo }),
              body: compactBody(bodyRest as Message["body"], input.detail),
              chunk,
            };
          }
          return {
            id: message.id,
            from: message.from,
            to: message.to,
            ...(message.task === undefined ? {} : { task: message.task }),
            ...(message.replyTo === undefined ? {} : { replyTo: message.replyTo }),
            body: compactBody(message.body, input.detail),
          };
        },
      }),
    );

    // A message to a session goes into that session, once, as the text of the envelope, whether it was
    // sent from inside or came in from outside. A session slow to take a message holds no message to
    // another session.
    for (const source of [MessageToSession, MessageReceivedForSession]) {
      api.on(source, { concurrency: Number.POSITIVE_INFINITY }, async (message, ctx) => {
        if (message.to.kind !== "session") return;
        const whole = hydratedMessage(message, api.artifacts);
        const sent = await ctx.call(sessionSend, {
          session: { harness: message.to.harness, native: message.to.id },
          message: render(whole),
          operation: message.id,
        });
        await ctx.emit(MessageDelivered, { message, receipt: sent.receipt });
      });
    }
  }, { version: "1", summary: "Agent and task messages, inbox, and envelopes" });
}
