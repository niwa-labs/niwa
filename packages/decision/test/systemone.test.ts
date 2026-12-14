import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { createNiwa, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import {
  bind,
  decision,
  systemOneDecisionEngine,
} from "../src/index.ts";
import type { Batch, Observations, SystemOneCodec } from "../src/index.ts";
import { defineDecision } from "../src/records.ts";

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const server of servers.splice(0)) server.stop(true);
  for (const home of homes.splice(0)) await home.cleanup();
});

function startMockServer(handler: (req: Request) => Response | Promise<Response>): string {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: handler,
  });
  servers.push(server);
  return `http://127.0.0.1:${String(server.port)}`;
}

async function makeHost(plugins: Parameters<Host["use"]>) {
  const home = await tempHome();
  homes.push(home);
  const host = createNiwa({ home: home.path });
  host.use(...plugins);
  await host.serve();
  hosts.push(host);
  return host;
}

const reviewSpec = defineDecision({
  name: "decision.native.review.v1",
  description: "Native batch three-question decision",
  state: z.strictObject({
    summary: z.string().min(1),
    files: z.array(z.string()),
  }),
  questions: {
    touchesAuth: { type: "noul", instructions: "Touches auth?" },
    route: {
      type: "choice",
      instructions: "Choose route",
      options: [
        ["schema", "Schema"],
        ["runtime", "Runtime"],
        ["both", "Both"],
      ],
    },
    impact: {
      type: "score",
      instructions: "Impact scale",
      levels: ["Local", "One package", "Multiple packages", "All installations"],
    },
  },
});

/** Test-only batch codec representing a generic `{ state, questions } -> { results }` wire format. */
function testBatchCodec(dialect = "test-batch-v1"): SystemOneCodec {
  return {
    dialect,
    capabilities: {
      types: ["noul", "choice", "score"],
      images: false,
      maxOptions: 20,
      maxQuestions: 32,
    },
    encode(batch: Batch) {
      return {
        spec: batch.name,
        specHash: batch.specHash,
        // Decode canonical JSON back to structured state to avoid double JSON encoding.
        state: JSON.parse(batch.stateJson) as unknown,
        questions: batch.questions.map((q) => ({ key: q.key, question: q.question })),
      };
    },
    decode(body: unknown, _batch: Batch, timing): Observations {
      if (typeof body !== "object" || body === null || !Array.isArray((body as { results?: unknown }).results)) {
        return { kind: "request_error", requests: 1, timing, diag: { ...timing, code: "bad_response" } };
      }
      const rawResults = (body as { results: unknown[] }).results;
      const items = rawResults.map((entry) => {
        const rec = entry as {
          key: string;
          probabilities?: Record<string, number>;
          evidenceKind?: string;
          dialect?: string;
        };
        if (rec.probabilities === undefined) {
          return {
            key: rec.key,
            observation: { kind: "abstain" as const, diag: { ...timing, code: "invalid_distribution" as const } },
          };
        }
        return {
          key: rec.key,
          observation: {
            kind: "distribution" as const,
            probabilities: rec.probabilities,
            diag: {
              ...timing,
              evidence:
                rec.evidenceKind === "token"
                  ? ({ kind: "token" as const, allowedTokenMass: 1, selected: "A", topCount: 2 } as const)
                  : ({ kind: "native" as const, dialect: rec.dialect ?? dialect } as const),
            },
          },
        };
      });
      return { kind: "branches", requests: 1, timing, items };
    },
  };
}

