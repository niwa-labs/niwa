import { afterEach, describe, expect, test } from "bun:test";
import { realpathSync, writeFileSync } from "node:fs";
import { symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";

import { grant, principalOf, record } from "@niwa-labs/core";
import type { ActionName, StoredRecord } from "@niwa-labs/core";
import { BUILTIN_WORKFLOW, plugin } from "@niwa-labs/plugin";
import {
  connect,
  createNiwa,
  eventually,
  kv,
  requests,
  tempDir,
  tempHome,
  timers,
  workflow,
} from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import { bind, decision, scriptedDecisionEngine } from "../src/index.ts";
import { defineDecision } from "../src/records.ts";

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
}, 60_000);

const TriggerEvent = record("sample.review.requested", z.object({ id: z.string(), summary: z.string() }));

const reviewSpec = defineDecision({
  name: "decision.sample.review.v1",
  description: "Estimate change risk and review path",
  state: z.strictObject({
    summary: z.string().min(1),
    files: z.array(z.string()),
  }),
  questions: {
    touchesAuth: { type: "noul", instructions: "Does this change affect access checks?" },
    route: {
      type: "choice",
      instructions: "Which review is most useful?",
      options: [
        ["schema", "Data model"],
        ["runtime", "Execution"],
        ["both", "Both"],
      ],
    },
    impact: {
      type: "score",
      instructions: "How wide is the impact?",
      levels: ["Local", "One package", "Multiple packages", "All installations"],
    },
  },
});

const SPEC_SOURCE = `
import { z } from "zod";
import { defineDecision } from "@niwa-labs/decision/records";

export const reviewSpec = defineDecision({
  name: "decision.sample.review.v1",
  description: "Estimate change risk and review path",
  state: z.strictObject({
    summary: z.string().min(1),
    files: z.array(z.string()),
  }),
  questions: {
    touchesAuth: { type: "noul", instructions: "Does this change affect access checks?" },
    route: {
      type: "choice",
      instructions: "Which review is most useful?",
      options: [
        ["schema", "Data model"],
        ["runtime", "Execution"],
        ["both", "Both"],
      ],
    },
    impact: {
      type: "score",
      instructions: "How wide is the impact?",
      levels: ["Local", "One package", "Multiple packages", "All installations"],
    },
  },
});
`;

async function finishedRuns(host: Host): Promise<StoredRecord[]> {
  return (await host.records.read()).filter((r) => r.type === "workflow.run.finished");
}

async function pausedRuns(host: Host): Promise<StoredRecord[]> {
  return (await host.records.read()).filter((r) => r.type === "workflow.run.paused");
}

