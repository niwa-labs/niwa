/**
 * The actions of the requests module, as typed references: name, description and the two schemas.
 *
 * A caller imports these to call a request action with input and output checked by the type
 * checker, on the host and on a client. The module's factory builds its real actions from the same
 * references (`action(requestOpen, { recovery, run })`).
 */

import { z } from "zod";

import {
  Address,
  AnswerSchema,
  EntityDescription,
  FormSchemaSchema,
  IdText,
  OptionFlavorSchema,
  OptionIdSchema,
  QuestionSchema,
  QuestionSubjectSchema,
  actionName,
  actionRef,
} from "@niwa-labs/core";
import type { ActionName, Question } from "@niwa-labs/core";

import { Deadline, QuestionName, RequestId } from "./records.ts";

/** Question option with default `flavor: "plain"` omitted in compact views. */
export const CompactQuestionOptionSchema = z.object({
  id: OptionIdSchema,
  label: z.string().min(1),
  description: z.string().optional(),
  flavor: OptionFlavorSchema.optional(),
});
export type CompactQuestionOption = z.output<typeof CompactQuestionOptionSchema>;

const CompactWording = {
  title: z.string().min(1),
  detail: z.string().optional(),
  area: z.string().min(1).optional(),
};

const CompactPick = {
  ...CompactWording,
  options: z.array(CompactQuestionOptionSchema).min(1),
  allowOther: z.boolean().optional(),
};

/** Question schema for compact responses where default `allowOther: false` and `flavor: "plain"` may be omitted. */
export const CompactQuestionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("choice"), ...CompactPick }),
  z.object({ kind: z.literal("multi"), ...CompactPick }),
  z.object({ kind: z.literal("confirm"), ...CompactPick }),
  z.object({ kind: z.literal("text"), ...CompactWording }),
  z.object({ kind: z.literal("form"), ...CompactWording, schema: FormSchemaSchema }),
  z.object({
    kind: z.literal("permission"),
    ...CompactWording,
    options: z.array(CompactQuestionOptionSchema).min(1),
    subject: QuestionSubjectSchema,
  }),
]);
export type CompactQuestion = z.output<typeof CompactQuestionSchema>;

export const QuestionKindSchema = z.enum(["choice", "multi", "confirm", "text", "form", "permission"]);

/** Strip default `allowOther: false` and `flavor: "plain"` from a canonical Question. */
export function compactQuestion(question: Question): CompactQuestion {
  if (question.kind === "text" || question.kind === "form") return question;
  const options = question.options.map((opt) =>
    opt.flavor === "plain"
      ? {
          id: opt.id,
          label: opt.label,
          ...(opt.description === undefined ? {} : { description: opt.description }),
        }
      : opt,
  );
  if (question.kind === "permission") {
    return { ...question, options };
  }
  const { allowOther, ...rest } = question;
  return {
    ...rest,
    options,
    ...(allowOther === true ? { allowOther: true } : {}),
  };
}

/** The input of the actions that create or ask a request (no non-serializable `check` callback). */
export const AskInput = z.strictObject({
  /** Who may answer. */
  to: Address.describe("Addressee allowed to answer ({kind:\"owner\"|\"agent\"|...})"),
  /** An operator decision bypasses all automatic resolvers. */
  answerPolicy: z
    .literal("owner-only")
    .optional()
    .describe("Pass \"owner-only\" to bypass automatic delegate resolvers"),
  /** The name of the question. */
  question: QuestionName.describe("Stable question identifier (e.g. \"deploy.confirm\")"),
  /** What is asked: the question, whole. */
  input: QuestionSchema.describe("Question spec (choice, multi, confirm, permission, text, or form)"),
  /** When the request stops waiting. Without one it waits for ever. */
  deadline: Deadline.optional().describe("Expiration timestamp in epoch ms"),
  /**
   * Who asks, for a handler that stands for an address of its own: it may then cancel its request
   * as that address. A client is held to the address it is bound to: the payload does not change that.
   */
  from: Address.optional().describe("Asker address (defaults to caller binding)"),
});

/**
 * Which request a command names: its id, a unique prefix or suffix of it (`label:ship`), or the run
 * whose one open ask it is.
 */
