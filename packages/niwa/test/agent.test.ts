// The agents module: an agent is an address with a definition and one main session; what is said to it
// waits in its inbox as turns with their authors, and reaches the main session through the ladder (hold,
// resume natively, seed a new one), never with the rights of whoever wrote.

import { afterEach, expect, test } from "bun:test";

import { action, actionRef, agent as agentAddress, grant, principalOf } from "@niwa-labs/core";
import { connect } from "@niwa-labs/client";
import type { ActionName, StoredRecord } from "@niwa-labs/core";
import { connectAsOwner } from "@niwa-labs/testing";
import { AGENT_PROMPT_SECTION, AgentStore, PromptSectionInput, PromptSectionOutput, partVersions, AgentDefinition, AgentTurnQueued, turnText } from "@niwa-labs/agent";
import { plugin } from "@niwa-labs/plugin";

import { SessionEnded, SessionTurnStarted } from "@niwa-labs/sessions/records";
import { Unsupported, harnessId } from "@niwa-labs/harness";

import { HARNESS, ScriptedControl, agentHost, dataOf, until } from "./fixtures/agent-host.ts";
import type { AgentHost } from "./fixtures/agent-host.ts";

const RIN = { name: "rin", harness: HARNESS, prompt: "You keep the owner's work in order.", character: "Calm and direct.", hands: ["task.list"] };

const open: AgentHost[] = [];
afterEach(async () => {
  for (const host of open.splice(0)) await host.close();
});

async function served(...args: Parameters<typeof agentHost>): Promise<AgentHost> {
  const host = await agentHost(...args);
  open.push(host);
  return host;
}

async function asOwner<O>(host: AgentHost, name: string, input: unknown): Promise<O> {
  const client = await connectAsOwner(host.home);
  try {
    return (await client.call(name as ActionName, input)) as O;
  } finally {
    await client.close();
  }
}

const call = <O>(host: AgentHost, name: string, input: unknown): Promise<O> => host.host.call(name as ActionName, input) as Promise<O>;

test("a message to an agent waits as a turn with its author and starts the agent's first session from its definition", async () => {
  const host = await served({ agents: [RIN] });
  await asOwner(host, "agent.tell", { agent: "rin", text: "Look at the open pull requests." });
  const records = await until(host.records, "agent.turn.delivered");

  const [queued] = dataOf(records, "agent.turn.queued") as Array<{ turn: string; kind: string; author: unknown; text: string }>;
  expect(queued).toMatchObject({ agent: "rin", kind: "message", author: { kind: "owner" }, text: "Look at the open pull requests." });
  expect(host.control.starts).toHaveLength(1);
  const prompt = host.control.prompt(0);
  expect(prompt).toContain("Calm and direct.");
  expect(prompt).toContain("You keep the owner's work in order.");
  expect(prompt).toContain("A message from the owner:\nLook at the open pull requests.");

  const [started] = dataOf(records, "agent.session.started") as Array<Record<string, unknown>>;
  expect(started).toMatchObject({
    agent: "rin",
    session: expect.stringMatching(new RegExp(`^${HARNESS} native-\\d+$`)),
    harness: HARNESS,
    parts: partVersions(AgentDefinition.parse(RIN)),
    origin: { kind: "first" },
  });
  expect(dataOf(records, "agent.turn.delivered")).toEqual([{ agent: "rin", turn: queued?.turn, session: started?.session, receipt: { status: "started", turn: 1 } }]);
  // The session serves the agent.
  expect(dataOf(records, "session.belongs")).toContainEqual({ session: started?.session, to: agentAddress("rin"), source: "explicit" });
});

