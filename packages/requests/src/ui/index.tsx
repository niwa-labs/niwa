/** UI module entry for `@niwa-labs/requests`. */

import type { UiModuleBundle } from "@niwa-labs/ui";

import { RequestsInboxScreen } from "./inbox.tsx";
import { RequestDetailScreen } from "./request.tsx";

export { RequestsInboxScreen } from "./inbox.tsx";
export { RequestDetailScreen } from "./request.tsx";
export { AnswerForm } from "./answer-form.tsx";
export { addressText, answerOf, EMPTY, otherAnswer, subjectLines } from "./answers.ts";
export type { Built, Filled, SubjectLine } from "./answers.ts";
export { readFields, SchemaFields, type FormSchema } from "./schema-fields.tsx";

const bundle: UiModuleBundle = {
  id: "requests",
  screens: {
    "requests.inbox": RequestsInboxScreen,
    "requests.request": RequestDetailScreen,
  },
};

export default bundle;
