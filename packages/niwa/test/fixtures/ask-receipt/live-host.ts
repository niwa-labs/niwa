import { homedir } from "node:os";
import { join } from "node:path";

import { harnessId, harnessKind, machineId } from "@niwa-labs/harness";
import type { Harness } from "@niwa-labs/harness";
import { sessions } from "@niwa-labs/sessions";
import { createNiwa, openBoxes } from "@niwa-labs/testing";
import { workflow } from "@niwa-labs/workflow";

import { claudeCodeControl } from "@niwa-labs/harness-claude";

const home = process.argv[2];
if (!home) throw new Error("A test host home is required");

const instance: Harness = {
  id: harnessId("fake-harness"),
  kind: harnessKind("claude-code"),
  machine: machineId("machine-1"),
  home: join(homedir(), ".claude"),
  sides: {
    control: {
      start: true, resume: true, send: true, interrupt: false, ask: true, structuredOutput: true,
      launch: { model: true, effort: [], modes: [] }, tools: { niwaOnly: false, allow: false },
    },
  },
};
const niwa = createNiwa({ home });
niwa.use(sessions({
  sandbox: openBoxes(),
  harnesses: [{ instance, control: claudeCodeControl({ harness: "fake-harness", home: instance.home, model: "haiku" }) }],
}));
niwa.use(workflow({ harnesses: ["fake-harness"] }));
await niwa.serve();