describe("decision integration with real Niwa host, workflows, replay, and grants", () => {
  test("stored builtin workflow with explicit uses calls decide(), memoizes on resume/replay, and enforces grants", async () => {
    const home = await tempHome();
    homes.push(home);
    const scriptDir = await tempDir("decision-wf");
    await symlink(
      realpathSync(resolve(import.meta.dir, "../../workflow/node_modules")),
      join(scriptDir, "node_modules"),
      "dir",
    );

    const specFile = join(scriptDir, "spec.ts");
    const authorizedScript = join(scriptDir, "authorized.ts");
    const unauthorizedScript = join(scriptDir, "unauthorized.ts");

    writeFileSync(specFile, SPEC_SOURCE);

    // Builtin workflow WITH explicit grant in uses: ["decision.sample.review.v1"].
    writeFileSync(
      authorizedScript,
      `import { decide } from "@niwa-labs/decision/flow";
import { reviewSpec } from "./spec.ts";

export default workflow(
  {
    description: "Run typed decision and return extracted fields",
    on: ["sample.review.requested"],
    uses: ["decision.sample.review.v1"],
    output: z.union([
      z.strictObject({
        kind: z.literal("scored"),
        specHash: z.string(),
        yes: z.number(),
        choice: z.enum(["schema", "runtime", "both"]),
        score: z.number(),
        legend2: z.literal("Multiple packages"),
      }),
      z.strictObject({
        kind: z.literal("abstain"),
        reason: z.enum(["branches", "request"]),
      }),
    ]),
  },
  async (trigger, niwa) => {
    const data = trigger.data as { id: string; summary: string };
    const r = await decide(niwa, reviewSpec, { summary: data.summary, files: ["grant.ts"] }, { key: "review-v1" });
    if (r.kind !== "scored") return { kind: r.kind, reason: r.reason };
    return {
      kind: "scored" as const,
      specHash: r.meta.specHash,
      yes: r.answers.touchesAuth.yes,
      choice: r.answers.route.choice,
      score: r.answers.impact.score,
      legend2: r.answers.impact.legend["2"],
    };
  },
);
`,
    );

    // Builtin workflow WITHOUT decision.sample.review.v1 in uses -> MUST be denied at runtime!
    writeFileSync(
      unauthorizedScript,
      `import { decide } from "@niwa-labs/decision/flow";
import { reviewSpec } from "./spec.ts";

export default workflow(
  {
    description: "Unauthorized workflow attempting to call decision action",
    input: z.strictObject({ summary: z.string() }),
    uses: ["kv.get"],
    output: z.json(),
  },
  async (input, niwa) => {
    const r = await decide(niwa, reviewSpec, { summary: input.summary, files: [] }, { key: "unauth-v1" });
    return { kind: r.kind };
  },
);
`,
    );

    let engineCalls = 0;
    const eng = scriptedDecisionEngine(
      {
        id: "wf-engine",
        model: "wf-model",
        revision: "rev-1",
        maxInFlight: 2,
        timeoutMs: 2000,
        maxStateBytes: 4096,
        contextTokens: 4096,
      },
      async () => {
        engineCalls += 1;
        return {
          kind: "branches",
          requests: 1,
          items: [
            {
              key: "touchesAuth",
              observation: {
                kind: "distribution",
                probabilities: { yes: 0.75, no: 0.25 },
                diag: { ms: 3, evidence: { kind: "scripted" } },
              },
            },
            {
              key: "route",
              observation: {
                kind: "distribution",
                probabilities: { schema: 0.7, runtime: 0.2, both: 0.1 },
                diag: { ms: 4, evidence: { kind: "scripted" } },
              },
            },
            {
              key: "impact",
              observation: {
                kind: "distribution",
                probabilities: { "0": 0.1, "1": 0.3, "2": 0.35, "3": 0.25 },
                diag: { ms: 5, evidence: { kind: "scripted" } },
              },
            },
          ],
        };
      },
    );

    const shipper = plugin("shipper", (api) => {
      api.declare(TriggerEvent);
      api.offer(BUILTIN_WORKFLOW, {
        name: "authorized-review",
        file: authorizedScript,
        description: "Authorized decision workflow",
        triggers: [TriggerEvent],
      });
      api.offer(BUILTIN_WORKFLOW, {
        name: "unauthorized-review",
        file: unauthorizedScript,
        description: "Unauthorized decision workflow",
      });
    });

    const host = createNiwa({ home: home.path });
    host.use(kv(), requests(), timers([]), decision({ bindings: [bind(reviewSpec, eng)] }), shipper, workflow());
    await host.serve();
    hosts.push(host);

    // Wait for builtin installation to settle.
    await eventually(
      async () => {
        const listed = (await host.call("workflow.list" as ActionName, {} as never)) as {
          items: Array<{ id: string; builtin?: { name: string } }>;
        };
        const installs = (await host.call("workflow.installation.list" as ActionName, {} as never)) as {
          items: unknown[];
        };
        return listed.items.length === 2 && installs.items.length === 1;
      },
      30_000,
      "builtin workflows did not settle",
    );

    // 1. Emit trigger -> authorized builtin workflow runs decide() once and finishes.
    await host.emit(TriggerEvent, { id: "ev-1", summary: "Update grant validation" });
    await eventually(async () => (await finishedRuns(host)).length === 1, 30_000, "authorized workflow did not finish");

    const firstFinished = (await finishedRuns(host))[0]!.data as {
      run: string;
      outcome: { status: string; result?: Record<string, unknown> };
    };
    expect(firstFinished.outcome.status).toBe("done");
    expect(firstFinished.outcome.result).toEqual({
      kind: "scored",
      specHash: reviewSpec.hash,
      yes: 0.75,
      choice: "schema",
      score: 1.75,
      legend2: "Multiple packages",
    });
    expect(engineCalls).toBe(1);

    // 2. Resume the completed run -> journal step replay MUST NOT call the engine a second time!
    const resumed = (await host.call("workflow.resume" as ActionName, { run: firstFinished.run } as never)) as {
      run: string;
    };
    expect(resumed.run).not.toBe(firstFinished.run);
    await eventually(async () => (await finishedRuns(host)).length === 2, 30_000, "resumed run did not finish");
    const secondFinished = (await finishedRuns(host))[1]!.data as {
      outcome: { status: string; result?: Record<string, unknown> };
    };
    expect(secondFinished.outcome).toEqual(firstFinished.outcome);
    expect(engineCalls).toBe(1);

    // 3. Run the unauthorized builtin workflow (uses: ["kv.get"]) -> denied by host grant, 0 engine calls!
    const listed = (await host.call("workflow.list" as ActionName, {} as never)) as {
      items: Array<{ id: string; builtin?: { name: string } }>;
    };
    const unauthWf = listed.items.find((i) => i.builtin?.name === "unauthorized-review");
    expect(unauthWf).toBeDefined();
    await host.call(
      "workflow.start" as ActionName,
      { id: unauthWf!.id, args: { summary: "Should be denied" } } as never,
    );
    await eventually(
      async () => (await pausedRuns(host)).length >= 1,
      30_000,
      "unauthorized workflow should pause on grant denial",
    );
    expect(engineCalls).toBe(1);

    // 4. User-authored workflow declaring uses: ["decision.sample.review.v1"] is rejected by workflow.check (internal: true).
    const userScript = join(scriptDir, "user-attempt.ts");
    writeFileSync(
      userScript,
      `export default workflow({ uses: ["decision.sample.review.v1"], output: z.null() }, async () => null);\n`,
    );
    const check = (await host.call("workflow.check" as ActionName, { file: userScript } as never)) as {
      ok: boolean;
      errors: Array<{ message: string }>;
    };
    expect(check.ok).toBe(false);
    expect(check.errors.some((e) => e.message.includes("decision.sample.review.v1"))).toBe(true);

    // 5. Direct client authorization: client without grant is refused; client with explicit grant succeeds; wrong specHash is refused.
    const deniedToken = host.issueToken(principalOf("client", "untrusted"), { grant: grant(["kv.get"]) });
    const allowedToken = host.issueToken(principalOf("client", "trusted"), {
      grant: grant(["decision.sample.review.v1"]),
    });
    const deniedClient = await connect({ home: home.path, id: "agent:untrusted", token: deniedToken });
    const allowedClient = await connect({ home: home.path, id: "agent:trusted", token: allowedToken });
    try {
      await expect(
        deniedClient.call(reviewSpec.ref, reviewSpec.input({ summary: "blocked", files: [] })),
      ).rejects.toThrow();
      expect(engineCalls).toBe(1);

      // Wrong specHash rejected before reaching engine.
      await expect(
        allowedClient.call(
          "decision.sample.review.v1" as ActionName,
          { specHash: "0".repeat(64), state: { summary: "bad hash", files: [] } } as never,
        ),
      ).rejects.toThrow();
      expect(engineCalls).toBe(1);

      // Explicit grant + valid input succeeds.
      const direct = await allowedClient.call(reviewSpec.ref, reviewSpec.input({ summary: "allowed", files: [] }));
      expect(direct.kind).toBe("scored");
      expect(engineCalls).toBe(2);
    } finally {
      await deniedClient.close().catch(() => {});
      await allowedClient.close().catch(() => {});
    }
  }, 60_000);
});
