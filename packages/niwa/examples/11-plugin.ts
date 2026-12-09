// A plugin file: a host loads it with `niwa.use(...)`; run on its own it does nothing.
//
// A whole plugin in one file. Connected with `niwa.use(nightDigest)`, where `niwa` is the host.
//
// Inside the plugin the parameter is called `api`: it is the plugin API, a different object
// from the host. `api` declares, listens, registers, and accesses the shared SQLite database;
// the host installs plugins and serves.
// Unloading it removes what it registered; the records and tables it wrote remain.

import { kvGet, kvService, kvSet } from "@niwa-labs/kv";
import { plugin } from "@niwa-labs/plugin";
import { timer } from "@niwa-labs/timer";
import { TaskDone } from "@niwa-labs/tasks";
import { sendTelegram } from "./03-action.ts";

const NAMESPACE = "night-digest";
const KEY = "done-today";

export default plugin("night-digest", (api) => {
  api.needs({ actions: [kvGet, kvSet] });

  // Append each completed task atomically inside a synchronous SQLite transaction.
  api.on(TaskDone, (task) => {
    const store = kvService(api);
    api.db.transaction((tx) => {
      const current = store.get(NAMESPACE, KEY, tx);
      const list = Array.isArray(current?.value) ? (current.value as string[]) : [];
      store.set(NAMESPACE, KEY, [...list, task.task], { expectedVersion: current?.version ?? 0, tx });
    });
  });

  // `timer.daily("21:00")` is a trigger, not a record type: the type "timer.fired"
  // with the filter { timer: "daily:21:00" }. Do not pass it to `api.declare`: the
  // host refuses a trigger. The trigger carries its schedule, so subscribing to it
  // offers the timer, and the `timers` plugin (see 01-my-harness.ts) schedules it.
  api.on(timer.daily("21:00"), async (_, step) => {
    const store = kvService(api);
    const batch = api.db.transaction((tx) => {
      const current = store.get(NAMESPACE, KEY, tx);
      const items = Array.isArray(current?.value) ? (current.value as string[]) : [];
      if (items.length === 0) return [];
      store.set(NAMESPACE, KEY, [], { expectedVersion: current?.version ?? 0, tx });
      return items;
    });
    if (batch.length === 0) return;

    await step(sendTelegram, { text: `Closed today:\n${batch.join("\n")}` });
  });
});
