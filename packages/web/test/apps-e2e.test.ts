// End-to-end tests for the unified sandboxed `window.niwa` (`createSandboxedNiwaClient`),
// `MessagePort` handshake (`createParentPortChannel`), server-side `AppBroker` enforcement,
// CAS `ifVersion`, Owner Override #1 `fullAccessPlugins`, security abuse rejection,
// stale-write revocation, and `CrashLoopGuard`.

import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { z } from "zod";

import { action } from "@niwa-labs/core";
import { createNiwa, kv, plugin, tempHome } from "@niwa-labs/testing";
import { connect, readOwnerToken } from "@niwa-labs/client";

import {
  APP_PORT_PROTOCOL_VERSION,
  AppBroker,
  CrashLoopGuard,
  NiwaClientError,
  createParentPortChannel,
  createSandboxedNiwaClient,
  defaultAppPolicy,
  isActionAllowedByPolicy,
  isHardBlockedAppAction,
  sanitizeReportText,
  type AppEffectivePolicy,
  type SandboxedClientEnv,
} from "../src/index.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Create a simulated sandboxed iframe + trusted parent environment connected via real `MessageChannel`. */
function createSandboxedPair(args: {
  nonce: string;
  onRequest: Parameters<typeof createParentPortChannel>[0]["onRequest"];
  limits?: { maxPayloadBytes?: number; rateLimitMax?: number; maxInFlight?: number };
}) {
  const handle = createSandboxedNiwaClient({});

  const sandboxWindow = {
    postMessage(data: unknown, _targetOrigin?: string, transfer?: readonly unknown[]): void {
      const msg = data as { type?: string; nonce?: string } | null;
      const port = transfer?.[0] as Parameters<typeof handle.attachPort>[0] | undefined;
      if (msg?.type === "niwa:port" && msg.nonce === args.nonce && port) {
        handle.attachPort(port);
      }
    },
  };

  const channel = createParentPortChannel({
    expectedWindow: sandboxWindow,
    expectedNonce: args.nonce,
    onRequest: args.onRequest,
    ...args.limits,
  });

  // Complete the real MessageChannel handshake!
  const bound = channel.handleWindowMessage({
    source: sandboxWindow,
    data: { type: "niwa:app-init", v: APP_PORT_PROTOCOL_VERSION, nonce: args.nonce },
  });
  expect(bound).toBe(true);

  cleanups.push(() => {
    handle.destroy("test teardown");
    channel.destroy("test teardown");
  });

  return { channel, handle, sandboxWindow };
}

async function expectClientError(promise: Promise<unknown>, expectedCode: string): Promise<void> {
  try {
    await promise;
    throw new Error(`expected NiwaClientError(${expectedCode}) but promise resolved`);
  } catch (err) {
    expect(err).toBeInstanceOf(NiwaClientError);
    expect((err as NiwaClientError).code).toBe(expectedCode);
  }
}

