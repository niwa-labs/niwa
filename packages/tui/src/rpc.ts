import { connectLite, type LiteClient } from "@niwa-labs/client/lite";
import { surfaceLiveChannel, type ChangeNotice, type SurfaceReadOutput, type Stamp } from "@niwa-labs/surface";
import type { Principal } from "@niwa-labs/core";
import type { RunTuiOptions } from "./index.ts";
import type { Store } from "./state.ts";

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
  private drop() {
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
        await client.subscribe(surfaceLiveChannel(principal), (frame) => {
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
          view: s.view,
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
      } catch (e) {
        if (epoch !== this.generation) continue;
        const code = String((e as { code?: string })?.code ?? "");
        if (/denied|auth|forbidden/i.test(code) || (e as { denied?: unknown })?.denied) this.drop();
        else {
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
