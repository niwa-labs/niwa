// The requests cockpit module uses the canonical host action schemas directly without duplicating them.

import { expect, test } from "bun:test";

import { requestOpen } from "../src/actions.ts";

test("an open request keeps its deadline through the canonical schema", () => {
  const deadline = 1_790_000_000_000;
  const value = requestOpen.output.parse({ requests: [{
    id: "req-123456",
    question: "fixture.deadline",
    title: "When?",
    kind: "text",
    input: { kind: "text", title: "When?" },
    to: { kind: "owner" },
    deadline,
  }] });
  expect(value).toMatchObject({ requests: [{ deadline, title: "When?", kind: "text" }] });
});
