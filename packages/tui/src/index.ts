import { connectLite } from "@niwa-labs/client/lite";
import { escapeForTerminal } from "@niwa-labs/surface/encoders";
import type { SurfaceReadOutput } from "@niwa-labs/surface";
import { prepare, preview, execute, openWeb } from "./actions.ts";
import { Connection } from "./rpc.ts";
import { plain, render } from "./render.ts";
import { Store, parseArgs, surfaceView, mouseKey } from "./state.ts";
import { frameWrite, terminal } from "./terminal.ts";

export interface RunTuiOptions {
  readonly home: string;
  readonly token?: string;
}
function edit(text: string, key: string) {
  return key === "erase" ? [...text].slice(0, -1).join("") : [...key].length === 1 ? text + key : text;
}
export async function runTui(args: string[], opts: RunTuiOptions): Promise<number> {
  try {
    const settings = parseArgs(args);
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      const client = await connectLite({ ...opts, id: "tui", timeoutMs: 5000 });
      try {
        const response = await client.call<SurfaceReadOutput>("surface.read", {
          scope: settings.scope,
          view: surfaceView(settings.view),
        });
        if (response.state !== "ok")
          throw Error(response.state === "unavailable" ? (response.reason ?? "Нет данных") : "Нет снимка");
        if (response.stamp.validUntil !== undefined && response.stamp.validUntil <= Date.now())
          throw Error("Срок доступа истёк");
        const snapshot = response.value;
        const section = settings.view === "work" ? "continue" : settings.view === "ops" ? "pools" : undefined;
        process.stdout.write(
          plain(
            section ? { ...snapshot, sections: snapshot.sections.filter((s) => s.id === section) } : snapshot,
          ),
        );
        return 0;
      } finally {
        await client.close();
      }
    }
    return await interactive(new Store(settings), opts);
  } catch (e) {
    console.error(escapeForTerminal(String(e)));
    return 1;
  }
}
async function interactive(s: Store, opts: RunTuiOptions) {
  const output = process.stdout;
  let closed = false;
  function draw() {
    if (closed) return;
    try {
      output.write(frameWrite(render(s, output.columns || 80, output.rows || 24)));
    } catch {
      tty.finish(1);
    }
  }
  const rpc = new Connection(opts, s, draw);
  let finish!: (code: number) => void;
  const done = new Promise<number>((resolve) => {
    finish = resolve;
  });
  let confirmation = "";
  async function key(k: string) {
    if (closed) return;
    const d = s.dialog;
    if (k === "q" && !d && !s.filtering) {
      tty.finish(0);
      return;
    }
    if (s.busy) return;
    s.message = "";
    if (k === "escape") {
      s.dialog = undefined;
      s.detail = false;
      s.agent = undefined;
      s.offset = 0;
      if (s.filtering) s.filter = "";
      s.filtering = false;
      return;
    }
    if (s.filtering) {
      if (k === "enter") s.filtering = false;
      else s.filter = edit(s.filter, k);
      return;
    }
    if (d) {
      if (!d.confirm) {
        if (k !== "enter") {
          d.values[d.field] = edit(d.values[d.field] ?? "", k);
          return;
        }
        if (d.field + 1 < d.fields.length) {
          d.field++;
          return;
        }
        const summary = preview(d);
        d.description.push("Выполнить · " + summary);
        d.confirm = true;
        confirmation = "";
        return;
      }
      if (k !== "enter") {
        confirmation = edit(confirmation, k);
        s.message = "Подтверждение · " + confirmation;
        return;
      }
      if (confirmation !== "ДА") {
        confirmation = "";
        s.message = "Введите ДА или Esc";
        return;
      }
      if (!rpc.client || !s.editable) {
        s.dialog = undefined;
        throw Error("Сначала сверьте снимок");
      }
      s.busy = true;
      try {
        const client = rpc.client;
        await rpc.refresh();
        if (client !== rpc.client || !s.editable || s.dialog !== d) throw Error("Снимок изменился");
        const result = await execute(client, s, d);
        if (s.dialog === d) s.message = result;
      } catch (e) {
        if (s.dialog === d) s.message = "Проверьте исход перед повтором · " + String(e);
      } finally {
        s.dialog = undefined;
        s.busy = false;
        void rpc.refresh();
      }
      return;
    }
    if (k.startsWith("mouse:")) {
      const tab = mouseKey(s, k);
      if (tab) {
        s.switchTab(tab);
        rpc.reset();
      }
      return;
    }
    if (k === "v" && s.view === "missions") {
      s.demo = !s.demo;
      s.agent = undefined;
      s.offset = 0;
      s.detail = false;
      return;
    }
    if (s.view === "missions" && !s.demo && (k === "[" || k === "]")) {
      s.cycleMission(k === "]" ? 1 : -1);
      void rpc.sample();
      return;
    }
    if ((s.demo || s.agent) && ["j", "down", "k", "up"].includes(k)) {
      s.moveAgent(k === "j" || k === "down" ? 1 : -1);
      return;
    }
    if (s.demo && ["a", "n", "o"].includes(k)) return;
    if (k === "j" || k === "down") s.move(1);
    else if (k === "k" || k === "up") s.move(-1);
    else if (k === "enter") s.detail = true;
    else if (k === "left" || k === "right") {
      s.detail = true;
      s.offset = Math.max(0, s.offset + (k === "right" ? 1 : -1) * Math.max(1, s.pageSize));
    } else if (k === "/") s.filtering = true;
    else if (k === "r") void rpc.refresh();
    else if (k === "g") {
      s.scope = s.scope.global ? { cwd: process.cwd() } : { global: true };
      rpc.reset();
    } else if (/^[1-6]$/.test(k) || k === "next" || k === "previous") {
      s.switchTab(k);
      rpc.reset();
    } else if (k === "o" || k === "a" || k === "n") {
      const client = rpc.client;
      if (!client || (!s.editable && k !== "o")) throw Error("Сначала сверьте снимок · r");
      s.busy = true;
      try {
        if (k === "o") await openWeb(client, s, opts.home);
        else {
          const item = s.item;
          const next = await prepare(client, s, k === "n");
          if (client === rpc.client && s.editable && item?.id === s.item?.id) s.dialog = next;
        }
      } finally {
        s.busy = false;
      }
    }
  }
  const tty = terminal()(
    (k) => {
      void key(k)
        .catch((e) => {
          s.message = String(e);
        })
        .finally(draw);
    },
    draw,
    (code) => {
      closed = true;
      finish(code);
    },
  );
  const tick = setInterval(() => {
      s.frame++;
      draw();
    }, 140),
    sample = setInterval(() => void rpc.sample(), 3000),
    poll = setInterval(() => void rpc.refresh(), 15000);
  try {
    draw();
    void rpc.refresh();
    return await done;
  } finally {
    closed = true;
    clearInterval(tick);
    clearInterval(sample);
    clearInterval(poll);
    tty.restore();
    rpc.close();
  }
}
