/**
 * What Grok Build's ACP server asks of its client during a turn, mapped to Niwa's reverse
 * permission questions (`session/request_permission`).
 *
 * Only once-only options (`allow_once`, `reject_once`) are offered to a human reviewer so Niwa
 * never silently installs durable harness-side permission grants outside its own control. When no
 * `reverse` handler is provided, an explicit fallback policy (`"allow"` or `"deny"`, defaulting to
 * `"deny"`) selects the matching option or cancels safely.
 */

import { z } from "zod";

import type { Answer, Question, QuestionOption } from "@niwa-labs/core";
import { OptionIdSchema, pickedOptions, stableJson } from "@niwa-labs/core";

/** What an answer to `session/request_permission` is, in ACP's wire shape. */
export type PermissionOutcome =
  | { readonly outcome: "selected"; readonly optionId: string }
  | { readonly outcome: "cancelled" };

/** Fallback permission policy when no `reverse` handler is installed on the session. */
export type GrokPermissionPolicy = "allow" | "deny";

/** A permission request, as a question, and how an answer to it goes back. */
export interface PermissionAsk {
  readonly question: Question;
  readonly outcomeOf: (answer: Answer) => PermissionOutcome;
}

const DETAIL_CHARS = 500;

const REJECT_ONLY: QuestionOption = {
  id: OptionIdSchema.parse("cancel"),
  label: "Cancel",
  flavor: "reject_once",
};

/** The outcome of a permission request that ends without an answer. */
export const CANCELLED: PermissionOutcome = { outcome: "cancelled" };

const OfferedSchema = z.object({
  optionId: z.string().min(1),
  name: z.string().optional(),
  kind: z.string().optional(),
});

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

function permissionParts(params: unknown) {
  const parsed = PermissionParamsSchema.safeParse(params);
  const { toolCall, options } = parsed.success ? parsed.data : { toolCall: {}, options: [] };
  const offered = options.flatMap((entry) => {
    const option = OfferedSchema.safeParse(entry);
    return option.success ? [option.data] : [];
  });
  return { toolCall, offered };
}

/** Map a `session/request_permission` payload into a Niwa `Question` and outcome resolver. */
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

/** Choose a permission outcome directly under a static fallback policy when no `reverse` handler is set. */
export function policyOutcome(params: unknown, policy: GrokPermissionPolicy): PermissionOutcome {
  const { offered } = permissionParts(params);
  if (policy === "allow") {
    const allow = offered.find((option) => option.kind === "allow_once");
    return allow === undefined ? CANCELLED : { outcome: "selected", optionId: allow.optionId };
  }
  const reject = offered.find((option) => option.kind === "reject_once");
  return reject === undefined ? CANCELLED : { outcome: "selected", optionId: reject.optionId };
}

function selectedOf(
  question: Question,
  answer: Answer,
  allowed: readonly QuestionOption[],
): PermissionOutcome {
  const picks = pickedOptions(question, answer);
  const picked = picks.length === 1 ? picks[0] : undefined;
  if (picked === undefined || !allowed.some((option) => option.id === picked.id)) return CANCELLED;
  return { outcome: "selected", optionId: picked.id };
}
