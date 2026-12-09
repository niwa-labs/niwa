// Repeat the action from the same operation after its attachment record reached the journal.
// Its nested steps must line up with the original calls, including the watch after the write.
import { expect, test } from "bun:test";
import { AgentStore, agents } from "@niwa-labs/agent";
import type { Action, ActionContext, JournalReader, RecordType, StoredRecord } from "@niwa-labs/core";
import { openJournal } from "@niwa-labs/core/journal";
import type { PluginApi, PluginDb, PluginDbTransaction, PluginMigration } from "@niwa-labs/plugin";

test("replaying attach and detach completes the original watch operation", async () => {
  const handlers = new Map<string, Action<any, any>>();
  const rows: StoredRecord[] = [];
  const backing = openJournal(":memory:");
  try {
    const db: PluginDb = {
      migrate: (migrations: readonly PluginMigration[]) => {
        for (const migration of migrations) {
          if (migration.sql) backing.sqlite.exec(migration.sql);
          migration.up?.({ client: backing.drizzle, sqlite: backing.sqlite });
        }
      },
      client: backing.drizzle,
      drizzle: backing.drizzle,
      sqlite: backing.sqlite,
      open: true,
      appliedMigrations: () => [],
      transaction: <T>(fn: (tx: PluginDbTransaction) => T) =>
        backing.runInTransaction(() =>
          fn(Object.assign(Object.create(backing.drizzle), { client: backing.drizzle, sqlite: backing.sqlite }) as PluginDbTransaction),
        ),
    };
    const reader = { since: (_: number, names: string[]) => rows.filter((row) => names.includes(row.type)) } as unknown as JournalReader;
    agents({ agents: [{ name: "rin", harness: "fake", prompt: "Read tasks." }], digests: false }).setup({
      db,
      action: (action: Action<any, any>) => handlers.set(action.name, action),
      actionMeta: () => undefined,
      declare() {},
      offer() {},
      offers: () => [],
      on() {},
      onCommit: () => () => {},
      subscribers() {},
      service() {},
      summarize() {},
      journal: () => reader,
    } as unknown as PluginApi);
    const store = new AgentStore(db);
    async function replay(action: string, input: unknown, interruptAt: string, expected: string[]) {
      const run = handlers.get(action)!;
      const calls: string[][] = [];
      async function attempt(interrupt: boolean) {
        const steps: string[] = [];
        calls.push(steps);
        let ordinal = 0;
        let stopAfterCommit = false;
        const emitSync = (type: RecordType<unknown>, data: unknown) => {
          const id = `${action}/${++ordinal}`;
          let stored = rows.find((row) => row.id === id);
          if (!stored) {
            stored = { id, seq: rows.length + 1, type: type.name, data, actor: { kind: "host" } } as StoredRecord;
            rows.push(stored);
          }
          if (interrupt && type.name === interruptAt) stopAfterCommit = true;
          return stored;
        };
        const ctx = {
          caller: { kind: "host" },
          operationId: action,
          emit: async (type: RecordType<unknown>, data: unknown) => {
            const stored = emitSync(type, data);
            if (stopAfterCommit) throw new Error("process stopped");
            return stored;
          },
          db: {
            client: backing.drizzle,
            drizzle: backing.drizzle,
            sqlite: backing.sqlite,
            open: true,
            transaction: <T>(fn: (tx: unknown) => T) => {
              const result = backing.runInTransaction(() =>
                fn(Object.assign(Object.create(backing.drizzle), { client: backing.drizzle, sqlite: backing.sqlite, emit: emitSync })),
              );
              if (stopAfterCommit) throw new Error("process stopped");
              return result;
            },
          },
          step: {
            outcome: async (ref: { name: string }) => {
              steps.push(ref.name);
              if (ref.name === "session.read") return { status: "completed", value: { records: [], coverage: { status: "empty" } } };
              return { status: "completed", value: { watching: true } };
            },
          },
        } as unknown as ActionContext;
        return run.run(run.input.parse(input), ctx);
      }
      await expect(attempt(true)).rejects.toThrow("process stopped");
      await attempt(false);
      expect(calls[1]).toEqual(expected);
      expect(calls[1]?.slice(0, calls[0]!.length)).toEqual(calls[0]);
      expect(rows.filter((row) => row.type === interruptAt)).toHaveLength(1);

      // Another attachment won while this operation was stopped. An old operation cannot change its watch.
      const replacement = { id: `replacement-${action}`, seq: rows.length + 1, type: "agent.attached", data: { agent: "rin", cwd: "/replacement", session: "fake ext" }, actor: { kind: "host" } } as StoredRecord;
      rows.push(replacement);
      store.recordAttached(backing.drizzle, { agent: "rin", cwd: "/replacement", session: "fake ext" }, String(replacement.id), replacement.seq);
      await attempt(false);
      expect(calls.at(-1)).not.toContain(action === "agent.attach" ? "history.watch" : "history.unwatch");
    }
    await replay("agent.attach", { agent: "rin", harness: "fake", native: "ext", cwd: "/tmp" }, "agent.attached", ["session.read", "history.watch"]);
    await replay("agent.detach", { session: "fake ext" }, "agent.detached", ["history.unwatch"]);
  } finally {
    backing.close();
  }
});
