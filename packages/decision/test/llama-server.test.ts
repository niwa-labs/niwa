import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { z } from "zod";
import { createNiwa, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import {
  LLAMA_MAX_RESPONSE_BYTES,
  LLAMA_SYSTEM_PROMPT,
  SYNTHETIC_1X1_PNG_BASE64,
  bind,
  decision,
  llamaServerDecisionEngine,
  runDecisionProbeBatch,
} from "../src/index.ts";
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
  name: "decision.llama.review.v1",
  description: "Three-question review decision",
  state: z.strictObject({
    summary: z.string().min(1),
    files: z.array(z.string()),
  }),
  questions: {
    touchesAuth: { type: "noul", instructions: "Touches access checks?" },
    route: {
      type: "choice",
      instructions: "Choose review path",
      options: [
        ["schema", "Data model"],
        ["runtime", "Execution"],
        ["both", "Both"],
      ],
    },
    impact: {
      type: "score",
      instructions: "Blast radius",
      levels: ["Local", "One package", "Multiple packages", "All installations"],
    },
  },
});

const singleChoiceSpec = defineDecision({
  name: "decision.llama.choice.v1",
  description: "Single choice decision",
  state: z.strictObject({ text: z.string() }),
  questions: {
    route: {
      type: "choice",
      instructions: "Pick one",
      options: [
        ["a", "Option A"],
        ["b", "Option B"],
      ],
    },
  },
});

function makeCompletionBody(opts: {
  model?: string;
  content: string;
  topLogprobs: Array<{ token: string; prob: number; bytes?: number[] }>;
  selectedLogprob?: number;
  selectedToken?: string;
  reasoningContent?: string;
  cacheN?: number;
  promptTokens?: number;
  promptMs?: number;
  predictedMs?: number;
  finishReason?: string;
  toolCalls?: unknown[];
}) {
  const top = opts.topLogprobs.map((e) => ({
    token: e.token,
    logprob: Math.log(e.prob),
    bytes: e.bytes ?? [...Buffer.from(e.token, "utf8")],
  }));
  const selEntry = top.find((e) => e.token === (opts.selectedToken ?? opts.content));
  const selLp = opts.selectedLogprob ?? selEntry?.logprob ?? Math.log(0.5);
  return {
    id: "cmpl-test",
    object: "chat.completion",
    model: opts.model ?? "test-llama",
    choices: [
      {
        index: 0,
        finish_reason: opts.finishReason ?? "length",
        message: {
          role: "assistant",
          content: opts.content,
          ...(opts.reasoningContent === undefined ? {} : { reasoning_content: opts.reasoningContent }),
          ...(opts.toolCalls === undefined ? {} : { tool_calls: opts.toolCalls }),
        },
        logprobs: {
          content: [
            {
              token: opts.selectedToken ?? opts.content,
              logprob: selLp,
              bytes: [...Buffer.from(opts.selectedToken ?? opts.content, "utf8")],
              top_logprobs: top,
            },
          ],
        },
      },
    ],
    usage: {
      prompt_tokens: opts.promptTokens ?? 120,
      completion_tokens: 1,
      total_tokens: (opts.promptTokens ?? 120) + 1,
    },
    timings: {
      cache_n: opts.cacheN ?? 0,
      prompt_n: opts.promptTokens ?? 120,
      prompt_ms: opts.promptMs ?? 12.5,
      predicted_ms: opts.predictedMs ?? 3.2,
    },
  };
}