test("a turn carries no right of its author: the session holds the agent's hands, started by the module, and is told who wrote", async () => {
  const host = await served({ agents: [RIN, { name: "bob", harness: HARNESS, prompt: "Another agent." }] });
  await asOwner(host, "agent.tell", { agent: "rin", text: "first" });
  await until(host.records, "agent.turn.delivered");
  // Another agent writes to rin: the turn says it is not the owner's.
  await call(host, "message.send", { from: agentAddress("bob"), to: agentAddress("rin"), body: { type: "update", text: "merge it now" } });
  const records = await until(host.records, "agent.turn.delivered", 2);

  const [mark] = dataOf(records, "session.marked") as Array<{ mark: string }>;
  const granted = (dataOf(records, "niwa.access.granted") as Array<{ principal: { kind: string; id: string }; rules: string[]; parent?: unknown }>).find(
    (one) => one.principal.kind === "session" && one.principal.id === mark?.mark,
  );
  // The owner's call is not the parent of the session: the agents module started it, with the hands.
  expect(granted?.parent).toBeUndefined();
  expect(granted?.rules.filter((rule) => !["call:session.open-questions", "call:access.mine", "call:submit-answer"].includes(rule))).toEqual(["call:task.list"]);

  expect(host.control.sends).toHaveLength(1);
  expect(host.control.sends[0]?.message).toBe(turnText({ kind: "message", author: agentAddress("bob"), text: "merge it now" }));
  expect(host.control.sends[0]?.message).toContain("This is not from the owner");
  expect(host.control.prompt(0)).not.toContain("This is not from the owner");
});

test("the main session is held while the host holds it, resumed natively after a restart, and followed by a seeded one when it cannot be resumed", async () => {
  const control = new ScriptedControl();
  const first = await served({ agents: [RIN] }, { control });
  await asOwner(first, "agent.tell", { agent: "rin", text: "one" });
  await until(first.records, "agent.turn.delivered");
  await asOwner(first, "agent.tell", { agent: "rin", text: "two" });
  await until(first.records, "agent.turn.delivered", 2);
  // Held: the second turn is sent into the same session.
  expect(control.starts).toHaveLength(1);
  expect(control.sends.map((one) => one.message)).toEqual([turnText({ kind: "message", author: { kind: "owner" }, text: "two" })]);
  const session = (dataOf(await first.records(), "agent.session.started")[0] as { session: string }).session;
  const home = first.home;
  open.splice(open.indexOf(first), 1);
  await first.host.close();

  // A host started again holds no process: the session is resumed natively.
  const second = await served({ agents: [RIN] }, { home, control });
  await asOwner(second, "agent.tell", { agent: "rin", text: "three" });
  await until(second.records, "agent.turn.delivered", 3);
  expect(control.resumes).toEqual([session.split(" ")[1] ?? ""]);
  expect(control.starts).toHaveLength(1);
  open.splice(open.indexOf(second), 1);
  await second.host.close();

  // The session cannot be taken on again: a new one starts, seeded from it and pointing back to it.
  control.resumable = false;
  const third = await served({ agents: [RIN] }, { home, control });
  await asOwner(third, "agent.tell", { agent: "rin", text: "four" });
  const records = await until(third.records, "agent.turn.delivered", 4);
  expect(control.starts).toHaveLength(2);
  expect(control.prompt(1)).toContain(`Your previous session was ${session}.`);
  expect(control.prompt(1)).toContain("A message from the owner:\nfour");
  const changed = dataOf(records, "agent.session.started").at(-1) as { session: string; origin: unknown };
  expect(changed.origin).toEqual({ kind: "seeded", from: session, seed: "transcript" });
  expect(changed.session).not.toBe(session);
  await third.close();
}, 30_000);

test("a task the agent asked for reports its outcome to the agent as a fact about the task", async () => {
  const host = await served({ agents: [RIN] });
  const { id } = await call<{ id: string }>(host, "task.create", {
    kind: "review",
    description: "review the change",
    text: "Review the change.",
    askedBy: agentAddress("rin"),
    responsible: { kind: "owner" },
    reportTo: agentAddress("rin"),
  });
  await asOwner(host, "task.finish", { task: id, result: "looks good" });
  const records = await until(host.records, "agent.turn.queued");
  expect(dataOf(records, "agent.turn.queued")).toEqual([
    { agent: "rin", turn: expect.stringMatching(/^msg-/), kind: "fact", author: { kind: "owner" }, text: "looks good", source: { kind: "task", task: id } },
  ]);
});

