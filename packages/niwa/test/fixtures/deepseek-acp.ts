/**
 * An ACP process of the DeepSeek dialect, of this repository's own.
 *
 * The protocol is the one DeepSeek's own harness speaks, as its sources say it
 * (`@deepseek-ai/dsh-acp` over `@agentclientprotocol/sdk` 1.4.0):
 *
 * - JSON-RPC 2.0 over the lines of a child's stdio, one message per line;
 * - `initialize` — the handshake, with `protocolVersion: 1`;
 * - `session/new` — names the session and answers with its id;
 * - `session/resume` — raises a session that was persisted before, without replaying it;
 * - `session/prompt` — the turn: its answer is the end of the turn;
 * - `session/cancel` — a **notification** (not a request) that ends the running turn;
 * - `session/close` — closes a session;
 * - `session/set_config_option` — sets a config option of a session (the model, among others);
 * - `session/list` — the metadata of the sessions that were persisted.
 *
 * The sessions live in a small durable store of this fixture's own, so a session outlives the
 * process that made it: a session that was raised again by `session/resume` keeps its id and its
 * history, which is what a cold resume of a host proves.
 *
 * The process answers what it is asked and records what it was asked, so a check can see the
 * prompts it really got — a check that reads only the host's own records would not know whether
 * the prompt went out twice.
 *
 * It is a program of its own: `bun <this file> <store> [options]`. The options are read from the
 * environment, so the command line stays the program and its store:
 *
 * - `DEEPSEEK_ACP_MODEL` — the model the sessions run; default `deepseek-v4-flash`;
 * - `DEEPSEEK_ACP_FAIL_PROMPT` — when set, a `session/prompt` is refused with this message;
 * - `DEEPSEEK_ACP_SLOW_MS` — how long a prompt takes to answer; default `0`;
 * - `DEEPSEEK_ACP_NO_RESUME` — when set, `session/resume` is refused, as a store that lost it would.
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

/** The model the sessions run when the environment names none. */
const DEFAULT_MODEL = "deepseek-v4-flash";

/** What the store holds of one session. */
interface StoredSession {
  readonly id: string;
  readonly cwd: string;
  readonly createdAt: number;
  /** The prompts the session was given, in order. */
  readonly prompts: string[];
  /** The config options of the session, by id. */
  readonly config: Record<string, unknown>;
  /** The MCP servers the session was given, as they came. */
  readonly mcpServers?: readonly { readonly name: string; readonly command: string }[];
}

/** The store of the sessions: one file per session, under one directory. */
class SessionStore {
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  /** The file of one session. */
  #file(id: string): string {
    return join(this.#dir, `${id}.json`);
  }

  /** Write a session down. */
  put(session: StoredSession): void {
    const file = this.#file(session.id);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(session));
  }

  /** Read one session, when the store holds it. */
  get(id: string): StoredSession | undefined {
    try {
      const text = readFileSync(this.#file(id), "utf8");
      return JSON.parse(text) as StoredSession;
    } catch {
      return undefined;
    }
  }

  /** Every session of the store, oldest first. */
  list(): StoredSession[] {
    const found: StoredSession[] = [];
    for (const name of readdirSync(this.#dir)) {
      if (!name.endsWith(".json")) continue;
      const session = this.get(name.slice(0, -".json".length));
      if (session !== undefined) found.push(session);
    }
    return found.sort((left, right) => left.createdAt - right.createdAt);
  }
}

/** One JSON-RPC frame. */
interface Frame {
  readonly jsonrpc?: string;
  readonly id?: number | string | null;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string };
}

/** The parts of a prompt this fixture reads: the text of its blocks. */
function promptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) return "";
  const texts: string[] = [];
  for (const block of prompt) {
    if (typeof block === "object" && block !== null) {
      const value = (block as { readonly text?: unknown }).text;
      if (typeof value === "string") texts.push(value);
    }
  }
  return texts.join("\n");
}

/** The error codes JSON-RPC reserves. */
const INVALID_PARAMS = -32602;
const METHOD_NOT_FOUND = -32601;

