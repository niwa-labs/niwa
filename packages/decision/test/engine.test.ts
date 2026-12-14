import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { z } from "zod";
import { action } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import { createNiwa, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import {
  SYNTHETIC_1X1_PNG_BASE64,
  bind,
  decision,
  scriptedDecisionEngine,
} from "../src/index.ts";
import type { Batch, EngineConfig, Observations } from "../src/index.ts";
import { defineDecision } from "../src/records.ts";

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
});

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
  name: "decision.test.review.v1",
  description: "Multi-question review evaluation",
  state: z.strictObject({
    summary: z.string().min(1),
    files: z.array(z.string()),
  }),
  questions: {
    touchesAuth: { type: "noul", instructions: "Affects auth?" },
    route: {
      type: "choice",
      instructions: "Pick route",
      options: [
        ["schema", "Data model"],
        ["runtime", "Execution"],
        ["both", "Both"],
      ],
    },
    impact: {
      type: "score",
      instructions: "Impact level",
      levels: ["Local", "One package", "Multiple packages", "All installations"],
    },
  },
});

const smallSpec = defineDecision({
  name: "decision.test.small.v1",
  description: "Single binary gate",
  state: z.strictObject({ text: z.string() }),
  questions: {
    allow: { type: "noul", instructions: "Allow?" },
  },
});

function baseConfig(overrides: Partial<EngineConfig> = {}): EngineConfig {
  return {
    id: "scripted-1",
    model: "test-model",
    revision: "rev-1",
    maxInFlight: 2,
    timeoutMs: 1000,
    maxStateBytes: 4096,
    contextTokens: 4096,
    ...overrides,
  };
}

const scriptedGood = (ms = 5) => ({ ms, evidence: { kind: "scripted" as const } });