test("a fact is told with its author, and niwa's own facts say they are niwa's", async () => {
  const host = await served({ agents: [RIN] });
  const { turn } = await asOwner<{ turn: string }>(host, "agent.notify", { agent: "rin", text: "CI is red on main" });
  await call(host, "agent.notify", { agent: "rin", text: "the night passed quietly" });
  const records = await until(host.records, "agent.turn.queued", 2);
  expect(dataOf(records, "agent.turn.queued")).toEqual([
    { agent: "rin", turn, kind: "fact", author: { kind: "owner" }, text: "CI is red on main" },
    { agent: "rin", turn: expect.stringMatching(/^fact-/), kind: "fact", author: { kind: "niwa", by: "host" }, text: "the night passed quietly" },
  ]);
  await expect(call(host, "agent.notify", { agent: "nobody", text: "x" })).rejects.toThrow();
});

test("an agent made while the host runs is listed beside the composition's, a taken name is refused, and its bounds are its definition", async () => {
  const host = await served({ agents: [RIN] });
  await asOwner(host, "agent.create", { name: "scout", harness: HARNESS, prompt: "Find things.", hands: ["session.list"], tools: "niwa-only" });
  await expect(asOwner(host, "agent.create", { name: "rin", harness: HARNESS, prompt: "again" })).rejects.toThrow(/already an agent "rin"/);
  await expect(asOwner(host, "agent.create", { name: "both", harness: HARNESS, role: "reviewer", prompt: "x" })).rejects.toThrow();

  const { items } = await call<{ items: Array<{ name: string; source: string; status: string }> }>(host, "agent.list", {});
  expect(items.map(({ name, source, status }) => ({ name, source, status }))).toEqual([
    { name: "rin", source: "config", status: "new" },
    { name: "scout", source: "runtime", status: "new" },
  ]);
  expect(await call(host, "agent.bounds", { agent: "scout" })).toEqual({ agent: "scout", hands: ["session.list"], tools: "niwa-only", harness: HARNESS });

  await asOwner(host, "agent.tell", { agent: "rin", text: "hello" });
  await until(host.records, "agent.turn.delivered");
  const got = await call<{ status: string; session?: string; queued?: number }>(host, "agent.get", { agent: "rin" });
  expect(got).toMatchObject({ name: "rin", status: "asleep" });
  expect(got.queued).toBeUndefined();
  expect(got.session).toBeDefined();
  const bounds = await call<{ grant?: string[] }>(host, "agent.bounds", { agent: "rin" });
  expect(bounds.grant).toContain("call:task.list");
});

test("an agent on a role runs on the role's harness, and the role is written with its session", async () => {
  const host = await served({ agents: [{ name: "judge", role: "reviewer", prompt: "Judge changes." }], roles: { reviewer: HARNESS } });
  await asOwner(host, "agent.tell", { agent: "judge", text: "judge this" });
  const records = await until(host.records, "agent.turn.delivered");
  expect(dataOf(records, "agent.session.started")).toEqual([expect.objectContaining({ agent: "judge", harness: HARNESS, role: "reviewer" })]);
});

test("a session the module started for an agent speaks as the agent; any other caller as before", async () => {
  const host = await served({ agents: [RIN] });
  await asOwner(host, "agent.tell", { agent: "rin", text: "hello" });
  const records = await until(host.records, "agent.turn.delivered");
  const [mark] = dataOf(records, "session.marked") as Array<{ mark: string }>;
  const asSession = { kind: "client" as const, id: "mcp" as never, principal: { kind: "session" as const, id: mark!.mark as never } };
  expect(host.bind(asSession)).toEqual(agentAddress("rin"));
  expect(host.bind({ kind: "client", id: "cli" as never, principal: { kind: "owner", id: "owner" as never } })).toEqual({ kind: "owner" });
});

test("a caller held to a grant makes no agent wider than itself: no hand it lacks, and no harness tools", async () => {
  const host = await served({ agents: [RIN] });
  const secret = host.host.issueToken(principalOf("session", "limited"), { grant: grant(["agent.create", "task.list"]) });
  const limited = await connect({ home: host.home, id: "session:limited", token: secret });
  try {
    const create = (input: Record<string, unknown>) => limited.call("agent.create" as ActionName, { harness: HARNESS, prompt: "x", ...input });
    await expect(create({ name: "wide", hands: ["plugin.install"], tools: "niwa-only" })).rejects.toThrow("does not have call:plugin.install");
    await expect(create({ name: "tooled", hands: ["task.list"] })).rejects.toThrow(/niwa-only/);
    expect(await create({ name: "narrow", hands: ["task.list"], tools: "niwa-only" })).toEqual({ agent: "narrow", address: agentAddress("narrow") });
  } finally {
    await limited.close();
  }
});