const Named = {
  id: IdText.optional(),
  run: z.string().min(1).brand<"RunRef">().optional(),
};
const oneNamed = (input: { id?: string | undefined; run?: string | undefined }): boolean =>
  (input.id === undefined) !== (input.run === undefined);
const NAMED = "give the request (id, or a unique start or end of it), or the run whose one open ask it is";

export const AnswerInput = z
  .object({
    id: Named.id.describe("Request id (req-...) from request.list or request.open"),
    run: Named.run.describe("Paused workflow run id (when answering by run)"),
    answer: AnswerSchema.describe("Answer payload ({ids}, {text}, {form}, or {cancelled})"),
  })
  .refine(oneNamed, NAMED);

export const CancelInput = z
  .object({
    id: Named.id.describe("Request id (req-...) to cancel"),
    run: Named.run.describe("Workflow run id whose open request to cancel"),
    reason: z.string().optional().describe("Cancellation reason"),
    /**
     * Who cancels, for a handler that stands for an address of its own. A client is held to the
     * address it is bound to, as it is for a message: the payload does not change that.
     */
    by: Address.optional().describe("Cancelling party address"),
  })
  .refine(oneNamed, NAMED);

export const OpenInput = z.object({
  to: Address.optional().describe("Filter by addressee ({ kind: \"owner\" | ... })"),
  includeInput: z.boolean().optional().describe("Include full QuestionSchema and form definitions"),
  limit: z.number().int().min(1).max(100).optional().describe("Max open requests per page (default 20, max 100)"),
  cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
});

/**
 * What answering a request answers.
 *
 * An answer is accepted when it stands: it was written, or the same answer already stands.
 * An answer to a request that was cancelled or expired is not accepted, and says why.
 */
export const AnswerOutput = z.object({
  id: RequestId,
  /** Whether the answer stands. */
  accepted: z.boolean(),
  /** Why the answer does not stand: the request was over before it came. */
  reason: z.enum(["cancelled", "expired"]).optional(),
});

export const OpenRequest = z.object({
  answerPolicy: z.literal("owner-only").optional(),
  id: RequestId,
  to: Address,
  from: Address.optional(),
  question: z.string().min(1),
  title: z.string().min(1),
  kind: QuestionKindSchema,
  deadline: z.number().optional(),
  input: CompactQuestionSchema.optional(),
});
export type OpenRequest = z.infer<typeof OpenRequest>;

export const OpenOutput = z.object({
  requests: z.array(OpenRequest),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
});

/** What asking returns once the request is answered: the answer, with the id of the request, so a caller can find it again. */
export const AskAnswered = z.object({ id: RequestId, answer: AnswerSchema });

/** What asking returns outside a step: the request is made and still open; the caller reads or waits for the answer by its id. */
export const AskOpen = z.object({ id: RequestId, status: z.literal("open") });

/** What asking returns: the answer inside a step, the open request outside one. */
export const AskOutput = z.union([AskAnswered, AskOpen]);

/** The answer of an ask a step made: a step waits, so what it gets is always the answer. */
export function answeredBy(output: z.infer<typeof AskOutput>): z.infer<typeof AskAnswered> {
  if (!("answer" in output)) throw new Error(`the request "${output.id}" is still open`);
  return output;
}

export const requestCreate = actionRef("request.create", {
  description:
    "Create an open question or approval request without blocking, returning its id immediately. Poll or inspect via request.get.",
  input: AskInput,
  output: AskOpen,
});

export const requestAsk = actionRef("request.ask", {
  description:
    "Ask a typed question or approval request; waits durably inside workflows/handlers, or returns open id immediately over CLI/MCP.",
  input: AskInput,
  output: AskOutput,
});

export const requestAnswer = actionRef("request.answer", {
  description: "Submit the addressee's answer to an open request or paused workflow run.",
  input: AnswerInput,
  output: AnswerOutput,
});

export const requestCancel = actionRef("request.cancel", {
  description: "Cancel an open request as its asker or addressee.",
  input: CancelInput,
  output: z.object({ id: RequestId }),
});

export const requestOpen = actionRef("request.open", {
  description:
    "List open requests and paused decisions awaiting an answer. Omits full form schemas by default (limit 20); pass includeInput or use request.get.",
  input: OpenInput,
  output: OpenOutput,
});

