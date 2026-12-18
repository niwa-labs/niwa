// Plugin and host api.db: Drizzle ORM, additive migrations, synchronous transactional emit,
// post-commit-only publishing, dynamic plugin install migrations, and in-memory database hosts.

import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { action, actionName, record } from "@niwa-labs/core";
import type { StoredRecord } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import { connectAsOwner, eventually, tempHome } from "@niwa-labs/testing";
import { createNiwa } from "../src/index.ts";
import type { Host } from "../src/index.ts";

const widgets = sqliteTable("test_widgets", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  seq: integer("seq").notNull(),
});

const WidgetCreated = record("widget.created", z.object({ id: z.string(), name: z.string() }));
const ForeignRecord = record("foreign.event", z.object({ id: z.string() }));

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

async function makeHost(opts: { database?: ":memory:" } = {}): Promise<{ home: string; host: Host }> {
  const home = await tempHome();
  const host = createNiwa({ home: home.path, ...(opts.database ? { database: opts.database } : {}) });
  cleanups.push(async () => {
    await host.close().catch(() => {});
    await home.cleanup();
  });
  return { home: home.path, host };
}

test("api.db.migrate runs staged migrations at serve() and tx.emit commits atomically with Drizzle rows", async () => {
  const { host } = await makeHost();
  const onCommitObserved: Array<{ records: readonly StoredRecord[]; rowCount: number }> = [];
  const handledWidgets: string[] = [];
  let openedDuringSetup = true;
  let clientThrewBeforeServe = false;

  host.use(
    plugin("widgets", (api) => {
      openedDuringSetup = api.db.open;
      try {
        void api.db.client;
      } catch {
        clientThrewBeforeServe = true;
      }

      api.declare(WidgetCreated);
      api.db.migrate([
        {
          version: 1,
          name: "create_widgets",
          sql: "CREATE TABLE IF NOT EXISTS test_widgets (id TEXT PRIMARY KEY, name TEXT NOT NULL, seq INTEGER NOT NULL);",
        },
      ]);

      api.onCommit((records) => {
        const rows = api.db.client.select().from(widgets).all();
        onCommitObserved.push({ records, rowCount: rows.length });
      });

      api.on(WidgetCreated, (data) => {
        const row = api.db.client.select().from(widgets).where(eq(widgets.id, data.id)).get();
        if (row) handledWidgets.push(`${row.id}:${row.name}:${String(row.seq)}`);
      });

      api.action(
        action("widgets.create", {
          description: "Create a widget atomically with its record.",
          input: z.object({ id: z.string(), name: z.string(), failAfter: z.boolean().optional() }),
          output: z.object({ id: z.string(), seq: z.number() }),
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          run: ({ id, name, failAfter }) => {
            return api.db.transaction((tx) => {
              const emitted = tx.emit(WidgetCreated, { id, name });
              tx.insert(widgets).values({ id, name, seq: emitted.seq }).run();
              if (failAfter) throw new Error("boom after emit and insert");
              return { id, seq: emitted.seq };
            });
          },
        }),
      );
    }),
  );

  expect(openedDuringSetup).toBe(false);
  expect(clientThrewBeforeServe).toBe(true);

  await host.serve();
  expect(host.db.open).toBe(true);
  expect(host.db.appliedMigrations("widgets").map((m) => [m.version, m.name])).toEqual([[1, "create_widgets"]]);

  // Failing transaction: rolls back BOTH Drizzle row and journal record, and NEVER fires onCommit or handlers.
  await expect(
    host.call(actionName("widgets.create"), { id: "w-fail", name: "rolled-back", failAfter: true }),
  ).rejects.toThrow("boom after emit and insert");

  expect(host.db.client.select().from(widgets).all()).toEqual([]);
  expect((await host.records.read({ types: ["widget.created"] }))).toEqual([]);
  expect(onCommitObserved.filter((o) => o.records.some((r) => r.type === "widget.created"))).toEqual([]);

  // Successful transaction: commits BOTH atomically, fires onCommit AFTER commit with visible row, wakes handler.
  const created = (await host.call(actionName("widgets.create"), { id: "w-1", name: "alpha" })) as {
    id: string;
    seq: number;
  };
  expect(created.id).toBe("w-1");
  expect(host.db.client.select().from(widgets).all()).toEqual([{ id: "w-1", name: "alpha", seq: created.seq }]);
  const widgetCommits = onCommitObserved.filter((o) => o.records.some((r) => r.type === "widget.created"));
  expect(widgetCommits).toHaveLength(1);
  expect(widgetCommits[0]!.rowCount).toBe(1);

  await eventually(() => handledWidgets.length === 1, 5_000, "handler should run after commit");
  expect(handledWidgets).toEqual([`w-1:alpha:${String(created.seq)}`]);
});

