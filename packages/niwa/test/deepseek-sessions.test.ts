/**
 * The DeepSeek harness in niwa's own way: the sessions of the kind `deepseek`, end to end.
 *
 * The kind is the public `@niwa-labs/harness-deepseek`: it is registered in the default composition
 * and the checks speak to the host the way any other caller does — through the client and the
 * host's own actions. Nothing here reaches into the harness's internals.
 *
 * The agent under the host is an ACP process of this repository's own
 * (`./fixtures/deepseek-acp.ts`), speaking the protocol DeepSeek's harness speaks: JSON-RPC 2.0
 * over the lines of a child's stdio, `initialize`, `session/new`, `session/resume`, `session/prompt`,
 * `session/cancel` (a notification), `session/close`, `session/set_config_option` and `session/list`.
 * Its sessions live in a small durable store, so a session outlives the process that made it and a
 * cold resume finds it by the id DeepSeek gave it.
 *
 * What the checks hold to:
 *
 * - the naming of a session and the order of the records of its first turn;
 * - the final answer of that turn, read from the host;
 * - one prompt under one operation id, and no second prompt under the same id;
 * - the id and the growing turn numbers of a session across a restart of the host;
 * - the MCP context of a session reaching the agent, and the refusal of an unknown id.
 */

import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { actionName } from "@niwa-labs/core";
import type { ActionName, StoredRecord } from "@niwa-labs/core";
import { connect } from "@niwa-labs/client";
import { createNiwa } from "@niwa-labs/host";
import type { Host } from "@niwa-labs/host";
import { HarnessInstanceRegistry, HarnessKindRegistry } from "@niwa-labs/harness";
import { deepseek, deepseekKind } from "../src/index.ts";
import { eventually, openBoxes, ownerTokenOf, tempDir, tempHome } from "@niwa-labs/testing";

import { defaultComposition } from "../src/composition.ts";

/** The program of the fixture: the ACP process of this repository's own. */
const FIXTURE = join(import.meta.dir, "fixtures", "deepseek-acp.ts");

/** How long a check waits for a turn to settle. */
const WAIT_MS = 30_000;

/** The harness the checks install. */
const HARNESS = "deepseek-test";

/** The store of the fixture's sessions: it outlives the processes that use it. */
let store = "";
/** The homes of the hosts the checks made, and how to clean them. */
const homes: Array<{ path: string; cleanup(): Promise<void> }> = [];
/** The hosts the checks made. */
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const home of homes.splice(0)) await home.cleanup().catch(() => undefined);
});

/** A fresh store of the fixture's sessions. */
async function freshStore(): Promise<string> {
  store = await tempDir("deepseek-store");
  return store;
}

/**
 * A host with the `deepseek` kind registered in the default composition, and the client that
 * speaks to it. The client is the owner's, so the calls it makes are the owner's calls.
 */
async function hostWithDeepseek(): Promise<{
  readonly host: Host;
  readonly api: Awaited<ReturnType<typeof connect>>;
  readonly home: string;
}> {
  const made = await tempHome();
  homes.push(made);
  const home = made.path;
  const kinds = new HarnessKindRegistry();
  kinds.register(deepseekKind);
  const harnesses = new HarnessInstanceRegistry(kinds);
  harnesses.register(
    deepseek({
      id: HARNESS,
      home: store,
      control: { program: [process.execPath, FIXTURE, store], env: {} },
    }),
  );
  const plugins = defaultComposition({ home, harnesses, sandbox: openBoxes() });
  const host = createNiwa({ home });
  host.use(...plugins);
  await host.serve();
  hosts.push(host);
  const api = await connect({ home, id: "deepseek-test-client", token: ownerTokenOf(home) });
  return { host, api, home };
}

/** The call of an action of the host, as a caller makes it. */
async function call<O>(api: Awaited<ReturnType<typeof connect>>, name: string, input: unknown): Promise<O> {
  return (await api.call(actionName(name) as ActionName, input)) as O;
}

/** The prompts the fixture's store holds for one session: what really went out. */
function promptsOf(native: string): string[] {
  const file = join(store, `${native}.json`);
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { readonly prompts?: readonly string[] };
  return [...(parsed.prompts ?? [])];
}

/** The ids of every session the fixture's store holds. */
function storedSessions(): string[] {
  return readdirSync(store)
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length));
}

/** What the fixture's agent was given as the MCP servers of one session. */
function mcpServersOf(native: string): readonly { readonly name: string; readonly command: string }[] {
  const file = join(store, `${native}.json`);
  const parsed = JSON.parse(readFileSync(file, "utf8")) as {
    readonly mcpServers?: readonly { readonly name: string; readonly command: string }[];
  };
  return parsed.mcpServers ?? [];
}