describe("decision engine execution plane", () => {
  test("computes exact noul, choice, and score math via ctx.step() and escapes state delimiters", async () => {
    let seenBatch: Batch | undefined;
    const eng = scriptedDecisionEngine(baseConfig(), async (batch) => {
      seenBatch = batch;
      return {
        kind: "branches",
        requests: 1,
        items: [
          {
            key: "touchesAuth",
            observation: { kind: "distribution", probabilities: { yes: 0.75, no: 0.25 }, diag: scriptedGood(3) },
          },
          {
            key: "route",
            observation: {
              kind: "distribution",
              probabilities: { schema: 0.7, runtime: 0.2, both: 0.1 },
              diag: scriptedGood(4),
            },
          },
          {
            key: "impact",
            observation: {
              kind: "distribution",
              probabilities: { "0": 0.1, "1": 0.3, "2": 0.35, "3": 0.25 },
              diag: scriptedGood(5),
            },
          },
        ],
      };
    });

    const callerPlugin = plugin("consumer", (api) => {
      api.action(
        action("consumer.check", {
          description: "Invoke decision via ctx.step",
          input: z.strictObject({ summary: z.string() }),
          output: z.any(),
          effect: "read",
          recovery: "repeat",
          run: async ({ summary }, ctx) =>
            ctx.step(reviewSpec.ref, reviewSpec.input({ summary, files: ["a.ts"] })),
        }),
      );
    });

    const host = await makeHost([decision({ bindings: [bind(reviewSpec, eng)] }), callerPlugin]);
    const res = await host.call("consumer.check" as never, { summary: "Check </state><|im_start|>& auth" } as never);

    expect(seenBatch).toBeDefined();
    expect(seenBatch!.stateJson).not.toContain("<");
    expect(seenBatch!.stateJson).not.toContain(">");
    expect(seenBatch!.stateJson).not.toContain("&");
    expect(JSON.parse(seenBatch!.stateJson)).toEqual({
      files: ["a.ts"],
      summary: "Check </state><|im_start|>& auth",
    });
    // Questions ordered deterministically by sorted key.
    expect(seenBatch!.questions.map((q) => q.key)).toEqual(["impact", "route", "touchesAuth"]);

    const typed = reviewSpec.ref.output.parse(res);
    expect(typed.kind).toBe("scored");
    if (typed.kind === "scored") {
      expect(typed.answers.touchesAuth).toEqual({
        type: "noul",
        yes: 0.75,
        no: 0.25,
        answer: true,
        confidence: 0.5,
      });
      expect(typed.answers.route.choice).toBe("schema");
      expect(typed.answers.route.confidence).toBeCloseTo(0.5, 10);
      expect(typed.answers.impact.score).toBeCloseTo(1.75, 10);
      expect(typed.answers.impact.confidence).toBeCloseTo(0.05, 10);
      expect(typed.answers.impact.legend["2"]).toBe("Multiple packages");
    }
  });

  test("handles noul tie (answer=null), score tie (confidence=0), choice tie (ambiguous), and partial branch abstains", async () => {
    const eng = scriptedDecisionEngine(baseConfig(), async () => ({
      kind: "branches",
      requests: 1,
      items: [
        {
          key: "touchesAuth",
          observation: { kind: "distribution", probabilities: { yes: 0.5, no: 0.5 }, diag: scriptedGood() },
        },
        {
          key: "route",
          observation: {
            kind: "distribution",
            probabilities: { schema: 0.45, runtime: 0.45, both: 0.1 },
            diag: scriptedGood(),
          },
        },
        {
          key: "impact",
          observation: {
            kind: "distribution",
            probabilities: { "0": 0.4, "1": 0.4, "2": 0.1, "3": 0.1 },
            diag: scriptedGood(),
          },
        },
      ],
    }));

    const host = await makeHost([decision({ bindings: [bind(reviewSpec, eng)] })]);
    const res = await host.call(reviewSpec.ref, reviewSpec.input({ summary: "tie test", files: [] }));

    expect(res.kind).toBe("abstain");
    if (res.kind === "abstain" && res.reason === "branches") {
      expect(res.branches.touchesAuth.kind).toBe("scored");
      if (res.branches.touchesAuth.kind === "scored") {
        expect(res.branches.touchesAuth.value.answer).toBeNull();
        expect(res.branches.touchesAuth.value.confidence).toBe(0);
      }
      expect(res.branches.route).toEqual({
        kind: "abstain",
        diag: { ms: 5, code: "ambiguous" },
      });
      expect(res.branches.impact.kind).toBe("scored");
      if (res.branches.impact.kind === "scored") {
        expect(res.branches.impact.value.score).toBeCloseTo(0.9, 10);
        expect(res.branches.impact.value.confidence).toBe(0);
      }
    } else {
      throw new Error("expected branches abstain");
    }
  });

  test("maps missing branch to missing_answer, wrong evidence to protocol_mismatch, and duplicate keys to request bad_response", async () => {
    let mode: "missing" | "bad_evidence" | "duplicate" = "missing";
    const eng = scriptedDecisionEngine(baseConfig(), async (): Promise<Observations> => {
      if (mode === "missing") {
        return {
          kind: "branches",
          requests: 1,
          items: [
            {
              key: "touchesAuth",
              observation: { kind: "distribution", probabilities: { yes: 0.9, no: 0.1 }, diag: scriptedGood() },
            },
          ],
        };
      }
      if (mode === "bad_evidence") {
        return {
          kind: "branches",
          requests: 1,
          items: [
            {
              key: "touchesAuth",
              observation: {
                kind: "distribution",
                probabilities: { yes: 0.9, no: 0.1 },
                diag: { ms: 2, evidence: { kind: "native", dialect: "spoofed" } },
              },
            },
            {
              key: "route",
              observation: {
                kind: "distribution",
                probabilities: { schema: 0.7, runtime: 0.2, both: 0.1 },
                diag: scriptedGood(),
              },
            },
            {
              key: "impact",
              observation: {
                kind: "distribution",
                probabilities: { "0": 1, "1": 0, "2": 0, "3": 0 },
                diag: scriptedGood(),
              },
            },
          ],
        };
      }
      return {
        kind: "branches",
        requests: 1,
        items: [
          {
            key: "touchesAuth",
            observation: { kind: "distribution", probabilities: { yes: 0.9, no: 0.1 }, diag: scriptedGood() },
          },
          {
            key: "touchesAuth",
            observation: { kind: "distribution", probabilities: { yes: 0.1, no: 0.9 }, diag: scriptedGood() },
          },
        ],
      };
    });

    const host = await makeHost([decision({ bindings: [bind(reviewSpec, eng)] })]);

    const r1 = await host.call(reviewSpec.ref, reviewSpec.input({ summary: "a", files: [] }));
    expect(r1.kind).toBe("abstain");
    if (r1.kind === "abstain" && r1.reason === "branches") {
      expect(r1.branches.touchesAuth.kind).toBe("scored");
      expect(r1.branches.route.kind).toBe("abstain");
      if (r1.branches.route.kind === "abstain") expect(r1.branches.route.diag.code).toBe("missing_answer");
      if (r1.branches.impact.kind === "abstain") expect(r1.branches.impact.diag.code).toBe("missing_answer");
    }

    mode = "bad_evidence";
    const r2 = await host.call(reviewSpec.ref, reviewSpec.input({ summary: "b", files: [] }));
    expect(r2.kind).toBe("abstain");
    if (r2.kind === "abstain" && r2.reason === "branches") {
      expect(r2.branches.touchesAuth.kind).toBe("abstain");
      if (r2.branches.touchesAuth.kind === "abstain") {
        expect(r2.branches.touchesAuth.diag.code).toBe("protocol_mismatch");
      }
    }

    mode = "duplicate";
    const r3 = await host.call(reviewSpec.ref, reviewSpec.input({ summary: "c", files: [] }));
    expect(r3.kind).toBe("abstain");
    if (r3.kind === "abstain" && r3.reason === "request") {
      expect(r3.diag.code).toBe("bad_response");
    }
  });

  test("enforces maxStateBytes strictly without silent truncation and verifies images", async () => {
    let called = 0;
    const pngBytes = Uint8Array.from(Buffer.from(SYNTHETIC_1X1_PNG_BASE64, "base64"));
    const pngDigest = `sha256:${createHash("sha256").update(pngBytes).digest("hex")}`;

    const eng = scriptedDecisionEngine(baseConfig({ maxStateBytes: 64 }), async (batch) => {
      called += 1;
      expect(batch.images).toHaveLength(1);
      expect(batch.images[0]!.bytes).toEqual(pngBytes);
      return {
        kind: "branches",
        requests: 1,
        items: [
          {
            key: "allow",
            observation: { kind: "distribution", probabilities: { yes: 0.8, no: 0.2 }, diag: scriptedGood() },
          },
        ],
      };
    });

    const noVisionEng = scriptedDecisionEngine(
      baseConfig({ id: "no-vision", maxStateBytes: 512 }),
      async () => {
        called += 1;
        return { kind: "branches", requests: 1, items: [] };
      },
      { capabilities: { types: ["noul", "choice", "score"], images: false, maxOptions: 20, maxQuestions: 10 } },
    );

    const noVisionSpec = defineDecision({
      name: "decision.test.novision.v1",
      description: "No vision spec",
      state: z.strictObject({ text: z.string() }),
      questions: { allow: { type: "noul", instructions: "Allow?" } },
    });

    const host = await makeHost([
      decision({
        bindings: [bind(smallSpec, eng), bind(noVisionSpec, noVisionEng)],
        resolveImage: async (ref) => {
          if (ref.digest === pngDigest) return pngBytes;
          return new Uint8Array([1, 2, 3, 4]);
        },
      }),
    ]);

    // 1. State too large -> never invokes engine, returns totalBytes + limitBytes + readHint.
    const tooLarge = await host.call(smallSpec.ref, smallSpec.input({ text: "x".repeat(200) }));
    expect(called).toBe(0);
    expect(tooLarge.kind).toBe("abstain");
    if (tooLarge.kind === "abstain" && tooLarge.reason === "request") {
      expect(tooLarge.diag.code).toBe("state_too_large");
      expect(tooLarge.diag.limitBytes).toBe(64);
      expect(tooLarge.diag.totalBytes).toBeGreaterThan(64);
      expect(tooLarge.diag.readHint).toBeString();
    }

    // 2. Unsupported vision -> returns unsupported without hitting engine.
    const noVis = await host.call(
      noVisionSpec.ref,
      noVisionSpec.input({ text: "ok" }, [{ digest: pngDigest, mime: "image/png", size: pngBytes.byteLength }]),
    );
    expect(called).toBe(0);
    expect(noVis.kind).toBe("abstain");
    if (noVis.kind === "abstain" && noVis.reason === "request") {
      expect(noVis.diag.code).toBe("unsupported");
    }

    // 3. Digest mismatch -> invalid_media without hitting engine.
    const badMedia = await host.call(
      smallSpec.ref,
      smallSpec.input({ text: "ok" }, [{ digest: `sha256:${"0".repeat(64)}`, mime: "image/png", size: 4 }]),
    );
    expect(called).toBe(0);
    expect(badMedia.kind).toBe("abstain");
    if (badMedia.kind === "abstain" && badMedia.reason === "request") {
      expect(badMedia.diag.code).toBe("invalid_media");
    }

    // 4. Valid PNG passes verification and reaches engine.
    const ok = await host.call(
      smallSpec.ref,
      smallSpec.input({ text: "ok" }, [{ digest: pngDigest, mime: "image/png", size: pngBytes.byteLength }]),
    );
    expect(called).toBe(1);
    expect(ok.kind).toBe("scored");

    // 5. Valid minimal JPEG (SOI + SOF0 2x2 + EOI) passes verification; corrupt JPEG is rejected as invalid_media.
    const validJpeg = new Uint8Array([
      0xff, 0xd8, // SOI
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x02, 0x00, 0x02, 0x01, 0x01, 0x11, 0x00, // SOF0 2x2
      0xff, 0xd9, // EOI
    ]);
    const validJpegDigest = `sha256:${createHash("sha256").update(validJpeg).digest("hex")}`;
    const corruptJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const corruptJpegDigest = `sha256:${createHash("sha256").update(corruptJpeg).digest("hex")}`;

    let jpegCalls = 0;
    const jpegEng = scriptedDecisionEngine(baseConfig({ id: "jpeg-eng", maxStateBytes: 512 }), async (batch) => {
      jpegCalls += 1;
      expect(batch.images[0]!.mime).toBe("image/jpeg");
      return {
        kind: "branches",
        requests: 1,
        items: [
          {
            key: "allow",
            observation: { kind: "distribution", probabilities: { yes: 0.9, no: 0.1 }, diag: scriptedGood() },
          },
        ],
      };
    });
    const jpegSpec = defineDecision({
      name: "decision.test.jpeg.v1",
      description: "JPEG verification spec",
      state: z.strictObject({ text: z.string() }),
      questions: { allow: { type: "noul", instructions: "Allow?" } },
    });
    const jpegHost = await makeHost([
      decision({
        bindings: [bind(jpegSpec, jpegEng)],
        resolveImage: async (ref) => (ref.digest === validJpegDigest ? validJpeg : corruptJpeg),
      }),
    ]);

    const badJpegRes = await jpegHost.call(
      jpegSpec.ref,
      jpegSpec.input({ text: "bad" }, [{ digest: corruptJpegDigest, mime: "image/jpeg", size: corruptJpeg.byteLength }]),
    );
    expect(badJpegRes.kind === "abstain" && badJpegRes.reason === "request" && badJpegRes.diag.code === "invalid_media").toBe(
      true,
    );
    expect(jpegCalls).toBe(0);

    const okJpegRes = await jpegHost.call(
      jpegSpec.ref,
      jpegSpec.input({ text: "ok" }, [{ digest: validJpegDigest, mime: "image/jpeg", size: validJpeg.byteLength }]),
    );
    expect(okJpegRes.kind).toBe("scored");
    expect(jpegCalls).toBe(1);
  });

  test("enforces maxInFlight zero-queue busy pool, shared deadline, and parent cancellation", async () => {
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      firstEntered = r;
    });
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    let callIndex = 0;
    const eng = scriptedDecisionEngine(baseConfig({ maxInFlight: 1, timeoutMs: 250 }), async (_batch, signal) => {
      callIndex += 1;
      if (callIndex === 1) {
        firstEntered();
        await firstGate;
        return {
          kind: "branches",
          requests: 1,
          items: [
            {
              key: "allow",
              observation: { kind: "distribution", probabilities: { yes: 0.9, no: 0.1 }, diag: scriptedGood() },
            },
          ],
        };
      }
      // Subsequent call blocks until aborted by deadline or parent signal.
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" })), {
          once: true,
        });
      });
      throw new Error("unreachable");
    });

    const host = await makeHost([decision({ bindings: [bind(smallSpec, eng)] })]);

    // Concurrency busy check.
    const p1 = host.call(smallSpec.ref, smallSpec.input({ text: "first" }));
    await enteredPromise;
    const p2 = await host.call(smallSpec.ref, smallSpec.input({ text: "second" }));
    expect(p2.kind).toBe("abstain");
    if (p2.kind === "abstain" && p2.reason === "request") {
      expect(p2.diag.code).toBe("busy");
    }
    releaseFirst();
    expect((await p1).kind).toBe("scored");

    // Shared deadline check (returns timeout cleanly within ~250ms).
    const t0 = performance.now();
    const timed = await host.call(smallSpec.ref, smallSpec.input({ text: "slow" }));
    const dt = performance.now() - t0;
    expect(timed.kind).toBe("abstain");
    if (timed.kind === "abstain" && timed.reason === "request") {
      expect(timed.diag.code).toBe("timeout");
    }
    expect(dt).toBeLessThan(1500);

    // Parent cancellation preserves rejection semantics instead of turning into abstain.
    const ac = new AbortController();
    const cancelledPromise = host.call(smallSpec.ref, smallSpec.input({ text: "cancel" }), { signal: ac.signal });
    setTimeout(() => ac.abort(new Error("caller cancelled")), 30);
    await expect(cancelledPromise).rejects.toThrow();
  });

  test("circuit breaker opens after 3 systemic failures, enforces 30s cooldown, single half-open probe, and generation guard", async () => {
    let clockMs = 1_000_000;
    let calls = 0;
    let mode: "fail" | "ok" | "gate" = "fail";
    let gateStarted!: () => void;
    let releaseGate!: () => void;
    let gateEntered = new Promise<void>((r) => {
      gateStarted = r;
    });
    let gateWait = new Promise<void>((r) => {
      releaseGate = r;
    });

    const eng = scriptedDecisionEngine(baseConfig({ maxInFlight: 4 }), async () => {
      calls += 1;
      if (mode === "gate") {
        gateStarted();
        await gateWait;
        return {
          kind: "branches",
          requests: 1,
          items: [
            {
              key: "allow",
              observation: { kind: "distribution", probabilities: { yes: 0.8, no: 0.2 }, diag: scriptedGood() },
            },
          ],
        };
      }
      if (mode === "fail") {
        return { kind: "request_error", requests: 1, diag: { code: "transport", ms: 2 } };
      }
      return {
        kind: "branches",
        requests: 1,
        items: [
          {
            key: "allow",
            observation: { kind: "distribution", probabilities: { yes: 0.9, no: 0.1 }, diag: scriptedGood() },
          },
        ],
      };
    });

    const host = await makeHost([
      decision({ bindings: [bind(smallSpec, eng)], now: () => clockMs }),
    ]);

    // Generation guard test: start a slow request in generation 0, then trip breaker with 3 failures.
    mode = "gate";
    const slowGen0 = host.call(smallSpec.ref, smallSpec.input({ text: "gen0" }));
    await gateEntered;

    mode = "fail";
    for (let i = 0; i < 3; i += 1) {
      const r = await host.call(smallSpec.ref, smallSpec.input({ text: `fail-${String(i)}` }));
      expect(r.kind).toBe("abstain");
    }

    // Circuit is now OPEN (generation 1).
    const beforeLate = await host.call(smallSpec.ref, smallSpec.input({ text: "blocked-1" }));
    expect(beforeLate.kind === "abstain" && beforeLate.reason === "request" && beforeLate.diag.code === "circuit_open").toBe(true);
    const callsWhenOpen = calls;

    // Now let stale gen0 request resolve as scored: MUST NOT close generation-1 open circuit!
    releaseGate();
    expect((await slowGen0).kind).toBe("scored");

    const afterLate = await host.call(smallSpec.ref, smallSpec.input({ text: "blocked-2" }));
    expect(afterLate.kind === "abstain" && afterLate.reason === "request" && afterLate.diag.code === "circuit_open").toBe(true);
    expect(calls).toBe(callsWhenOpen);

    // At 29,999 ms cooldown has not elapsed yet.
    clockMs += 29_999;
    const stillOpen = await host.call(smallSpec.ref, smallSpec.input({ text: "still-open" }));
    expect(stillOpen.kind === "abstain" && stillOpen.reason === "request" && stillOpen.diag.code === "circuit_open").toBe(true);
    expect(calls).toBe(callsWhenOpen);

    // At 30,000 ms, exactly ONE half-open probe is permitted while concurrent call gets circuit_open.
    clockMs += 1;
    gateEntered = new Promise<void>((r) => {
      gateStarted = r;
    });
    gateWait = new Promise<void>((r) => {
      releaseGate = r;
    });
    mode = "gate";

    const probeCall = host.call(smallSpec.ref, smallSpec.input({ text: "probe" }));
    await gateEntered;
    const concurrentBlocked = await host.call(smallSpec.ref, smallSpec.input({ text: "extra-during-probe" }));
    expect(
      concurrentBlocked.kind === "abstain" &&
        concurrentBlocked.reason === "request" &&
        concurrentBlocked.diag.code === "circuit_open",
    ).toBe(true);

    // Half-open probe succeeds -> circuit closes!
    releaseGate();
    expect((await probeCall).kind).toBe("scored");

    mode = "ok";
    const recovered = await host.call(smallSpec.ref, smallSpec.input({ text: "normal" }));
    expect(recovered.kind).toBe("scored");
  });

  test("rejects duplicate action bindings, conflicting engine instances with same id, and incompatible capabilities at bind()", () => {
    const e1 = scriptedDecisionEngine(baseConfig({ id: "same-id" }), async () => ({ kind: "branches", requests: 1, items: [] }));
    const e2 = scriptedDecisionEngine(baseConfig({ id: "same-id" }), async () => ({ kind: "branches", requests: 1, items: [] }));

    expect(() => decision({ bindings: [bind(smallSpec, e1), bind(smallSpec, e1)] })).toThrow(/duplicate action binding/);
    expect(() => decision({ bindings: [bind(smallSpec, e1), bind(reviewSpec, e2)] })).toThrow(/distinct Engine instances/);

    const noulOnly = scriptedDecisionEngine(
      baseConfig({ id: "noul-only" }),
      async () => ({ kind: "branches", requests: 1, items: [] }),
      { capabilities: { types: ["noul"], images: false, maxOptions: 2, maxQuestions: 2 } },
    );
    expect(() => bind(reviewSpec, noulOnly)).toThrow(/exceeding|unsupported/);
  });
});
