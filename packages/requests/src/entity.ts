/**
 * What `request.list` and `request.get` answer, built from the state of a request.
 */

import { DESCRIPTION_MAX, DESCRIPTION_MIN, EntityDescription } from "@niwa-labs/core";

import type { z } from "zod";

import { compactQuestion } from "./actions.ts";
import type { OpenRequest, RequestEntity, requestList } from "./actions.ts";
import type { Created, RequestState } from "./state.ts";

/** A request's title cut to what a list shows: one line, at most `DESCRIPTION_MAX` characters, an ellipsis where it was cut. */
function cutTo(text: string, max: number): string {
  if (text.length <= max) return text;
  let kept = "";
  for (const character of text) {
    if (kept.length + character.length > max - 1) break;
    kept += character;
  }
  return `${kept.trimEnd()}…`;
}

/**
 * The description of a request: the title the asker gave its question, on one line. A title too
 * short to read is put after the name of the question; when that is too short as well, the id of
 * the request is what is shown, so that a request already written never fails to be read.
 */
export function descriptionOf(created: Pick<Created, "id" | "question" | "input">): EntityDescription {
  const title = created.input.title.replace(/\s+/g, " ").trim();
  const named = `${created.question} ${title}`.trim();
  const shown = title.length >= DESCRIPTION_MIN ? title : named.length >= DESCRIPTION_MIN ? named : created.id;
  return EntityDescription.parse(cutTo(shown, DESCRIPTION_MAX));
}

/** The most bytes of a title a summary keeps inline. */
const TITLE_SUMMARY_BYTES = 256;

/**
 * The title a summary shows: a short title as it was given, a huge one cut with its full size and
 * how to read it whole, so a summary never carries a payload.
 */
export function displayTitleOf(created: Pick<Created, "id" | "input">): string {
  const title = created.input.title;
  const size = Buffer.byteLength(title);
  if (size <= TITLE_SUMMARY_BYTES) return title;
  return `${cutTo(title, 120)} (${String(size)} bytes; request.get ${created.id})`;
}

/** What `request.list` shows of a request at a glance. */
export function itemOf(state: RequestState): z.infer<typeof requestList.output>["items"][number] {
  const { created } = state;
  return {
    id: created.id,
    description: descriptionOf(created),
    status: state.status,
    question: created.question,
    to: created.to,
    ...(created.answerPolicy === undefined ? {} : { answerPolicy: created.answerPolicy }),
    ...(created.from === undefined ? {} : { from: created.from }),
    ...(created.deadline === undefined ? {} : { deadline: created.deadline }),
  };
}

/** What `request.open` returns for an open request, with optional compact `input`. */
export function openItemOf(created: Created, includeInput: boolean): OpenRequest {
  return {
    id: created.id,
    to: created.to,
    ...(created.answerPolicy === undefined ? {} : { answerPolicy: created.answerPolicy }),
    ...(created.from === undefined ? {} : { from: created.from }),
    question: created.question,
    title: displayTitleOf(created),
    kind: created.input.kind,
    ...(created.deadline === undefined ? {} : { deadline: created.deadline }),
    ...(includeInput ? { input: compactQuestion(created.input) } : {}),
  };
}

/** The whole request: what was asked, to whom, and how it stands. */
export function entityOf(state: RequestState, detail: "summary" | "full" = "summary"): z.infer<typeof RequestEntity> {
  const item = itemOf(state);
  const full = detail === "full";
  const includeDescription = full || item.description !== state.created.input.title;
  const { description, ...rest } = item;
  return {
    ...rest,
    ...(includeDescription ? { description } : {}),
    input: full ? state.created.input : compactQuestion(state.created.input),
    ...(state.status === "answered" ? { answer: state.answer } : {}),
    ...(state.status === "answered" || state.status === "cancelled"
      ? state.by === undefined
        ? {}
        : { by: state.by }
      : {}),
  };
}