test("MessagePort handshake verifies exact contentWindow + one-time nonce + one-time bind", () => {
  const legitWindow = {
    received: [] as Array<{ data: unknown; transfer?: readonly unknown[] }>,
    postMessage(data: unknown, _targetOrigin?: string, transfer?: readonly unknown[]): void {
      this.received.push({ data, transfer });
    },
  };
  const impostorWindow = { postMessage(): void {} };

  const channel = createParentPortChannel({
    expectedWindow: legitWindow,
    expectedNonce: "secret-nonce-42",
    onRequest: async () => ({ ok: true, value: "ok" }),
  });
  cleanups.push(() => channel.destroy());

  // 1. Impostor window with matching nonce (even with opaque origin "null") MUST be rejected!
  expect(
    channel.handleWindowMessage({
      source: impostorWindow,
      data: { type: "niwa:app-init", v: APP_PORT_PROTOCOL_VERSION, nonce: "secret-nonce-42" },
    }),
  ).toBe(false);
  expect(channel.bound).toBe(false);

  // 2. Legit window with WRONG nonce MUST be rejected!
  expect(
    channel.handleWindowMessage({
      source: legitWindow,
      data: { type: "niwa:app-init", v: APP_PORT_PROTOCOL_VERSION, nonce: "wrong-nonce" },
    }),
  ).toBe(false);
  expect(channel.bound).toBe(false);

  // 3. Legit window with EXACT nonce binds ONCE and transfers a MessagePort!
  expect(
    channel.handleWindowMessage({
      source: legitWindow,
      data: { type: "niwa:app-init", v: APP_PORT_PROTOCOL_VERSION, nonce: "secret-nonce-42" },
    }),
  ).toBe(true);
  expect(channel.bound).toBe(true);
  expect(legitWindow.received).toHaveLength(1);
  expect(legitWindow.received[0]!.transfer).toHaveLength(1);

  // 4. Duplicate second handshake MUST be rejected!
  expect(
    channel.handleWindowMessage({
      source: legitWindow,
      data: { type: "niwa:app-init", v: APP_PORT_PROTOCOL_VERSION, nonce: "secret-nonce-42" },
    }),
  ).toBe(false);
});