test("api.db.transaction rejects async callbacks, enforces emit ownership, guards leaked tx, and isolates nested savepoints", async () => {
  const { host } = await makeHost({ database: ":memory:" });
  const observed: StoredRecord[] = [];
  let leakedTx: { emit: (...args: any[]) => unknown } | undefined;

  host.use(
    plugin("foreign", (api) => {
      api.declare(ForeignRecord);
    }),
    plugin("owner", (api) => {
      api.declare(WidgetCreated);
      api.db.migrate([
        {
          version: 1,
          name: "init",
          sql: "CREATE TABLE IF NOT EXISTS test_widgets (id TEXT PRIMARY KEY, name TEXT NOT NULL, seq INTEGER NOT NULL);",
        },
      ]);
      api.onCommit((records) => {
        for (const r of records) if (r.type === "widget.created") observed.push(r);
      });

      api.action(
        action("owner.asyncTx", {
          description: "Attempts an async transaction.",
          input: z.object({}),
          output: z.object({}),
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          run: () => {
            api.db.transaction((async (tx: any) => {
              const rec = tx.emit(WidgetCreated, { id: "async-1", name: "bad" });
              tx.insert(widgets).values({ id: "async-1", name: "bad", seq: rec.seq }).run();
            }) as unknown as (tx: any) => void);
            return {};
          },
        }),
      );

      api.action(
        action("owner.foreignEmit", {
          description: "Attempts to emit another plugin's record type.",
          input: z.object({}),
          output: z.object({}),
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          run: () => {
            api.db.transaction((tx) => {
              tx.emit(ForeignRecord, { id: "f-1" });
            });
            return {};
          },
        }),
      );

      api.action(
        action("owner.nestedSavepoint", {
          description: "Rolls back an inner savepoint while committing outer writes.",
          input: z.object({}),
          output: z.object({ ok: z.boolean() }),
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          run: () => {
            api.db.transaction((tx) => {
              leakedTx = tx;
              const outer = tx.emit(WidgetCreated, { id: "outer", name: "kept" });
              tx.insert(widgets).values({ id: "outer", name: "kept", seq: outer.seq }).run();
              try {
                tx.transaction((inner) => {
                  const dropped = inner.emit(WidgetCreated, { id: "inner", name: "dropped" });
                  inner.insert(widgets).values({ id: "inner", name: "dropped", seq: dropped.seq }).run();
                  throw new Error("rollback inner");
                });
              } catch {
                // Expected inner rollback.
              }
            });
            return { ok: true };
          },
        }),
      );
    }),
  );

  await host.serve();

  // Async transaction rejected, nothing committed, onCommit not called.
  await expect(host.call(actionName("owner.asyncTx"), {})).rejects.toThrow(/synchronous/i);
  expect(host.db.client.select().from(widgets).all()).toEqual([]);
  expect(observed).toEqual([]);

  // Foreign emit rejected inside tx.
  await expect(host.call(actionName("owner.foreignEmit"), {})).rejects.toThrow();

  // Nested savepoint rollback leaves only outer row + outer record.
  await host.call(actionName("owner.nestedSavepoint"), {});
  expect(host.db.client.select().from(widgets).all().map((r) => r.id)).toEqual(["outer"]);
  expect(observed.map((r) => (r.data as { id: string }).id)).toEqual(["outer"]);

  // Leaked tx cannot emit after transaction finished.
  expect(() => leakedTx?.emit(WidgetCreated, { id: "late", name: "nope" })).toThrow(/finished/i);
});

test("dynamic plugin.install runs migrations atomically and refuses broken migrations cleanly", async () => {
  const { home, host } = await makeHost();
  await host.serve();
  const owner = await connectAsOwner(home);
  cleanups.push(async () => {
    await owner.close().catch(() => {});
  });

  const pluginEntry = Bun.resolveSync("@niwa-labs/plugin", import.meta.dir);
  const goodFile = join(home, "good-plugin.ts");
  await writeFile(
    goodFile,
    `
    import { plugin } from ${JSON.stringify(pluginEntry)};
    export default plugin("dyn-db", (api) => {
      api.db.migrate([
        { version: 1, name: "init", sql: "CREATE TABLE IF NOT EXISTS dyn_rows (id TEXT PRIMARY KEY, val TEXT NOT NULL);" }
      ]);
    }, { version: "1.0.0" });
    `,
  );

  await owner.call(actionName("plugin.install"), { plugin: "dyn-db", module: goodFile });
  expect(host.db.appliedMigrations("dyn-db").map((m) => m.version)).toEqual([1]);

  const badFile = join(home, "bad-plugin.ts");
  await writeFile(
    badFile,
    `
    import { plugin } from ${JSON.stringify(pluginEntry)};
    export default plugin("dyn-db", (api) => {
      api.db.migrate([
        { version: 1, name: "init", sql: "CREATE TABLE IF NOT EXISTS dyn_rows (id TEXT PRIMARY KEY, val TEXT NOT NULL);" },
        { version: 2, name: "broken", sql: "NOT VALID SQL SYNTAX;" }
      ]);
    }, { version: "2.0.0" });
    `,
  );

  await expect(owner.call(actionName("plugin.install"), { plugin: "dyn-db", module: badFile })).rejects.toThrow();
  // Previous version stays installed and v2 migration was NOT recorded.
  expect(host.db.appliedMigrations("dyn-db").map((m) => m.version)).toEqual([1]);
});