describe("systemOneDecisionEngine loopback batch tests", () => {
  test("sends 1 HTTP POST for 3 questions and returns native evidence with identical answers", async () => {
    let posts = 0;
    let receivedPayload: Record<string, unknown> | undefined;

    const baseUrl = startMockServer(async (req) => {
      posts += 1;
      expect(new URL(req.url).pathname).toBe("/v1/batch-eval");
      expect(req.headers.get("authorization")).toBe("Bearer native-secret");
      receivedPayload = (await req.json()) as Record<string, unknown>;
      return Response.json({
        results: [
          { key: "touchesAuth", probabilities: { yes: 0.75, no: 0.25 } },
          { key: "route", probabilities: { schema: 0.7, runtime: 0.2, both: 0.1 } },
          { key: "impact", probabilities: { "0": 0.1, "1": 0.3, "2": 0.35, "3": 0.25 } },
        ],
      });
    });

    const eng = systemOneDecisionEngine({
      id: "native-1",
      model: "native-model",
      revision: "rev-native-1",
      baseUrl,
      path: "/v1/batch-eval",
      codec: testBatchCodec("acme-native-v1"),
      credential: async () => "native-secret",
      maxInFlight: 2,
      timeoutMs: 2000,
      maxStateBytes: 4096,
      contextTokens: 4096,
    });

    const host = await makeHost([decision({ bindings: [bind(reviewSpec, eng)] })]);
    const res = await host.call(
      reviewSpec.ref,
      reviewSpec.input({ summary: "Check permissions", files: ["acl.ts"] }),
    );

    expect(posts).toBe(1);
    expect(receivedPayload?.["state"]).toEqual({ files: ["acl.ts"], summary: "Check permissions" });
    expect(res.kind).toBe("scored");
    expect(res.meta.requests).toBe(1);
    expect(res.meta.dispatch).toBe("batch");
    expect(res.meta.provider).toBe("systemone");
    expect(res.meta.timing?.httpStatus).toBe(200);
    if (res.kind === "scored") {
      expect(res.answers.touchesAuth).toEqual({
        type: "noul",
        yes: 0.75,
        no: 0.25,
        answer: true,
        confidence: 0.5,
      });
      expect(res.answers.route.choice).toBe("schema");
      expect(res.answers.impact.score).toBeCloseTo(1.75, 10);
      expect(res.diagnostics.route.evidence).toEqual({ kind: "native", dialect: "acme-native-v1" });
    }
  });

  test("marks missing branch as missing_answer, invalid distribution as invalid_distribution, and spoofed evidence as protocol_mismatch", async () => {
    let mode: "missing" | "bad_dist" | "spoofed" | "dup_json" | "http_501" = "missing";
    const baseUrl = startMockServer(async () => {
      if (mode === "missing") {
        return Response.json({
          results: [
            { key: "touchesAuth", probabilities: { yes: 0.8, no: 0.2 } },
            { key: "impact", probabilities: { "0": 0.25, "1": 0.25, "2": 0.25, "3": 0.25 } },
          ],
        });
      }
      if (mode === "bad_dist") {
        return Response.json({
          results: [
            { key: "touchesAuth", probabilities: { yes: 0.8, no: 0.5 } }, // sum = 1.3 -> invalid_distribution
            { key: "route", probabilities: { schema: 0.7, runtime: 0.2, both: 0.1 } },
            { key: "impact", probabilities: { "0": 1, "1": 0, "2": 0, "3": 0 } },
          ],
        });
      }
      if (mode === "spoofed") {
        return Response.json({
          results: [
            { key: "touchesAuth", probabilities: { yes: 0.8, no: 0.2 }, evidenceKind: "token" },
            { key: "route", probabilities: { schema: 0.7, runtime: 0.2, both: 0.1 } },
            { key: "impact", probabilities: { "0": 1, "1": 0, "2": 0, "3": 0 } },
          ],
        });
      }
      if (mode === "dup_json") {
        return new Response('{"results":[],"results":[]}', {
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not implemented", { status: 501 });
    });

    const eng = systemOneDecisionEngine({
      id: "native-err",
      model: "native-model",
      revision: "rev-1",
      baseUrl,
      path: "/v1/batch-eval",
      codec: testBatchCodec("acme-native-v1"),
      maxInFlight: 2,
      timeoutMs: 2000,
      maxStateBytes: 4096,
      contextTokens: 4096,
    });

    const host = await makeHost([decision({ bindings: [bind(reviewSpec, eng)] })]);
    const state = { summary: "x", files: [] };

    const r1 = await host.call(reviewSpec.ref, reviewSpec.input(state));
    expect(r1.kind === "abstain" && r1.reason === "branches").toBe(true);
    if (r1.kind === "abstain" && r1.reason === "branches") {
      expect(r1.branches.touchesAuth.kind).toBe("scored");
      expect(r1.branches.route.kind === "abstain" && r1.branches.route.diag.code === "missing_answer").toBe(true);
    }

    mode = "bad_dist";
    const r2 = await host.call(reviewSpec.ref, reviewSpec.input(state));
    expect(r2.kind === "abstain" && r2.reason === "branches").toBe(true);
    if (r2.kind === "abstain" && r2.reason === "branches") {
      expect(
        r2.branches.touchesAuth.kind === "abstain" && r2.branches.touchesAuth.diag.code === "invalid_distribution",
      ).toBe(true);
      expect(r2.branches.route.kind).toBe("scored");
    }

    mode = "spoofed";
    const r3 = await host.call(reviewSpec.ref, reviewSpec.input(state));
    expect(r3.kind === "abstain" && r3.reason === "branches").toBe(true);
    if (r3.kind === "abstain" && r3.reason === "branches") {
      expect(
        r3.branches.touchesAuth.kind === "abstain" && r3.branches.touchesAuth.diag.code === "protocol_mismatch",
      ).toBe(true);
    }

    mode = "dup_json";
    const r4 = await host.call(reviewSpec.ref, reviewSpec.input(state));
    expect(r4.kind === "abstain" && r4.reason === "request" && r4.diag.code === "bad_response").toBe(true);

    mode = "http_501";
    const r5 = await host.call(reviewSpec.ref, reviewSpec.input(state));
    expect(r5.kind === "abstain" && r5.reason === "request" && r5.diag.code === "protocol_mismatch").toBe(true);
  });
});