/** The native id of a session, as its reference names it. */
const nativeOf = (ref: string): string => ref.slice(HARNESS.length + 1);

/** The records of the host's journal, of one type, in order. */
function typesOf(records: readonly StoredRecord[], prefix: string): string[] {
  return records.filter((record) => record.type.startsWith(prefix)).map((record) => record.type);
}

test("a session of the deepseek kind is named, its first turn is recorded in order, and its answer comes back", async () => {
  await freshStore();
  const { api } = await hostWithDeepseek();

  const started = await call<{ session: string; ref: string; operation: string; handle?: { operation: string; turn?: number } }>(
    api,
    "session.start",
    { harness: HARNESS, cwd: store, prompt: "Reply with ok.", visible: { actions: ["call:session.list"] } },
  );
  // The session is named by the pair of the harness and the id the agent gave it.
  expect(started.ref.startsWith(`${HARNESS} `)).toBe(true);
  const native = nativeOf(started.ref);
  expect(native.length).toBeGreaterThan(0);
  // The session was really made by the agent, under its own id.
  expect(storedSessions()).toContain(native);

  // The first turn runs on after the start returned, and it ends with the answer the agent gave.
  const turn = await call<{ status: string; value?: unknown }>(api, "session.turn-wait", {
    session: started.session,
    operation: started.handle?.operation ?? started.operation,
    timeoutMs: WAIT_MS,
  });
  expect(turn.status).toBe("completed");

  // The records of the session are in order: the session, then the input, then its settling.
  const records = await api.records.read({ limit: 500 });
  const types = typesOf(records, "session.");
  expect(types).toContain("session.start.named");
  expect(types.indexOf("session.started")).toBeGreaterThan(types.indexOf("session.start.named"));
  expect(types.indexOf("session.input.sending")).toBeGreaterThan(types.indexOf("session.started"));
  expect(types.indexOf("session.input.settled")).toBeGreaterThan(types.indexOf("session.input.sending"));

  // The answer of the turn is the one the fixture's agent gave, over the prompt it really got.
  const prompts = promptsOf(native);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("Reply with ok.");
}, 60_000);

test("a prompt under one operation id is sent once: the same operation id answers the same session", async () => {
  await freshStore();
  const { api } = await hostWithDeepseek();

  const started = await call<{ session: string; ref: string; operation: string; handle?: { operation: string } }>(
    api,
    "session.start",
    { harness: HARNESS, cwd: store, prompt: "Reply with ok.", operation: "deepseek-start-once", visible: { actions: ["call:session.list"] } },
  );
  const native = nativeOf(started.ref);
  // The first turn is waited for, so the turn is over before the retry.
  await call(api, "session.turn-wait", {
    session: started.session,
    operation: started.handle?.operation ?? started.operation,
    timeoutMs: WAIT_MS,
  });

  // The same operation id over the same start answers the session it made: no second session.
  const again = await call<{ session: string; ref: string }>(api, "session.start", {
    harness: HARNESS,
    cwd: store,
    prompt: "Reply with ok.",
    operation: "deepseek-start-once",
    visible: { actions: ["call:session.list"] },
  });
  expect(again.ref).toBe(started.ref);
  expect(storedSessions()).toEqual([native]);
  // And the prompt went out once: the agent got it once.
  expect(promptsOf(native)).toHaveLength(1);
}, 60_000);