test("ctx.db.transaction preserves client actor, issuedBy, causal chain, operation dedup, and rollback atomicity", async () => {
  const Attested = record("ctxdb.attested", z.object({ id: z.string(), note: z.string() }), {
    providerOnly: "ctxdb",
  });
  const Followed = record("ctxdb.followed", z.object({ id: z.string() }));

  const { home, host } = await makeHost();
  const committed: StoredRecord[] = [];

  host.use(
    plugin("ctxdb", (api) => {
      api.declare(Attested, Followed);
      api.db.migrate([
        {
          version: 1,
          name: "init_widgets",
          sql: "CREATE TABLE IF NOT EXISTS test_widgets (id TEXT PRIMARY KEY, name TEXT NOT NULL, seq INTEGER NOT NULL);",
        },
      ]);
      api.onCommit((records) => {
        for (const r of records) {
          if (r.type === Attested.name || r.type === Followed.name) committed.push(r);
        }
      });

      api.action(
        action("ctxdb.write", {
          description: "Write widget and emit two records atomically via ctx.db.transaction.",
          input: z.object({ id: z.string(), note: z.string(), failFirstTx: z.boolean().optional() }),
          output: z.object({ firstId: z.string(), secondId: z.string() }),
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          run: ({ id, note, failFirstTx }, ctx) => {
            if (failFirstTx) {
              try {
                ctx.db.transaction((tx) => {
                  const rec = tx.emit(Attested, { id: `${id}-rolled`, note });
                  tx.insert(widgets).values({ id: `${id}-rolled`, name: note, seq: rec.seq }).run();
                  throw new Error("rollback first tx");
                });
              } catch {
                // Swallow rollback to verify ordinal/cause cursor resets cleanly for the real commit.
              }
            }
            return ctx.db.transaction((tx) => {
              const first = tx.emit(Attested, { id, note });
              tx.insert(widgets).values({ id, name: note, seq: first.seq }).run();
              const second = tx.emit(Followed, { id });
              return { firstId: first.id, secondId: second.id };
            });
          },
        }),
      );
    }),
  );

  await host.serve();
  const owner = await connectAsOwner(home);
  cleanups.push(async () => {
    await owner.close().catch(() => {});
  });

  const result = (await owner.call(
    actionName("ctxdb.write"),
    { id: "a1", note: "verified", failFirstTx: true },
    { operation: "op-ctx-1" },
  )) as { firstId: string; secondId: string };

  // Rolled-back attempt left neither Drizzle row nor journal record nor onCommit entry,
  // and restored emit ordinals so the committed tx starts at emit/1 with cause: null.
  expect(host.db.client.select().from(widgets).all().map((w) => w.id)).toEqual(["a1"]);
  expect(committed.map((r) => r.id)).toEqual([result.firstId, result.secondId]);
  expect(result.firstId).toEndWith("/emit/1");
  expect(result.secondId).toEndWith("/emit/2");

  const [first, second] = committed;
  expect(first?.actor).toMatchObject({ kind: "client", principal: { kind: "owner" }, issuedBy: "ctxdb" });
  expect(first?.cause).toBeNull();
  expect(first?.root).toBe(first?.id);
  expect(second?.actor).toMatchObject({ kind: "client", principal: { kind: "owner" } });
  expect(second?.cause).toBe(first?.id);
  expect(second?.root).toBe(first?.id);

  // Repeating under the same client operation id deduplicates without writing new rows or records.
  const repeat = (await owner.call(
    actionName("ctxdb.write"),
    { id: "a1", note: "verified", failFirstTx: true },
    { operation: "op-ctx-1" },
  )) as { firstId: string; secondId: string };
  expect(repeat).toEqual(result);
  expect(committed).toHaveLength(2);
});