describe("llamaServerDecisionEngine loopback HTTP tests", () => {
  test("dispatches 3 sequential POSTs with byte-identical prefix, exact logsumexp normalization, and cache_n telemetry", async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const baseUrl = startMockServer(async (req) => {
      expect(new URL(req.url).pathname).toBe("/v1/chat/completions");
      expect(req.headers.get("authorization")).toBe("Bearer secret-tok");
      const body = (await req.json()) as Record<string, unknown>;
      receivedBodies.push(body);
      const callNum = receivedBodies.length;

      // Questions are dispatched in deterministic sorted key order: impact, route, touchesAuth.
      if (callNum === 1) {
        // impact (4 score levels: A=0, B=1, C=2, D=3) -> 0.1, 0.3, 0.35, 0.25 scaled by 0.8 mass
        return Response.json(
          makeCompletionBody({
            content: "C",
            topLogprobs: [
              { token: "C", prob: 0.28 },
              { token: "B", prob: 0.24 },
              { token: "D", prob: 0.2 },
              { token: "A", prob: 0.08 },
              { token: "\n", prob: 0.05 },
            ],
            cacheN: 0,
            promptTokens: 140,
            promptMs: 25.0,
            predictedMs: 2.5,
          }),
        );
      }
      if (callNum === 2) {
        // route (3 choice options: A=schema, B=runtime, C=both)
        return Response.json(
          makeCompletionBody({
            content: "A",
            topLogprobs: [
              { token: "A", prob: 0.56 },
              { token: "B", prob: 0.16 },
              { token: "C", prob: 0.08 },
            ],
            cacheN: 95,
            promptTokens: 138,
            promptMs: 4.5,
            predictedMs: 2.1,
          }),
        );
      }
      // touchesAuth (noul: A=yes, B=no) — exact § 5.2 numerical example: masses 0.04 and 0.36 -> allowedTokenMass=0.40, (0.10, 0.90)
      return Response.json(
        makeCompletionBody({
          content: "B",
          topLogprobs: [
            { token: "B", prob: 0.36 },
            { token: "A", prob: 0.04 },
            { token: " ", prob: 0.5 },
          ],
          cacheN: 95,
          promptTokens: 130,
          promptMs: 3.1,
          predictedMs: 1.9,
        }),
      );
    });

    const eng = llamaServerDecisionEngine({
      id: "local-llama",
      model: "test-llama",
      revision: "rev-q8",
      baseUrl,
      credential: async () => "secret-tok",
      maxInFlight: 2,
      timeoutMs: 2000,
      maxStateBytes: 4096,
      contextTokens: 4096,
      template: "qev-labels-v2",
      vision: false,
    });

    const host = await makeHost([decision({ bindings: [bind(reviewSpec, eng)] })]);
    const res = await host.call(
      reviewSpec.ref,
      reviewSpec.input({ summary: "Fix grant checks", files: ["grant.ts"] }),
    );

    expect(receivedBodies).toHaveLength(3);
    // Verify exact shared prefix across all 3 requests & required llama-server parameters.
    const prefixes = receivedBodies.map((b) => {
      expect(b["stream"]).toBe(false);
      expect(b["max_tokens"]).toBe(1);
      expect(b["temperature"]).toBe(0);
      expect(b["logprobs"]).toBe(true);
      expect(b["top_logprobs"]).toBe(20);
      expect(b["cache_prompt"]).toBe(true);
      expect(b["chat_template_kwargs"]).toEqual({ enable_thinking: false });
      const msgs = b["messages"] as Array<{ role: string; content: string }>;
      expect(msgs[0]).toEqual({ role: "system", content: LLAMA_SYSTEM_PROMPT });
      const endTag = msgs[1]!.content.indexOf("</state>");
      expect(endTag).toBeGreaterThan(0);
      return msgs[1]!.content.slice(0, endTag + "</state>".length);
    });
    expect(prefixes[0]).toBe(prefixes[1]);
    expect(prefixes[1]).toBe(prefixes[2]);

    expect(res.kind).toBe("scored");
    expect(res.meta.requests).toBe(3);
    expect(res.meta.dispatch).toBe("per-question");
    if (res.kind === "scored") {
      // Exact § 5.2 check: 0.04 and 0.36 -> allowedTokenMass=0.40, yes=0.10, no=0.90, answer=false, conf=0.80.
      expect(res.answers.touchesAuth.yes).toBeCloseTo(0.1, 10);
      expect(res.answers.touchesAuth.no).toBeCloseTo(0.9, 10);
      expect(res.answers.touchesAuth.answer).toBe(false);
      expect(res.answers.touchesAuth.confidence).toBeCloseTo(0.8, 10);
      expect(res.diagnostics.touchesAuth.evidence).toEqual({
        kind: "token",
        allowedTokenMass: expect.closeTo(0.4, 10),
        selected: "B",
        topCount: 3,
      });
      expect(res.diagnostics.route.cacheN).toBe(95);
      expect(res.diagnostics.route.promptMs).toBe(4.5);
      expect(res.diagnostics.impact.promptTokens).toBe(140);
      expect(res.answers.route.choice).toBe("schema");
      expect(res.answers.route.probabilities.schema).toBeCloseTo(0.7, 10);
      expect(res.answers.impact.score).toBeCloseTo(1.75, 10);
    }
  });

  test("rejects thinking leaks, missing_label, duplicate tokens, ties, oversized body, model_mismatch, and context_overflow", async () => {
    let scenario = "thinking";
    const baseUrl = startMockServer(async () => {
      switch (scenario) {
        case "thinking":
          return Response.json(
            makeCompletionBody({
              content: "A",
              reasoningContent: "Let me think step by step...",
              topLogprobs: [
                { token: "A", prob: 0.8 },
                { token: "B", prob: 0.2 },
              ],
            }),
          );
        case "missing_label":
          return Response.json(
            makeCompletionBody({
              content: "A",
              topLogprobs: [
                { token: "A", prob: 0.9 },
                { token: "X", prob: 0.05 },
              ],
            }),
          );
        case "dup_token":
          return Response.json(
            makeCompletionBody({
              content: "A",
              topLogprobs: [
                { token: "A", prob: 0.5 },
                { token: "A", prob: 0.2 },
                { token: "B", prob: 0.2 },
              ],
            }),
          );
        case "dup_json_key":
          return new Response('{"model":"test-llama","model":"test-llama","choices":[]}', {
            headers: { "content-type": "application/json" },
          });
        case "tie":
          return Response.json(
            makeCompletionBody({
              content: "A",
              topLogprobs: [
                { token: "A", prob: 0.45 },
                { token: "B", prob: 0.45 },
              ],
            }),
          );
        case "oversized":
          return new Response("x".repeat(LLAMA_MAX_RESPONSE_BYTES + 1024), {
            headers: { "content-type": "application/json" },
          });
        case "model_mismatch":
          return Response.json(
            makeCompletionBody({
              model: "other-model",
              content: "A",
              topLogprobs: [
                { token: "A", prob: 0.8 },
                { token: "B", prob: 0.2 },
              ],
            }),
          );
        case "server_ctx_overflow":
          return new Response(JSON.stringify({ error: { type: "exceed_context_size_error", message: "n_ctx exceeded" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        case "redirect":
          return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } });
        case "whitespace_token":
          return Response.json(
            makeCompletionBody({
              content: " A",
              topLogprobs: [
                { token: " A", prob: 0.8 },
                { token: "A", prob: 0.1 },
                { token: "B", prob: 0.1 },
              ],
            }),
          );
        default:
          return new Response("{}", { status: 500 });
      }
    });

    const eng = llamaServerDecisionEngine({
      id: "llama-err",
      model: "test-llama",
      revision: "rev-1",
      baseUrl,
      maxInFlight: 2,
      timeoutMs: 2000,
      maxStateBytes: 4096,
      contextTokens: 512,
      template: "qev-labels-v2",
      vision: false,
    });
    const host = await makeHost([decision({ bindings: [bind(singleChoiceSpec, eng)] })]);

    const runCase = async (name: string) => {
      scenario = name;
      return host.call(singleChoiceSpec.ref, singleChoiceSpec.input({ text: "hello" }));
    };

    const expectBranchCode = (r: Awaited<ReturnType<typeof runCase>>, code: string) => {
      expect(r.kind).toBe("abstain");
      if (r.kind === "abstain" && r.reason === "branches") {
        expect(r.branches.route.kind).toBe("abstain");
        if (r.branches.route.kind === "abstain") expect(r.branches.route.diag.code).toBe(code as never);
      } else {
        throw new Error(`expected branches abstain with ${code}, got ${JSON.stringify(r)}`);
      }
    };
    const expectRequestCode = (r: Awaited<ReturnType<typeof runCase>>, code: string) => {
      expect(r.kind).toBe("abstain");
      if (r.kind === "abstain" && r.reason === "request") {
        expect(r.diag.code).toBe(code as never);
      } else {
        throw new Error(`expected request abstain with ${code}, got ${JSON.stringify(r)}`);
      }
    };

    expectBranchCode(await runCase("thinking"), "thinking");
    expectBranchCode(await runCase("missing_label"), "missing_label");
    expectBranchCode(await runCase("dup_token"), "bad_response");
    expectBranchCode(await runCase("dup_json_key"), "bad_response");
    expectBranchCode(await runCase("tie"), "ambiguous");
    expectBranchCode(await runCase("whitespace_token"), "invalid_token");

    const oversized = await runCase("oversized");
    expectBranchCode(oversized, "bad_response");
    if (oversized.kind === "abstain" && oversized.reason === "branches" && oversized.branches.route.kind === "abstain") {
      expect(oversized.branches.route.diag.limitBytes).toBe(LLAMA_MAX_RESPONSE_BYTES);
      expect(oversized.branches.route.diag.totalBytes).toBeGreaterThan(LLAMA_MAX_RESPONSE_BYTES);
    }

    expectRequestCode(await runCase("model_mismatch"), "model_mismatch");
    expectRequestCode(await runCase("server_ctx_overflow"), "context_overflow");
    expectRequestCode(await runCase("redirect"), "transport");

    // Pre-flight context_overflow (before hitting network).
    const preflightOverflow = await host.call(singleChoiceSpec.ref, singleChoiceSpec.input({ text: "w".repeat(2000) }));
    expectRequestCode(preflightOverflow, "context_overflow");
    expect(preflightOverflow.meta.requests).toBe(0);
  });

  test("preserves completed branches and marks unstarted branches deadline_exhausted on mid-batch timeout", async () => {
    let calls = 0;
    const baseUrl = startMockServer(async (req) => {
      calls += 1;
      await req.text();
      if (calls === 1) {
        // First question ("impact") succeeds quickly.
        return Response.json(
          makeCompletionBody({
            content: "B",
            topLogprobs: [
              { token: "A", prob: 0.1 },
              { token: "B", prob: 0.6 },
              { token: "C", prob: 0.2 },
              { token: "D", prob: 0.1 },
            ],
          }),
        );
      }
      // Second question ("route") exceeds the shared 180ms batch deadline.
      await Bun.sleep(500);
      return Response.json(
        makeCompletionBody({
          content: "A",
          topLogprobs: [
            { token: "A", prob: 0.7 },
            { token: "B", prob: 0.2 },
            { token: "C", prob: 0.1 },
          ],
        }),
      );
    });

    const eng = llamaServerDecisionEngine({
      id: "llama-timeout",
      model: "test-llama",
      revision: "rev-1",
      baseUrl,
      maxInFlight: 2,
      timeoutMs: 180,
      maxStateBytes: 4096,
      contextTokens: 4096,
      template: "qev-labels-v2",
      vision: false,
    });
    const host = await makeHost([decision({ bindings: [bind(reviewSpec, eng)] })]);
    const res = await host.call(reviewSpec.ref, reviewSpec.input({ summary: "partial", files: [] }));

    // 3rd question ("touchesAuth") must NEVER have been sent.
    expect(calls).toBe(2);
    expect(res.kind).toBe("abstain");
    if (res.kind === "abstain" && res.reason === "branches") {
      expect(res.branches.impact.kind).toBe("scored");
      expect(res.branches.route.kind).toBe("abstain");
      if (res.branches.route.kind === "abstain") expect(res.branches.route.diag.code).toBe("timeout");
      expect(res.branches.touchesAuth.kind).toBe("abstain");
      if (res.branches.touchesAuth.kind === "abstain") {
        expect(res.branches.touchesAuth.diag.code).toBe("deadline_exhausted");
      }
    } else {
      throw new Error(`expected partial branches abstain, got ${JSON.stringify(res)}`);
    }
  });

  test("validates endpoint URLs and supports multimodal PNG prefix", async () => {
    expect(() =>
      llamaServerDecisionEngine({
        id: "bad-url",
        model: "m",
        revision: "r",
        baseUrl: "http://user:pass@127.0.0.1:8080",
        maxInFlight: 1,
        timeoutMs: 1000,
        maxStateBytes: 1024,
        contextTokens: 1024,
        template: "qev-labels-v2",
        vision: false,
      }),
    ).toThrow(/userinfo/);

    expect(() =>
      llamaServerDecisionEngine({
        id: "bad-q",
        model: "m",
        revision: "r",
        baseUrl: "http://127.0.0.1:8080?x=1",
        maxInFlight: 1,
        timeoutMs: 1000,
        maxStateBytes: 1024,
        contextTokens: 1024,
        template: "qev-labels-v2",
        vision: false,
      }),
    ).toThrow(/query/);

    let sawImageUrl = "";
    const baseUrl = startMockServer(async (req) => {
      const body = (await req.json()) as { messages: Array<{ content: unknown }> };
      const parts = body.messages[1]!.content as Array<{ type: string; image_url?: { url: string } }>;
      expect(Array.isArray(parts)).toBe(true);
      expect(parts[0]!.type).toBe("image_url");
      sawImageUrl = parts[0]!.image_url!.url;
      return Response.json(
        makeCompletionBody({
          content: "A",
          topLogprobs: [
            { token: "A", prob: 0.75 },
            { token: "B", prob: 0.25 },
          ],
        }),
      );
    });

    const pngBytes = Uint8Array.from(Buffer.from(SYNTHETIC_1X1_PNG_BASE64, "base64"));
    const pngDigest = `sha256:${createHash("sha256").update(pngBytes).digest("hex")}`;

    const eng = llamaServerDecisionEngine({
      id: "llama-vision",
      model: "test-llama",
      revision: "rev-1",
      baseUrl,
      maxInFlight: 1,
      timeoutMs: 2000,
      maxStateBytes: 4096,
      contextTokens: 4096,
      template: "qev-labels-v2",
      vision: true,
    });

    const host = await makeHost([
      decision({
        bindings: [bind(singleChoiceSpec, eng)],
        resolveImage: async () => pngBytes,
      }),
    ]);

    const res = await host.call(
      singleChoiceSpec.ref,
      singleChoiceSpec.input({ text: "image" }, [{ digest: pngDigest, mime: "image/png", size: pngBytes.byteLength }]),
    );
    expect(res.kind).toBe("scored");
    expect(sawImageUrl).toBe(`data:image/png;base64,${SYNTHETIC_1X1_PNG_BASE64}`);
  });

  test("runDecisionProbeBatch reports inventory, inference telemetry, 501 systemone, and never leaks secrets", async () => {
    let completionsSeen = 0;
    const baseUrl = startMockServer(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/health") return Response.json({ status: "ok" });
      if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "probe-model" }] });
      if (url.pathname === "/props") {
        return Response.json({
          build_info: "b12345",
          total_slots: 4,
          default_generation_settings: { n_ctx: 8192 },
          modalities: { vision: true },
        });
      }
      if (url.pathname === "/slots") return Response.json([{ id: 0, n_ctx: 8192 }]);
      if (url.pathname === "/v1/systemone") return new Response("not implemented", { status: 501 });
      if (url.pathname === "/v1/chat/completions") {
        completionsSeen += 1;
        const body = (await req.json()) as { messages: Array<{ content: unknown }> };
        const userText =
          typeof body.messages[1]!.content === "string"
            ? body.messages[1]!.content
            : (body.messages[1]!.content as Array<{ text?: string }>).find((p) => p.text !== undefined)?.text ?? "";
        const letters = userText.includes("D.")
          ? ["A", "B", "C", "D"]
          : userText.includes("C.")
            ? ["A", "B", "C"]
            : ["A", "B"];
        const top = letters.map((token, idx) => ({
          token,
          prob: idx === 0 ? 0.6 : 0.3 / (letters.length - 1),
        }));
        return Response.json(
          makeCompletionBody({
            model: "probe-model",
            content: "A",
            topLogprobs: top,
            cacheN: completionsSeen > 1 ? 80 : 0,
          }),
        );
      }
      return new Response("not found", { status: 404 });
    });

    const report = await runDecisionProbeBatch({
      baseUrl,
      model: "probe-model",
      revision: "rev-probe",
      credential: async () => "SUPER_SECRET_TOKEN_VALUE",
      mode: "full",
      timeoutMs: 2000,
    });

    expect(report.serverReady).toBe(true);
    expect(report.inferenceReady).toBe(true);
    expect(report.visionReady).toBe(true);
    expect(report.systemOneAvailable).toBe(false);
    expect(report.inventory.buildInfo).toBe("b12345");
    expect(report.inventory.totalSlots).toBe(4);
    expect(report.inventory.contextPerSlot).toBe(8192);

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("SUPER_SECRET_TOKEN_VALUE");

    const q2 = report.scenarios.find((s) => s.id === "qev_v2_prefix_cache_q2");
    expect(q2?.status).toBe("pass");
    expect(q2?.cacheN).toBe(80);
    const strict = report.scenarios.find((s) => s.id === "strict_decoder_verification");
    expect(strict?.status).toBe("pass");
  });

  test("runDecisionProbeBatch in startup mode marks dependent probes not_run after primary POST timeout", async () => {
    let completionsCalls = 0;
    const baseUrl = startMockServer(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/health") return Response.json({ status: "ok" });
      if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "slow-model" }] });
      if (url.pathname === "/props") return Response.json({ total_slots: 2, modalities: { vision: false } });
      if (url.pathname === "/slots") return Response.json([{ id: 0, n_ctx: 4096 }]);
      if (url.pathname === "/v1/systemone") return new Response("not implemented", { status: 501 });
      if (url.pathname === "/v1/chat/completions") {
        completionsCalls += 1;
        await Bun.sleep(500);
        return Response.json({});
      }
      return new Response("not found", { status: 404 });
    });

    const report = await runDecisionProbeBatch({
      baseUrl,
      model: "slow-model",
      mode: "startup",
      timeoutMs: 120,
    });

    expect(report.serverReady).toBe(true);
    expect(report.inferenceReady).toBe(false);
    expect(report.visionReady).toBeNull();
    expect(report.systemOneAvailable).toBe(false);
    expect(completionsCalls).toBe(1);
    expect(report.scenarios.find((s) => s.id === "qev_v2_noul_positive")?.code).toBe("timeout");
    expect(report.scenarios.find((s) => s.id === "qev_v2_prefix_cache_q2")?.status).toBe("not_run");
    expect(report.scenarios.find((s) => s.id === "qev_v2_choice")?.status).toBe("not_run");
    expect(report.scenarios.find((s) => s.id === "qev_v2_score")?.status).toBe("not_run");
  });
});