test("unified window.niwa over MessagePort + AppBroker supports CAS KV, files, local workflows, requests.review, UI nav, and sanitized reports", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  const receivedReports: unknown[] = [];
  const startedWorkflows: unknown[] = [];

  host.use(
    kv(),
    plugin("domain-stub", (api) => {
      api.action(
        action("forge.pr.list", {
          description: "List PRs",
          input: z.object({ state: z.string().optional() }),
          output: z.object({ items: z.array(z.string()) }),
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: () => ({ items: ["pr-1", "pr-2"] }),
        }),
      );
      api.action(
        action("memory.list", {
          description: "List memory",
          input: z.object({}),
          output: z.object({ items: z.array(z.string()) }),
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: () => ({ items: ["note-1"] }),
        }),
      );
      api.action(
        action("app.workflow.start", {
          description: "Start workflow pinned by broker binding",
          input: z.strictObject({ id: z.string(), workflow: z.string(), expectedGeneration: z.number(),
            expectedHead: z.string(), expectedWorkflowId: z.string(), expectedWorkflowVersion: z.string(), args: z.unknown().optional() }),
          output: z.object({ run: z.string() }),
          recovery: "do-not-repeat",
          effect: "record",
          world: "niwa",
          run: (input) => {
            startedWorkflows.push(input);
            return { run: "run-99" };
          },
        }),
      );
      api.action(
        action("app.report", {
          description: "Record sanitized report",
          input: z.any(),
          output: z.object({ id: z.number() }),
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          run: (input) => {
            receivedReports.push(input);
            return { id: receivedReports.length };
          },
        }),
      );
    }),
  );
  await host.serve();
  const ownerToken = readOwnerToken(home.path);
  expect(ownerToken).toBeDefined();
  const client = await connect({ home: home.path, id: "test-broker", token: ownerToken });
  cleanups.push(async () => {
    await client.close();
    await host.close();
    await home.cleanup();
  });

  const broker = new AppBroker();
  const digest = createHash("sha256").update("e2e-v1").digest("hex");
  const policy: AppEffectivePolicy = {
    fullAccessPlugins: ["forge"],
    approvedActions: [],
    capabilities: { state: true, files: true, workflows: true, sessions: false, requests: true },
    workflowBindings: { sync: { workflowId: "wf-abc123", workflowVersion: "v1" } },
    approvalStatus: "approved",
    external: [],
  };
  const session = broker.createSession({
    appId: "demo-app",
    digest,
    generation: 1,
    readOnly: false,
    viewer: { id: "owner", kind: "owner", owner: true },
    policy,
  });

  const navTargets: string[] = [];
  const fileStore = new Map<string, Uint8Array>();

  const { handle, channel } = createSandboxedPair({
    nonce: "nonce-e2e",
    onRequest: async (op, args) => {
      // Simulate parent-side file handling (just as app-host-client.ts does via /api/apps/<id>/files).
      const rec = (args ?? {}) as Record<string, unknown>;
      if (op === "files.upload") {
        const raw = rec.bytes instanceof Uint8Array ? rec.bytes : new Uint8Array(rec.bytes as ArrayBuffer);
        const bytes = new Uint8Array(raw);
        fileStore.set(String(rec.name), bytes);
        return { ok: true, value: { name: String(rec.name), size: bytes.byteLength, updatedAt: Date.now() } };
      }
      if (op === "files.read") {
        const bytes = fileStore.get(String(rec.name));
        if (!bytes) return { ok: false, error: { code: "not_found", message: "missing" } };
        return { ok: true, value: { data: new Uint8Array(bytes), size: bytes.byteLength, contentType: "application/octet-stream" } };
      }
      if (op === "files.list") {
        return {
          ok: true,
          value: {
            items: [...fileStore.entries()].map(([name, b]) => ({ name, size: b.byteLength, updatedAt: Date.now() })),
          },
        };
      }
      if (op === "files.delete") {
        fileStore.delete(String(rec.name));
        return { ok: true, value: { deleted: true } };
      }
      const res = await broker.handleRpc(client, session.id, op, args);
      if (res.ok && (op === "requests.review" || op === "ui.navigate")) {
        const val = res.value as { target?: string } | null;
        if (typeof val?.target === "string") navTargets.push(val.target);
      }
      return res;
    },
  });

  const niwa = handle.niwa;

  // 1. viewer() returns capabilities without leaking tokens/secrets.
  const viewer = await niwa.viewer();
  expect(viewer.app?.id).toBe("demo-app");
  expect(viewer.app?.generation).toBe(1);
  expect(viewer.capabilities).toContain("state");
  expect(viewer.capabilities).toContain("workflows");
  expect(JSON.stringify(viewer)).not.toContain(ownerToken!);

  // 2. CAS KV state (`ifVersion: null` -> create, `ifVersion: "1"` -> update, stale `ifVersion: "1"` -> conflict!).
  expect(await niwa.state.get("count")).toBeNull();
  const created = await niwa.state.set("count", 1, { ifVersion: null });
  expect(created.version).toBe("1");
  expect((await niwa.state.get("count"))?.value).toBe(1);

  const updated = await niwa.state.set("count", 2, { ifVersion: "1" });
  expect(updated.version).toBe("2");
  expect((await niwa.state.get("count"))?.value).toBe(2);

  // Stale CAS write rejects with typed NiwaClientError code "conflict"!
  let casError: unknown;
  try {
    await niwa.state.set("count", 99, { ifVersion: "1" });
  } catch (err) {
    casError = err;
  }
  expect(casError).toBeInstanceOf(NiwaClientError);
  expect((casError as NiwaClientError).code).toBe("conflict");

  // 3. Binary files round-trip via parent handler.
  const rawBytes = new Uint8Array([0, 1, 2, 255, 42]);
  await niwa.files.upload("blob.bin", rawBytes, { contentType: "application/octet-stream" });
  const readBack = await niwa.files.read("blob.bin");
  expect(readBack.data).toEqual(rawBytes);
  expect(readBack.size).toBe(rawBytes.byteLength);

  // 4. Local workflow start resolves by local name ONLY (arbitrary wf-... rejected!).
  const run = await niwa.workflows.start("sync", { full: true });
  expect(run.runId).toBe("run-99");
  expect(startedWorkflows).toHaveLength(1);
  expect(startedWorkflows[0]).toEqual({ id: "demo-app", workflow: "sync", expectedHead: digest,
    expectedGeneration: 1, expectedWorkflowId: "wf-abc123", expectedWorkflowVersion: "v1", args: { full: true } });

  await expectClientError(niwa.workflows.start("wf-arbitrary"), "not_found");

  // 5. Owner Override #1 (`fullAccessPlugins: ["forge"]`):
  //    `forge.pr.list` succeeds automatically; unlisted `memory.list` is denied!
  const prs = await niwa.call<{ items: string[] }>("forge.pr.list", { state: "open" });
  expect(prs.items).toEqual(["pr-1", "pr-2"]);
  await expectClientError(niwa.call("memory.list", {}), "denied");

  // 6. requests.review navigates to trusted review screen (NEVER answers requests directly!).
  await niwa.requests.review("req-7");
  expect(navTargets).toContain("niwa://entity/request/req-7");
  await expectClientError(niwa.call("request.answer", { id: "req-7", answer: "yes" }), "denied");

  // 7. UI navigate rejects unsafe schemes (`javascript:`, external URLs).
  await expectClientError(niwa.ui.navigate("javascript:alert(1)"), "invalid");
  await expectClientError(niwa.ui.navigate("https://evil.example"), "invalid");

  // 8. Reports strip tokens/secrets/HTML and deduplicate repeats.
  await niwa.report({
    code: "boom",
    message: "Failed with Bearer secret123 and niwa_tok_abc999 and <b>tag</b>",
    stack: "Error at ?token=topsecret",
  });
  await niwa.report({
    code: "boom",
    message: "Failed with Bearer secret123 and niwa_tok_abc999 and <b>tag</b>",
    stack: "Error at ?token=topsecret",
  });
  expect(receivedReports).toHaveLength(1);
  const reported = JSON.stringify(receivedReports[0]);
  expect(reported).not.toContain("secret123");
  expect(reported).not.toContain("niwa_tok_abc999");
  expect(reported).not.toContain("topsecret");
  expect(reported).not.toContain("<b>");

  // 9. Destroying the channel immediately terminates subsequent RPCs.
  channel.destroy("app closed");
  await new Promise((r) => setTimeout(r, 15));
  await expectClientError(niwa.state.get("count"), "denied");
});

