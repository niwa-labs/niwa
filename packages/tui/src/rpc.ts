import { connectLite, type LiteClient } from "@niwa-labs/client/lite";
import type { ChangeNotice, SurfaceReadOutput, Stamp } from "@niwa-labs/surface";
import type { Principal } from "@niwa-labs/core";
import type { RunTuiOptions } from "./index.ts";
import { toolMood } from "./mascot.ts";
import { readTelemetry } from "./telemetry.ts";
import { surfaceView, uri, type Store } from "./state.ts";

export class Connection {
  client?: LiteClient;
  private stamp?: Stamp;
  private generation = 0;
  private polling = false;
  private dirty = false;
  private closed = false;
  private revoked = false;
  private expiry?: ReturnType<typeof setTimeout>;
  private retry?: ReturnType<typeof setTimeout>;
  constructor(
    private opts: RunTuiOptions,
    private state: Store,
    private draw: () => void,
    private connect = connectLite,
  ) {}
  private sampling?: LiteClient;
  private streams = new Map<string, () => void>();
  private stopStreams() {
    for (const cancel of this.streams.values()) cancel();
    this.streams.clear();
  }
  private watch(client: LiteClient) {
    const s = this.state;
    const active = new Set(
      s.telemetry.agents?.flatMap((a) => (a.session && a.state === "working" ? [a.session] : [])),
    );
    for (const [id, stop] of this.streams)
      if (!active.has(id)) {
        stop();
        this.streams.delete(id);
      }
    for (const id of active) {
      if (this.streams.has(id)) continue;
      let stopped = false,
        cancel: (() => void) | undefined;
      this.streams.set(id, () => {
        stopped = true;
        cancel?.();
      });
      void client
        .subscribe("session:" + id, (frame) => {
          if (stopped || client !== this.client) return;
          const agent = s.telemetry.agents?.find((a) => a.session === id);
          if (!agent) return;
          const raw = frame.data as { event?: unknown };
          const event = (raw?.event ?? raw) as {
            kind?: string;
            text?: string;
            delta?: string;
            name?: string;
            tool?: string;
            role?: string;
          };
          if (!event || (event.role && event.role !== "assistant")) return;
          if (event.kind === "tool-call" || event.kind === "tool-result") {
            const tool = event.tool ?? event.name;
            agent.speech = event.kind === "tool-call" && typeof tool === "string" ? tool : undefined;
            agent.mood = typeof agent.speech === "string" ? toolMood(agent.speech) : "thinking";
          } else if (
            ["text", "assistant", "delta", "text.delta", "assistant.delta"].includes(event.kind ?? "delta")
          ) {
            const text = event.text ?? event.delta;
            if (typeof text !== "string") return;
            agent.speech = (agent.mood === "speaking" ? (agent.speech ?? "") : "") + text;
            agent.mood = "speaking";
          }
        })
        .then((stop) => {
          if (stopped) stop();
          else cancel = stop;
        })
        .catch(() => {
          if (!stopped) this.streams.delete(id);
        });
    }
  }
  async sample() {
    const client = this.client,
      s = this.state,
      doc = s.doc;
    if (!client || !doc || this.sampling === client) return;
    this.sampling = client;
    const item = s.item;
    const mission = s.mission;
    const selected =
      mission ?? (item?.subject.kind === "mission" && "id" in item.subject ? item.subject.id : undefined);
    try {
      const data = await readTelemetry(
        client,
        doc.scope,
        ["missions", "home"].includes(s.view),
        selected,
        item && uri(item),
        this.opts.home,
      );
      if (this.client !== client || s.doc !== doc) return;
      if (s.item?.id !== item?.id || mission !== s.mission) return;
      const seq = data.host?.seq,
        prev = s.telemetry.host?.seq;
      if (seq != null && prev != null && seq >= prev) s.samples = [...s.samples, seq - prev].slice(-96);
      if (data.mission?.mission !== s.telemetry.mission?.mission) s.agent = undefined;
      s.telemetry = data;
      this.watch(client);
    } catch {
      /* Optional telemetry never blocks a surface read. */
    } finally {
      if (this.sampling === client) this.sampling = undefined;
    }
  }
  private drop() {
    this.stopStreams();
    this.generation++;
    this.stamp = undefined;
    clearTimeout(this.retry);
    clearTimeout(this.expiry);
    this.state.clear();
    const old = this.client;
    this.client = undefined;
    void old?.close();
  }
  close() {
    this.closed = true;
    this.drop();
  }
  reset() {
    this.drop();
    void this.refresh();
  }
  invalidate(n: ChangeNotice) {
    if (this.closed) return;
    if (n.revoked) {
      this.revoked = true;
      this.drop();
      this.state.message = "Доступ отозван";
      this.draw();
      return;
    }
    this.state.status = "stale";
    this.draw();
    void this.refresh();
  }
  private async open(epoch: number) {
    const client = await this.connect({ ...this.opts, id: "tui", timeoutMs: 5000 });
    if (epoch !== this.generation) {
      await client.close();
      return;
    }
    this.client = client;
    try {
      const { principal } = await client.call<{ principal: Principal }>("access.mine", {});
      if (principal)
        await client.subscribe(`surface.live:${principal.kind}:${principal.id}`, (frame) => {
          if (epoch === this.generation) this.invalidate(frame.data as ChangeNotice);
        });
    } catch {
      /* Restricted principals can use conditional reads without live access. */
    }
  }
  async refresh() {
    if (this.closed || this.revoked) return;
    if (this.polling) {
      this.dirty = true;
      return;
    }
    this.polling = true;
    const s = this.state;
    do {
      this.dirty = false;
      clearTimeout(this.retry);
      const epoch = this.generation;
      try {
        if (!this.client) await this.open(epoch);
        if (epoch !== this.generation || !this.client) continue;
        const result = await this.client.call<SurfaceReadOutput>("surface.read", {
          scope: s.scope,
          view: surfaceView(s.view),
          ifStamp: this.stamp,
          maxItems: 256,
        });
        if (epoch !== this.generation || this.dirty) continue;
        if (result.state === "unavailable") {
          s.status = "stale";
          s.message = result.reason ?? "Недоступно";
          if (result.retryAfterMs !== undefined)
            this.retry = setTimeout(() => void this.refresh(), Math.max(500, result.retryAfterMs));
          continue;
        }
        if (
          result.state === "unchanged" &&
          (result.stamp.policy !== this.stamp?.policy || result.stamp.epoch !== this.stamp?.epoch)
        ) {
          this.drop();
          continue;
        }
        const doc = result.state === "ok" ? result.value : s.doc;
        if (!doc) throw Error("Нет исходного снимка");
        const until = result.stamp.validUntil;
        clearTimeout(this.expiry);
        if (until !== undefined) {
          if (until <= Date.now()) {
            this.drop();
            continue;
          }
          this.expiry = setTimeout(() => {
            this.drop();
            this.draw();
            void this.refresh();
          }, until - Date.now());
        }
        if (s.status !== "live") s.message = "";
        this.stamp = result.stamp;
        s.accept(doc);
        void this.sample();
      } catch (e) {
        if (epoch !== this.generation) continue;
        const code = String((e as { code?: string })?.code ?? "");
        if (/denied|auth|forbidden/i.test(code) || (e as { denied?: unknown })?.denied) this.drop();
        else {
          this.stopStreams();
          this.generation++;
          const old = this.client;
          this.client = undefined;
          void old?.close();
          this.stamp = undefined;
        }
        s.status = "disconnected";
        s.message = String(e);
      } finally {
        if (!this.closed) this.draw();
      }
    } while (this.dirty && !this.closed && !this.revoked);
    this.polling = false;
  }
}