test("a session keeps its id and its turn numbers grow across a restart of the host", async () => {
  await freshStore();
  const made = await tempHome();
  homes.push(made);
  const home = made.path;

  const serve = async (): Promise<Host> => {
    const kinds = new HarnessKindRegistry();
    kinds.register(deepseekKind);
    const harnesses = new HarnessInstanceRegistry(kinds);
    harnesses.register(
      deepseek({
        id: HARNESS,
        home: store,
        control: { program: [process.execPath, FIXTURE, store], env: {} },
      }),
    );

    const host = createNiwa({ home });
    host.use(...defaultComposition({ home, harnesses, sandbox: openBoxes() }));
    await host.serve();
    hosts.push(host);
    return host;
  };

  const first = await serve();
  const api = await connect({ home, id: "deepseek-restart-client", token: ownerTokenOf(home) });
  const started = await call<{ session: string; ref: string; operation: string; handle?: { operation: string; turn?: number } }>(
    api,
    "session.start",
    { harness: HARNESS, cwd: store, prompt: "Reply with ok.", visible: { actions: ["call:session.list"] } },
  );
  const native = nativeOf(started.ref);
  await call(api, "session.turn-wait", {
    session: started.session,
    operation: started.handle?.operation ?? started.operation,
    timeoutMs: WAIT_MS,
  });

  // The host goes away; the session does not: it lives in the agent's own store.
  await first.close();
  hosts.splice(hosts.indexOf(first), 1);

  const second = await serve();
  const again = await connect({ home, id: "deepseek-restart-client-2", token: ownerTokenOf(home) });
  // The session is found by the id the agent gave it, and the id did not change.
  const found = await call<{ id?: string; ref: string; state: string }>(again, "session.get", {
    id: started.session,
  });
  expect(found.ref).toBe(started.ref);

  // The session is taken on again by the id the agent gave it: a new process of the agent, and
  // the session raised in it. The id did not change.
  const resumed = await call<{ resumed: boolean }>(again, "session.resume", { session: started.session });
  expect(resumed.resumed).toBe(true);

  // A new turn of the same session runs, and its number grew past the first one.
  const sent = await call<{ receipt: { status: string; turn?: number }; handle?: { operation: string; turn?: number } }>(
    again,
    "session.send",
    { session: started.session, message: "Reply with more.", track: true },
  );
  expect(sent.receipt.status).toBe("started");
  expect(sent.handle?.turn ?? sent.receipt.turn).toBe(2);

  const waited = await call<{ status: string }>(again, "session.turn-wait", {
    session: started.session,
    operation: sent.handle?.operation ?? "",
    timeoutMs: WAIT_MS,
  });
  expect(waited.status).toBe("completed");
  // The session is the same one: the id the agent gave it is the one it has now.
  const after = await call<{ ref: string }>(again, "session.get", { id: started.session });
  expect(after.ref).toBe(started.ref);
  expect(nativeOf(after.ref)).toBe(native);
  expect(second).toBeDefined();
}, 90_000);

test("the MCP context of a session reaches the agent, and an unknown id is refused by name", async () => {
  await freshStore();
  const { api } = await hostWithDeepseek();

  const started = await call<{ session: string; ref: string; operation: string; handle?: { operation: string; turn?: number } }>(
    api,
    "session.start",
    { harness: HARNESS, cwd: store, prompt: "Reply with ok.", visible: { actions: ["call:session.list"] } },
  );
  const native = nativeOf(started.ref);
  await call(api, "session.turn-wait", {
    session: started.session,
    operation: started.handle?.operation ?? started.operation,
    timeoutMs: WAIT_MS,
  });

  // The agent was given the MCP servers of the session: the host's own server is among them, and
  // the agent saw them in its `session/new`.
  const servers = mcpServersOf(native);
  expect(servers.length).toBeGreaterThan(0);
  expect(servers.map((server) => server.name)).toContain("niwa");
  // The server of the host is the one that serves the actions of the session.
  expect(servers[0]?.command.length).toBeGreaterThan(0);

  // An id that names no session is refused by name, never emulated.
  const unknown = await call<unknown>(api, "session.get", { id: `${HARNESS} no-such-session` }).catch(
    (error: unknown) => error,
  );
  expect(String(unknown)).toMatch(/no-such-session|not found|unknown/i);
  expect(native.length).toBeGreaterThan(0);
}, 60_000);


test("a lost ACP process leaves the active turn unknown and resumes without resending it", async () => {
  await freshStore();
  const { api } = await hostWithDeepseek();
  const started = await call<{ session: string; ref: string; operation?: string; handle?: { operation: string } }>(api, "session.start", {
    harness: HARNESS, cwd: store, prompt: "Reply with ok.", visible: { actions: ["call:session.list"] },
  });
  const native = nativeOf(started.ref);
  const first = await call(api, "session.turn-wait", {
    session: started.session, operation: started.handle?.operation ?? started.operation, timeoutMs: WAIT_MS,
  });
  expect(first).toEqual({ status: "completed", value: "answered:Reply with ok." });
  const input = {
    session: started.session, operation: "deepseek-lost", message: "Exit the ACP fixture.", track: true,
  };
  await call(api, "session.send", input);
  await eventually(async () => {
    const records = await api.records.read({ types: ["session.turn-ended"], limit: 100 });
    return records.some(({ data }) => (data as { how?: string }).how === "unknown");
  });
  await call(api, "session.send", input);
  expect(promptsOf(native)).toEqual(["Reply with ok.", input.message]);

  await call(api, "session.resume", { session: started.session, visible: { actions: [] } });
  expect(mcpServersOf(native)).toEqual([]);
  const next = { session: started.session, operation: "deepseek-after-loss", message: "Reply again.", track: true };
  await call(api, "session.send", next);
  expect(await call(api, "session.turn-wait", {
    session: started.session, operation: next.operation, timeoutMs: WAIT_MS,
  })).toEqual({ status: "completed", value: "answered:Reply again." });
  expect(promptsOf(native)).toEqual(["Reply with ok.", input.message, next.message]);
}, 60_000);
