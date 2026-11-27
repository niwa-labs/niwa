/**
 * What DeepSeek's ACP bridge asks of its client in the middle of a turn, as niwa's common
 * questions ("reverse requests"). Pure mapping: the wiring (who is asked, when the wait is over,
 * what is written back) is the control side's.
 *
 * The bridge offers one-shot choices only. Its `approval/request` waterfall offers exactly two
 * options — `allow-once` (`allow_once`) and `reject-once` (`reject_once`) — and never infers a
 * durable grant from an unknown client response. So a lasting choice (`allow_always`,
 * `reject_always`) is never picked here either: only the once-only ones are offered to a person,
 * and only an explicit permission picks `allow_once`.
 *
 * The request itself carries the tool call and the options the bridge offered. Nothing else of the
 * agent's own protocol reaches niwa: DeepSeek's ACP bridge has no elicitation, no filesystem
 * request and no terminal request, and the permission it asks is the whole of what it asks.
 */

import { z } from "zod";

import type { Answer, Question, QuestionOption } from "@niwa-labs/core";
import { OptionIdSchema, pickedOptions, stableJson } from "@niwa-labs/core";

/**
 * What an answer to `session/request_permission` is, in the agent's words.
 *
 * `cancelled` is the refusal of the request itself: the agent is told nobody answered, so it must
 * not go on with the call. `selected` names one of the options the agent offered.
 */
export type PermissionOutcome =
  | { readonly outcome: "selected"; readonly optionId: string }
  | { readonly outcome: "cancelled" };

/** A permission request, as a question, and how an answer to it goes back. */
export interface PermissionAsk {
  readonly question: Question;
  readonly outcomeOf: (answer: Answer) => PermissionOutcome;
}

/** How much of a tool's input a question shows as its detail. */
const DETAIL_CHARS = 500;

/**
 * What a permission question holds when the agent offered nothing it could be answered with: the
 * only answer there is. It is never picked; the request ends as cancelled.
 */
const REJECT_ONLY: QuestionOption = { id: OptionIdSchema.parse("cancel"), label: "Cancel", flavor: "reject_once" };

/** The outcome of a permission request that ends without an answer. */
export const CANCELLED: PermissionOutcome = { outcome: "cancelled" };

/** One option the agent offered, as it comes. */
const OfferedSchema = z.object({
  optionId: z.string().min(1),
  name: z.string().optional(),
  kind: z.string().optional(),
});

/** The tool call of a permission request, as it comes. */
const ToolCallSchema = z.object({
  toolCallId: z.string().optional(),
  title: z.string().optional(),
  name: z.string().min(1).optional(),
  kind: z.string().min(1).optional(),
  rawInput: z.unknown().optional(),
  locations: z.array(z.object({ path: z.string() })).optional(),
});

const PermissionParamsSchema = z.object({
  toolCall: ToolCallSchema.catch({}).default({}),
  options: z.array(z.unknown()).default([]),
});

/** The pieces of a `session/request_permission` request. */
function permissionParts(params: unknown) {
  const parsed = PermissionParamsSchema.safeParse(params);
  const { toolCall, options } = parsed.success ? parsed.data : { toolCall: {}, options: [] };
  const offered = options.flatMap((entry) => {
    const option = OfferedSchema.safeParse(entry);
    return option.success ? [option.data] : [];
  });
  return { toolCall, offered };
}

/**
 * The question of a `session/request_permission` request, and how its answer goes back.
 *
 * The options the agent offered are the options a person picks, and only the once-only ones are
 * ever offered: DeepSeek's bridge offers no lasting choice, and niwa never sends one back.
 */
export function permissionAsk(params: unknown): PermissionAsk {
  const { toolCall, offered } = permissionParts(params);

  const title = toolCall.title ?? toolCall.name ?? "a tool";
  const once: QuestionOption[] = offered.flatMap((option) =>
    option.kind === "allow_once" || option.kind === "reject_once"
      ? [{ id: OptionIdSchema.parse(option.optionId), label: option.name ?? option.kind, flavor: option.kind }]
      : [],
  );
  const paths = toolCall.locations?.map((location) => location.path) ?? [];
  const question: Question = {
    kind: "permission",
    title,
    ...(toolCall.rawInput === undefined ? {} : { detail: stableJson(toolCall.rawInput).slice(0, DETAIL_CHARS) }),
    options: once.length === 0 ? [REJECT_ONLY] : once,
    subject: {
      ...(toolCall.name === undefined ? {} : { tool: toolCall.name }),
      kind: toolCall.kind ?? "other",
      target:
        paths.length > 0
          ? paths.join("\n")
          : toolCall.rawInput === undefined
            ? title
            : stableJson(toolCall.rawInput),
    },
  };
  return { question, outcomeOf: (answer) => selectedOf(question, answer, once) };
}

/**
 * The option an answer picked, when it is one of `allowed`: anything else, a cancel included,
 * cancels the request.
 */
function selectedOf(question: Question, answer: Answer, allowed: readonly QuestionOption[]): PermissionOutcome {
  const picks = pickedOptions(question, answer);
  const picked = picks.length === 1 ? picks[0] : undefined;
  if (picked === undefined || !allowed.some((option) => option.id === picked.id)) return CANCELLED;
  return { outcome: "selected", optionId: picked.id };
}