test("ctx.db.transaction inside an invocation preserves handler actor, invocation cause/root, and rolls back atomically", async () => {
  const Triggered = record("ctxinv.triggered", z.object({ id: z.string() }));
  const Recorded = record("ctxinv.recorded", z.object({ id: z.string() }));

  const { host } = await makeHost({ database: ":memory:" });
  const committed: StoredRecord[] = [];
  let attempts = 0;

  host.use(
    plugin("ctxinv", (api) => {
      api.declare(Triggered, Recorded);
      api.db.migrate([
        {
          version: 1,
          name: "init_widgets",
          sql: "CREATE TABLE IF NOT EXISTS test_widgets (id TEXT PRIMARY KEY, name TEXT NOT NULL, seq INTEGER NOT NULL);",
        },
      ]);
      api.onCommit((records) => {
        for (const r of records) if (r.type === Recorded.name) committed.push(r);
      });

      const persist = action("ctxinv.persist", {
        description: "Persist row and emit inside an invocation step.",
        input: z.object({ id: z.string() }),
        output: z.object({ recordId: z.string() }),
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: ({ id }, ctx) => {
          attempts += 1;
          return ctx.db.transaction((tx) => {
            const rec = tx.emit(Recorded, { id });
            tx.insert(widgets).values({ id, name: "from-handler", seq: rec.seq }).run();
            return { recordId: rec.id };
          });
        },
      });
      api.action(persist);
      api.on(Triggered, async (data, ctx) => {
        await ctx.call(persist, { id: data.id });
      });
    }),
  );

  await host.serve();
  const wake = await host.emit(Triggered, { id: "h1" });
  await eventually(() => committed.length === 1, 5_000, "invocation step should commit");

  expect(attempts).toBe(1);
  expect(host.db.client.select().from(widgets).all()).toEqual([
    { id: "h1", name: "from-handler", seq: committed[0]!.seq },
  ]);
  expect(committed[0]!.actor).toMatchObject({ kind: "handler", handler: "ctxinv/ctxinv.triggered" });
  expect(committed[0]!.cause).toBe(wake.id);
  expect(committed[0]!.root).toBe(wake.root);
  expect(committed[0]!.id).toEndWith("/emit/1");
});

test("re-entrant tx.emit inside onCommit queues FIFO so later listeners observe strictly monotonic seq order", async () => {
  const Primary = record("fifo.primary", z.object({ id: z.string() }));
  const Derived = record("fifo.derived", z.object({ id: z.string() }));
  const Third = record("fifo.third", z.object({ id: z.string() }));

  const { host } = await makeHost({ database: ":memory:" });
  const listenerBSeen: Array<{ type: string; seq: number }> = [];
  const feedSeen: Array<{ type: string; seq: number }> = [];

  // Plugin A is installed BEFORE Plugin B and synchronously commits Derived inside its onCommit listener.
  host.use(
    plugin("fifo-a", (api) => {
      api.declare(Primary, Derived);
      api.onCommit((records) => {
        for (const r of records) {
          if (r.type === Primary.name) {
            api.db.transaction((tx) => {
              tx.emit(Derived, { id: (r.data as { id: string }).id });
            });
          }
        }
      });
      api.action(
        action("fifo.trigger", {
          description: "Emit a primary record inside a transaction.",
          input: z.object({ id: z.string() }),
          output: z.object({ seq: z.number() }),
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          run: ({ id }) =>
            api.db.transaction((tx) => {
              const rec = tx.emit(Primary, { id });
              return { seq: Number(rec.seq) };
            }),
        }),
      );
    }),
  );

  // Plugin B is installed AFTER Plugin A, observes all commits, and emits Third when seeing Primary.
  host.use(
    plugin("fifo-b", (api) => {
      api.declare(Third);
      api.onCommit((records) => {
        for (const r of records) {
          if (r.type === Primary.name || r.type === Derived.name || r.type === Third.name) {
            listenerBSeen.push({ type: r.type, seq: Number(r.seq) });
          }
          if (r.type === Primary.name) {
            api.db.transaction((tx) => {
              tx.emit(Third, { id: (r.data as { id: string }).id });
            });
          }
        }
      });
    }),
  );

  await host.serve();
  const feed = host.records.since({ types: [Primary.name, Derived.name, Third.name] });
  const drainFeed = (async () => {
    for await (const rec of feed) {
      feedSeen.push({ type: rec.type, seq: Number(rec.seq) });
      if (feedSeen.length >= 3) break;
    }
  })();
  await Promise.resolve();

  await host.call(actionName("fifo.trigger"), { id: "e1" });
  await drainFeed;

  expect(listenerBSeen.map((x) => x.type)).toEqual([Primary.name, Derived.name, Third.name]);
  expect(listenerBSeen[0]!.seq).toBeLessThan(listenerBSeen[1]!.seq);
  expect(listenerBSeen[1]!.seq).toBeLessThan(listenerBSeen[2]!.seq);

  expect(feedSeen.map((x) => x.type)).toEqual([Primary.name, Derived.name, Third.name]);
  expect(feedSeen[0]!.seq).toBeLessThan(feedSeen[1]!.seq);
  expect(feedSeen[1]!.seq).toBeLessThan(feedSeen[2]!.seq);
});