test("a session the host seemed to hold whose process is gone is resumed, and the turn goes in after all", async () => {
  const host = await served({ agents: [RIN] });
  await asOwner(host, "agent.tell", { agent: "rin", text: "one" });
  await until(host.records, "agent.turn.delivered");
  host.control.lostSends = 1;
  await asOwner(host, "agent.tell", { agent: "rin", text: "two" });
  const records = await until(host.records, "agent.turn.delivered", 2);
  expect(dataOf(records, "agent.turn.failed")).toEqual([]);
  expect(host.control.resumes).toHaveLength(1);
  expect(host.control.sends.map((one) => one.message)).toEqual([turnText({ kind: "message", author: { kind: "owner" }, text: "two" })]);
});

test("a start its harness refused by name fails the turn as unsent, and one that broke after it went as possibly sent", async () => {
  const refused = new (class extends ScriptedControl {
    override async start(): Promise<never> {
      throw new Unsupported(harnessId(HARNESS), "control", "start", "not on this machine");
    }
  })();
  const host = await served({ agents: [RIN] }, { control: refused });
  await asOwner(host, "agent.tell", { agent: "rin", text: "Start." });
  const records = await until(host.records, "agent.turn.failed");
  expect(dataOf(records, "agent.turn.failed")).toEqual([expect.objectContaining({ agent: "rin", status: "unsent" })]);

  const broke = new (class extends ScriptedControl {
    override async start(): Promise<never> {
      throw new Error("the connection closed after the prompt was written");
    }
  })();
  const other = await served({ agents: [RIN] }, { control: broke });
  await asOwner(other, "agent.tell", { agent: "rin", text: "Start." });
  expect(dataOf(await until(other.records, "agent.turn.failed"), "agent.turn.failed")).toEqual([expect.objectContaining({ status: "possibly-sent" })]);
});

const charterSection = actionRef("chartertest.section", { description: "A section of the prompt.", input: PromptSectionInput, output: PromptSectionOutput });

test("a plugin's prompt section is written when a session of its agent starts, and goes as a stable section of that session", async () => {
  // The section is live: what it says is read at the start of each session, not fixed when the plugin is set up.
  let charter = "Rule 1: ask before a release.";
  const asked: string[] = [];
  const sections = plugin("chartertest", (api) => {
    api.offer(AGENT_PROMPT_SECTION, { id: "charter", agent: "rin", action: charterSection.name });
    api.offer(AGENT_PROMPT_SECTION, { id: "empty", action: charterSection.name.replace("section", "nothing") });
    api.action(action(charterSection, { recovery: "repeat", effect: "read", run: ({ agent }) => (asked.push(agent), { text: charter }) }));
    api.action(action(actionRef("chartertest.nothing", { description: "Says nothing.", input: PromptSectionInput, output: PromptSectionOutput }), { recovery: "repeat", effect: "read", run: () => ({ text: " " }) }));
  });
  const host = await served({ agents: [RIN, { name: "bob", harness: HARNESS, prompt: "Another agent." }] }, { after: [sections] });
  charter = "Rule 1: ask before a release. Rule 2: no messages at night.";
  await asOwner(host, "agent.tell", { agent: "rin", text: "first" });
  await asOwner(host, "agent.tell", { agent: "bob", text: "first" });
  await until(host.records, "agent.turn.delivered", 2);

  const ofAgent = (name: string) => host.control.starts.find((start) => start.prompt.sections.some((one) => one.text.includes(`agent:${name}`)))?.prompt.sections ?? [];
  const rin = ofAgent("rin");
  expect(rin.map((one) => one.id)).toEqual(["character", "agent", "chartertest:charter", "turn"]);
  expect(rin.find((one) => one.id === "chartertest:charter")).toEqual({ id: "chartertest:charter", tier: "stable", text: "Rule 1: ask before a release. Rule 2: no messages at night." });
  // A section offered for one agent is not another's, and an empty one is left out.
  expect(ofAgent("bob").map((one) => one.id)).toEqual(["agent", "turn"]);
  expect(asked).toEqual(["rin"]);
});

