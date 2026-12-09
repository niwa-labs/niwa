// What the tests of the workflow package need besides the shared helpers: the stub plugin the
// script bridge is checked against, the id a request born in a record of a given name has, the
// factories of the plugins a workflow reads, which a plugin may reach only through their records,
// and the reference of `history.read` that a stub of it is held to.

import { action, issueId, record, recordId } from "@niwa-labs/core";
import { tryKvService } from "@niwa-labs/kv/records";
import { plugin } from "@niwa-labs/plugin";
import type { Plugin } from "@niwa-labs/plugin";
import type { RequestId } from "@niwa-labs/requests/records";
import { z } from "zod";

import { counter, gate } from "./index.ts";

export { describe } from "@niwa-labs/host";
export { CLEANUP_TIMER, WorktreeRefusal, git, registeredWorktree, worktreeGrantsFor } from "@niwa-labs/git";
export { historyRead } from "@niwa-labs/history/records";
export { kv } from "@niwa-labs/kv";
export { messages } from "@niwa-labs/messages";
export { TaskDone, tasks } from "@niwa-labs/tasks";
export { timer, timerList, timers } from "@niwa-labs/timer";
export { workflow } from "@niwa-labs/workflow";

/** A record a script waits for. */
export const StubFinished = record("stub.finished", z.object({ id: z.string() }));

/** A record a script may emit: the types of a script are `wf.<name>.*`. */
export const WfNote = record("wf.demo.note", z.object({ text: z.string() }));

/** The stub plugin: `stub.bump`, `stub.create`, `stub.finish` and `stub.hold`. Counters and gates live in the home, so they survive a restart of the host. */
export function stub(home: string): Plugin {
  return plugin("stub", (api) => {
    api.declare(StubFinished);
    api.db.migrate([
      {
        version: 1,
        name: "create_stub_counters",
        sql: "CREATE TABLE IF NOT EXISTS stub_counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);",
      },
    ]);
    api.action(
      action("stub.bump", {
        description: "Counts up the state of the plugin.",
        input: z.object({}),
        output: z.object({ count: z.number() }),
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: () => {
          const kvStore = tryKvService(api);
          return api.db.transaction((tx) => {
            if (kvStore !== undefined) {
              const prev = kvStore.get("stub", "count", tx);
              const next = (typeof prev?.value === "number" ? prev.value : 0) + 1;
              kvStore.set("stub", "count", next, { expectedVersion: prev?.version ?? 0, tx });
              return { count: next };
            }
            const row = tx.sqlite
              .query<{ value: number }, [string]>("SELECT value FROM stub_counters WHERE name = ?")
              .get("count");
            const next = (row?.value ?? 0) + 1;
            tx.sqlite.run(
              "INSERT INTO stub_counters (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
              ["count", next],
            );
            return { count: next };
          });
        },
      }),
    );
    api.action(
      action("stub.create", {
        description: "Makes a thing; counts the calls.",
        input: z.object({ name: z.string() }),
        output: z.object({ id: z.string() }),
        recovery: "do-not-repeat",
        effect: "write",
        world: "local",
        run: ({ name }) => {
          counter(home, "w1.create").hit();
          return { id: `t-${name}` };
        },
      }),
    );
    api.action(
      action("stub.finish", {
        description: "Finishes a thing: writes the record a script waits for.",
        input: z.object({ id: z.string() }),
        output: z.object({ id: z.string() }),
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async ({ id }, ctx) => {
          await ctx.emit(StubFinished, { id });
          return { id };
        },
      }),
    );
    api.action(
      action("stub.hold", {
        description: "Answers when the test opens the gate of its name; counts the calls.",
        input: z.object({ name: z.string() }),
        output: z.object({ name: z.string() }),
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async ({ name }) => {
          counter(home, `w1.hold.${name}`).hit();
          await gate(home, `w1.hold.${name}`).wait();
          return { name };
        },
      }),
    );
  });
}

/** The id niwa would issue to a request born in a record named `name`; a test that writes `request.created` by hand gets the same id for the same name. */
export function requestIdOf(name: string): RequestId {
  return issueId("request", recordId(`test:${name}`), []);
}
