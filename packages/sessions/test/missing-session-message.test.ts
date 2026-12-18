import { describe, expect, test } from "bun:test";

import { isMissingSessionMessage } from "../src/ask.ts";

// A harness message that says it knows no such session is the only thing that lets a composite
// replace a session, so the reading of a message has to stay narrow: a harness that cannot find its
// own binary, a model file or a path is saying something else entirely.
describe("isMissingSessionMessage", () => {
  test("reads the ways a harness says it knows no such session", () => {
    expect(isMissingSessionMessage("Resource not found: session-1")).toBe(true);
    expect(isMissingSessionMessage("resource not found: native-7")).toBe(true);
    expect(isMissingSessionMessage("no such session: session-3")).toBe(true);
    expect(isMissingSessionMessage("Unknown session session-2")).toBe(true);
    expect(isMissingSessionMessage("session session-1 not found")).toBe(true);
    expect(isMissingSessionMessage("the session does not exist")).toBe(true);
    expect(isMissingSessionMessage("session session-4 was never persisted")).toBe(true);
    // The bare wording: a harness that has nothing to add says just this.
    expect(isMissingSessionMessage("Resource not found")).toBe(true);
    expect(isMissingSessionMessage("resource not found")).toBe(true);
  });

  test("never reads a missing file, model, path or binary as a missing session", () => {
    expect(isMissingSessionMessage("file not found: /tmp/agent/session-1.json")).toBe(false);
    expect(isMissingSessionMessage("ENOENT: no such file or directory, open 'session-1'")).toBe(false);
    expect(isMissingSessionMessage("model not found: session-model-7")).toBe(false);
    expect(isMissingSessionMessage("command not found")).toBe(false);
    expect(isMissingSessionMessage("resource not found: /opt/harness/bin/agent")).toBe(false);
    expect(isMissingSessionMessage("resource not found: agent.mjs")).toBe(false);
    expect(isMissingSessionMessage("the harness refused the question")).toBe(false);
    expect(isMissingSessionMessage("rate limit exceeded, try again later")).toBe(false);
  });
});