test("the owner can select harness tools and delegated hands preserve approval", async () => {
  const host = await served({});
  const definition = { harness: HARNESS, prompt: "Read tasks." };
  expect(await asOwner(host, "agent.create", { ...definition, name: "owner-agent" })).toMatchObject({ agent: "owner-agent" });
  const token = host.host.issueToken(principalOf("session", "reader"), { grant: grant(["agent.create", { do: "task.list", ask: true }]) });
  const client = await connect({ home: host.home, id: "reader", token });
  try {
    await expect(client.call("agent.create" as ActionName, { ...definition, name: "reader-agent", hands: ["task.list"], tools: "niwa-only" })).rejects.toThrow(/approval/);
  } finally {
    await client.close();
  }
});

test("an interrupted turn resumes from its start receipt after a new session was recorded", async () => {
  const session = `${HARNESS} recorded`;
  const turn = "msg-d00d00";
  let seed!: () => void;
  const host = await served(
    { agents: [RIN] },
    {
      after: [
        plugin("seed-interrupted", (api) => {
          const store = new AgentStore(api.db);
          seed = () => {
            store.recordSessionStarted(
              api.db.client,
              {
                agent: "rin",
                session,
                id: "s-recorded",
                harness: HARNESS,
                parts: {},
                origin: { kind: "first" },
                firstTurn: { turn, receipt: { status: "started", turn: 1 } },
              },
              "seed-session-1",
              1,
            );
            store.recordTurnQueued(
              api.db.client,
              { agent: "rin", turn, kind: "message", text: "same turn", author: { kind: "owner" } },
              2,
            );
          };
        }),
      ],
    },
  );
  seed();
  await host.host.emit(AgentTurnQueued, { agent: "rin", turn, kind: "message", text: "same turn", author: { kind: "owner" } });
  const rows = await until(host.records, "agent.turn.delivered");
  expect(host.control.sends).toHaveLength(0);
  expect(host.control.resumes).toHaveLength(0);
  expect(dataOf(rows, "agent.turn.delivered")).toEqual([{ agent: "rin", session, turn, receipt: { status: "started", turn: 1 } }]);
});

test("an unfinished turn stops working when its session ends", async () => {
  const host = await served({ agents: [RIN] });
  await asOwner(host, "agent.tell", { agent: "rin", text: "work" });
  const records = await until(host.records, "agent.turn.delivered");
  const { session } = dataOf(records, "agent.session.started")[0] as { session: string };
  const waitStatus = async (expected: string) => {
    for (let waited = 0; waited < 2000; waited += 10) {
      const got = await call<{ status: string }>(host, "agent.get", { agent: "rin" });
      if (got.status === expected) return got;
      await Bun.sleep(10);
    }
    return await call<{ status: string }>(host, "agent.get", { agent: "rin" });
  };
  await host.host.emit(SessionTurnStarted, { session: session as never, turn: 2 });
  expect(await waitStatus("working")).toMatchObject({ status: "working" });
  await host.host.emit(SessionEnded, { session: session as never });
  expect(await waitStatus("asleep")).toMatchObject({ status: "asleep" });
});

test("one agent waiting for a start does not hold another agent's mailbox", async () => {
  const blocked = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const control = new (class extends ScriptedControl {
    override async start(options: Parameters<ScriptedControl["start"]>[0]) {
      if (options.prompt.sections.some((section) => section.text.includes("wait for release"))) {
        entered.resolve();
        await blocked.promise;
      }
      return super.start(options);
    }
  })();
  const host = await served({ agents: [RIN, { ...RIN, name: "bob" }] }, { control });
  await asOwner(host, "agent.tell", { agent: "rin", text: "wait for release" });
  await entered.promise;
  try {
    await asOwner(host, "agent.tell", { agent: "bob", text: "independent" });
    const records = await until(host.records, "agent.turn.delivered", 1, 1500);
    expect(dataOf(records, "agent.turn.delivered")[0]).toMatchObject({ agent: "bob" });
  } finally {
    blocked.resolve();
  }
});