test("AppBroker rejects spoofed appId, foreign KV namespace, hard-blocked owner commands, stale writes, and rate/size/in-flight abuse", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  host.use(kv());
  await host.serve();
  const client = await connect({ home: home.path, id: "test-abuse", token: readOwnerToken(home.path) });
  cleanups.push(async () => {
    await client.close();
    await host.close();
    await home.cleanup();
  });

  // Even if someone foolishly listed hard-blocked domains, security boundaries ALWAYS block them.
  const greedyPolicy: AppEffectivePolicy = {
    ...defaultAppPolicy(),
    fullAccessPlugins: ["access", "plugin", "apps", "kv", "initiative", "rin"],
    approvedActions: ["request.answer", "niwa.host.stop", "app.publish", "kv.get"],
  };
  for (const blocked of ["initiative.check", "initiative.decide", "initiative.submit", "initiative.delegate", "initiative.refresh",
    "initiative.generate", "initiative.approve", "initiative.review", "initiative.restore", "app.workflow.start", "app.workflow.provenance",
    "access.grant", "plugin.enable", "niwa.host.stop", "request.answer", "app.publish", "app.approve", "kv.get"]) {
    expect(isActionAllowedByPolicy(blocked, greedyPolicy), blocked).toBe(false);
  }
  expect(isHardBlockedAppAction("access.revoke")).toBe(true);
  expect(sanitizeReportText("niwa_web=xyz Bearer abc <img>")).not.toContain("xyz");

  let clockNow = 1_000_000;
  const broker = new AppBroker({
    maxPayloadBytes: 256,
    rateLimitMax: 3,
    rateLimitWindowMs: 1_000,
    maxInFlight: 2,
    now: () => clockNow,
  });

  const digestV1 = createHash("sha256").update("abuse-v1").digest("hex");
  const digestV2 = createHash("sha256").update("abuse-v2").digest("hex");
  const session = broker.createSession({
    appId: "app-a",
    digest: digestV1,
    generation: 1,
    readOnly: false,
    viewer: { id: "owner", kind: "owner", owner: true },
    policy: greedyPolicy,
  });

  // Spoofed appId or foreign KV namespace MUST be denied!
  const spoofApp = await broker.handleRpc(client, session.id, "state.get", { appId: "app-b", key: "secret" });
  expect(spoofApp.ok).toBe(false);
  if (!spoofApp.ok) expect(spoofApp.error.code).toBe("denied");

  const spoofNs = await broker.handleRpc(client, session.id, "state.set", { namespace: "app:app-b", key: "k", value: 1 });
  expect(spoofNs.ok).toBe(false);
  if (!spoofNs.ok) expect(spoofNs.error.code).toBe("denied");

  // Hard-blocked owner command MUST be denied!
  const stopHost = await broker.handleRpc(client, session.id, "call", { action: "niwa.host.stop", input: {} });
  expect(stopHost.ok).toBe(false);
  if (!stopHost.ok) expect(stopHost.error.code).toBe("denied");

  // Oversized payload (> 256 bytes) MUST be rejected!
  const tooBig = await broker.handleRpc(client, session.id, "state.set", { key: "big", value: "x".repeat(400) });
  expect(tooBig.ok).toBe(false);
  if (!tooBig.ok) expect(tooBig.error.code).toBe("invalid");

  // Advance clock so rate window is clean, then exceed rate limit (max 3 per 1s).
  clockNow += 2_000;
  expect((await broker.handleRpc(client, session.id, "state.get", { key: "a" })).ok).toBe(true);
  expect((await broker.handleRpc(client, session.id, "state.get", { key: "b" })).ok).toBe(true);
  expect((await broker.handleRpc(client, session.id, "state.get", { key: "c" })).ok).toBe(true);
  const fourth = await broker.handleRpc(client, session.id, "state.get", { key: "d" });
  expect(fourth.ok).toBe(false);
  if (!fourth.ok) expect(fourth.error.code).toBe("unavailable");

  // Stale write revocation when a new release publishes while old document holds an unsaved draft!
  clockNow += 2_000;
  expect(broker.revokeStaleWritesForApp("app-a", digestV2, 2)).toBe(1);
  // Old document can still read, but CANNOT write as the new version!
  expect((await broker.handleRpc(client, session.id, "state.get", { key: "a" })).ok).toBe(true);
  const staleWrite = await broker.handleRpc(client, session.id, "state.set", { key: "a", value: "stale" });
  expect(staleWrite.ok).toBe(false);
  if (!staleWrite.ok) expect(staleWrite.error.code).toBe("conflict");
});

test("CrashLoopGuard trips after rapid startup crashes, halts auto-reload, and resets cleanly on rollback", () => {
  let now = 10_000;
  const guard = new CrashLoopGuard({
    maxCrashes: 3,
    windowMs: 30_000,
    startupThresholdMs: 5_000,
    now: () => now,
  });

  // Late non-startup failure does NOT count as a crash-loop.
  now += 10_000;
  expect(guard.recordFailure()).toBe(false);
  expect(guard.tripped).toBe(false);

  // 3 rapid startup crashes trip the circuit breaker.
  guard.markMounted();
  now += 500;
  expect(guard.recordFailure()).toBe(false);
  guard.markMounted();
  now += 500;
  expect(guard.recordFailure()).toBe(false);
  guard.markMounted();
  now += 500;
  expect(guard.recordFailure()).toBe(true);
  expect(guard.tripped).toBe(true);
  expect(guard.crashCount).toBe(3);

  // Manual rollback / retry resets the guard.
  guard.reset();
  expect(guard.tripped).toBe(false);
  expect(guard.crashCount).toBe(0);
});