function main(): void {
  const store = new SessionStore(process.argv[2] ?? join(process.cwd(), "deepseek-acp-store"));
  const model = process.env.DEEPSEEK_ACP_MODEL ?? DEFAULT_MODEL;
  const configOptions = (value: unknown) => [{
    id: "model", category: "model", type: "select", currentValue: value,
    options: [{ value, name: String(value) }],
  }];
  const mcpServers = (value: unknown): StoredSession["mcpServers"] =>
    Array.isArray(value) ? value.map(({ name, command }) => ({ name, command })) : [];
  const slowMs = Number(process.env.DEEPSEEK_ACP_SLOW_MS ?? "0");
  const failPrompt = process.env.DEEPSEEK_ACP_FAIL_PROMPT;
  const noResume = process.env.DEEPSEEK_ACP_NO_RESUME !== undefined;

  /** The sessions this process holds, by id. */
  const held = new Map<string, StoredSession>();
  /** The turns that are running, by session id: how to stop them. */
  const running = new Map<string, () => void>();
  /** The id of the request the process is answering, by session id. */
  const prompting = new Map<string, number | string | null>();

  const send = (frame: Frame): void => {
    process.stdout.write(`${JSON.stringify(frame)}\n`);
  };

  const answer = (id: number | string | null, result: unknown): void => {
    send({ jsonrpc: "2.0", id, result });
  };

  const refuse = (id: number | string | null, code: number, message: string): void => {
    send({ jsonrpc: "2.0", id, error: { code, message } });
  };

  /** The notification of the text of an agent message: what DeepSeek sends as `agent_message_chunk`. */
  const chunk = (sessionId: string, text: string): void => {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      },
    });
  };

  /** The answer of a prompt: the text it was given, so a check can see the context it kept. */
  const replyOf = (session: StoredSession, prompt: string): string => {
    const last = session.prompts.at(-1) ?? prompt;
    return `answered:${last}`;
  };

  /** Run a turn: the text goes out, the answer comes back, and the turn ends. */
  const runTurn = (session: StoredSession, prompt: string, id: number | string | null): void => {
    const finish = (): void => {
      running.delete(session.id);
      prompting.delete(session.id);
      if (failPrompt !== undefined) {
        refuse(id, INVALID_PARAMS, failPrompt);
        return;
      }
      answer(id, { stopReason: "end_turn" });
    };
    if (slowMs > 0) {
      // A slow turn waits before it answers, so a check can cancel it while it runs.
      const timer = setTimeout(finish, slowMs);
      running.set(session.id, () => {
        clearTimeout(timer);
        finish();
      });
    } else {
      running.set(session.id, finish);
    }
    // The text of the agent goes out before the answer of the prompt: a client that reads the
    // answer first would never know what the agent said.
    chunk(session.id, replyOf(session, prompt));
    if (slowMs <= 0) finish();
  };

  const handle = (frame: Frame): void => {
    const method = frame.method;
    const id = frame.id;
    const params = (frame.params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize": {
        answer(id, {
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { resume: {}, close: {}, list: {} }, promptCapabilities: { image: false, audio: false, embeddedContext: false } },
          agentInfo: { name: "deepseek-acp-fixture", version: "0.2.2-rc.1" },
          authMethods: [],
        });
        return;
      }
      case "session/new": {
        const cwd = typeof params.cwd === "string" ? params.cwd : process.cwd();
        const session: StoredSession = {
          id: randomUUID(),
          cwd,
          createdAt: Date.now(),
          prompts: [],
          config: { model },
          // The MCP servers the session was given, as they came: the context the client handed over.
          mcpServers: mcpServers(params.mcpServers),
        };
        held.set(session.id, session);
        store.put(session);
        answer(id, { sessionId: session.id, configOptions: configOptions(model) });
        return;
      }
      case "session/resume": {
        if (noResume) {
          refuse(id, INVALID_PARAMS, "the session is not resumable");
          return;
        }
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
        const stored = store.get(sessionId);
        if (stored === undefined || stored.cwd !== params.cwd) {
          refuse(id, INVALID_PARAMS, `session is not resumable: ${sessionId}`);
          return;
        }
        // The session keeps its id and its history: a resume raises it, it does not replay it.
        const resumed = { ...stored, mcpServers: mcpServers(params.mcpServers) };
        held.set(stored.id, resumed);
        store.put(resumed);
        answer(id, { configOptions: configOptions(stored.config.model ?? model) });
        return;
      }
      case "session/list": {
        const cwd = typeof params.cwd === "string" ? params.cwd : undefined;
        const sessions = store
          .list()
          .filter((session) => cwd === undefined || session.cwd === cwd)
          .map((session) => ({ sessionId: session.id, cwd: session.cwd, createdAt: session.createdAt }));
        answer(id, { sessions });
        return;
      }
      case "session/prompt": {
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
        const session = held.get(sessionId);
        if (session === undefined) {
          refuse(id, INVALID_PARAMS, `session is not active: ${sessionId}`);
          return;
        }
        const prompt = promptText(params.prompt);
        session.prompts.push(prompt);
        store.put(session);
        if (prompt === "Exit the ACP fixture.") process.exit(7);
        prompting.set(session.id, id ?? null);
        runTurn(session, prompt, id ?? null);
        return;
      }
      case "session/cancel": {
        // A notification, not a request: it has no id and no answer.
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
        const stop = running.get(sessionId);
        if (stop !== undefined) stop();
        return;
      }
      case "session/close": {
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
        held.delete(sessionId);
        running.delete(sessionId);
        answer(id, {});
        return;
      }
      case "session/set_config_option": {
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
        const session = held.get(sessionId);
        if (session === undefined) {
          refuse(id, INVALID_PARAMS, `session is not active: ${sessionId}`);
          return;
        }
        const configId = typeof params.configId === "string" ? params.configId : "";
        const value = params.value;
        const updated: StoredSession = { ...session, config: { ...session.config, [configId]: value } };
        held.set(updated.id, updated);
        store.put(updated);
        answer(id, { configOptions: configOptions(updated.config.model ?? model) });
        return;
      }
      default: {
        if (id !== undefined) refuse(id, METHOD_NOT_FOUND, `method not found: ${method ?? "(none)"}`);
        return;
      }
    }
  };

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const at = buffer.indexOf("\n");
      if (at === -1) break;
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (line === "") continue;
      try {
        handle(JSON.parse(line) as Frame);
      } catch {
        // A line that is not JSON-RPC is not answered: it is not a request of ours.
      }
    }
  });
  process.stdin.on("end", () => process.exit(0));
  process.stdin.resume();
}

main();