/** How a request stands: waiting, or how it ended. */
export const RequestStatus = z.enum(["open", "answered", "cancelled", "expired"]);
export type RequestStatus = z.infer<typeof RequestStatus>;

/** The fields of a request that a list and a read both show. */
const GLANCE = {
  answerPolicy: z.literal("owner-only").optional(),
  status: RequestStatus,
  question: QuestionName,
  to: Address,
  from: Address.optional(),
  deadline: Deadline.optional(),
};

export const RequestListItem = z.object({
  id: RequestId,
  description: EntityDescription,
  ...GLANCE,
});

export const requestList = actionRef("request.list", {
  description:
    "List request summaries, newest first. Defaults to open requests (limit 20); pass status or allStatuses for history, and request.get for full input/answer.",
  input: z.object({
    status: RequestStatus.optional().describe("Filter by status (\"open\", \"answered\", \"cancelled\", \"expired\")"),
    allStatuses: z
      .boolean()
      .optional()
      .describe("Include both open and settled requests (conflicts with status)"),
    to: Address.optional().describe("Filter by addressee"),
    from: Address.optional().describe("Filter by asker address"),
    question: QuestionName.optional().describe("Filter by exact question name"),
    limit: z.number().int().min(1).max(100).optional().describe("Max requests per page (default 20, max 100)"),
    cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    items: z.array(RequestListItem),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

/** One request, whole (or compact summary when `description === input.title`). */
export const RequestEntity = z.object({
  id: RequestId,
  description: EntityDescription.optional(),
  ...GLANCE,
  /** What was asked: the question, whole (with default `allowOther: false`/`flavor: "plain"` omitted in summary). */
  input: CompactQuestionSchema,
  /** The answer, once there is one. */
  answer: AnswerSchema.optional(),
  /** Who answered or cancelled it, when the caller was bound to an address. */
  by: Address.optional(),
});
export type RequestEntity = z.infer<typeof RequestEntity>;

export const requestGet = actionRef("request.get", {
  description: "Read a request's full question schema, status, and settled answer by id or unique fragment.",
  input: z.object({
    id: IdText.describe("Request id (req-...) or unique fragment"),
    detail: z
      .enum(["summary", "full"])
      .optional()
      .describe("Include default option attributes and duplicated description"),
  }),
  output: RequestEntity,
});

export const requestFind = actionRef("request.find", {
  description:
    "Find the request id created by a handler invocation from its cause record id and question name.",
  input: z.object({
    /** The id of the record that caused the request. */
    cause: z.string().min(1).describe("Triggering journal record id"),
    /** The name of the question the request asked. */
    question: QuestionName.describe("Question name asked by the handler"),
  }),
  output: z.object({ id: RequestId.optional() }),
});

/** How an answer given to a resolve was found. */
export const ResolveInfo = z.object({
  how: z.string().min(1).optional(),
  area: z.string().min(1).optional(),
  source: z.string().min(1).optional(),
});

export const requestResolve = actionRef("request.resolve", {
  description:
    "Settle or pre-answer an open request through registered resolvers before notifying its addressee.",
  input: z.object({
    id: RequestId.describe("Request id (req-...) to resolve"),
    answer: AnswerSchema.optional().describe("Pre-supplied answer bypassing resolver lookup"),
    /** How the answer given here was found, kept apart from the answer. */
    info: ResolveInfo.optional().describe("Resolution provenance ({ how, area, source })"),
  }),
  output: z.object({ answered: z.boolean() }),
});

export const REQUEST_CREATE: ActionName = actionName("request.create");
export const REQUEST_ASK: ActionName = actionName("request.ask");
export const REQUEST_ANSWER: ActionName = actionName("request.answer");
export const REQUEST_CANCEL: ActionName = actionName("request.cancel");
export const REQUEST_OPEN: ActionName = actionName("request.open");
export const REQUEST_LIST: ActionName = actionName("request.list");
export const REQUEST_GET: ActionName = actionName("request.get");
export const REQUEST_RESOLVE: ActionName = actionName("request.resolve");
export const REQUEST_FIND: ActionName = actionName("request.find");
