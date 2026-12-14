import { safeTargetUri } from "@niwa-labs/surface/encoders";
import { previewStage, type Telemetry } from "./telemetry.ts";
import type { Item, GlanceDoc, ScopeHint } from "@niwa-labs/surface";
export const tabs = ["Обзор", "Ждут меня", "Работа", "Пулы", "Свормы", "Прогресс"];
export const views = ["home", "inbox", "work", "ops", "missions", "progress"];
export const surfaceView = (view: string) => (view === "work" ? "home" : view);
export type Hit = { x: number; y: number; width: number; height: number } & (
  | { kind: "tab"; key: string }
  | { kind: "row"; id: string }
  | { kind: "agent"; id: string }
  | { kind: "detail" }
);
export function parseArgs(args: string[]) {
  let scope: ScopeHint | undefined,
    view: string | undefined,
    compact = false,
    color = process.env.NO_COLOR === undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--compact") compact = true;
    else if (a === "--no-color") color = false;
    else if (["--cwd", "--session", "--global", "--here"].includes(a)) {
      if (scope) throw Error("Укажите одну область");
      if (a === "--here") scope = { cwd: process.cwd() };
      else if (a === "--global") scope = { global: true };
      else {
        const value = args[++i];
        if (!value || value.startsWith("--")) throw Error("Введите значение " + a);
        scope = a === "--cwd" ? { cwd: value } : { session: value };
      }
    } else if (!view && /^[a-z][a-z0-9._-]{0,63}$/.test(a)) view = a;
    else throw Error("Неизвестный аргумент " + a);
  }
  return {
    scope: scope ?? { cwd: process.cwd() },
    view: view === "pools" ? "ops" : (view ?? "home"),
    compact,
    color,
  };
}
export type Dialog = {
  kind: "answer" | "resolve" | "launch";
  title: string;
  description: string[];
  fields: string[];
  values: string[];
  field: number;
  confirm: boolean;
  subject?: string;
  version?: number;
  choices?: { id: string; label: string }[];
  signature?: string;
};
export class Store {
  tab: number;
  view: string;
  scope: ScopeHint;
  doc?: GlanceDoc;
  selected?: string;
  detail = false;
  offset = 0;
  frame = 0;
  demo = false;
  mission?: string;
  agent?: string;
  hits: Hit[] = [];
  samples: number[] = [];
  telemetry: Telemetry = {};
  pageSize = 1;
  moveAgent(step: number) {
    const agents = this.demo ? previewStage(this.frame).agents : this.telemetry.agents;
    if (!agents?.length) return;
    const index = agents.findIndex((a) => a.id === this.agent);
    this.agent = agents[(Math.max(index, 0) + step + agents.length) % agents.length]?.id;
    this.offset = 0;
  }
  cycleMission(step: number) {
    const missions = this.telemetry.missions;
    if (!missions?.length) return;
    const index = missions.findIndex((m) => m.mission === this.telemetry.mission?.mission);
    const id = missions[(index + step + missions.length) % missions.length]!.mission;
    this.select(this.rows.find((i) => i.subject.kind === "mission" && subjectId(i) === id)?.id);
    this.mission = id;
  }
  select(id?: string) {
    this.telemetry.url = undefined;
    this.selected = id;
    this.mission = undefined;
    this.agent = undefined;
    this.offset = 0;
  }
  switchTab(key: string) {
    const next =
      key === "next" ? this.tab + 1 : key === "previous" ? Math.max(this.tab, 0) - 1 : Number(key) - 1;
    this.tab = (next + views.length) % views.length;
    this.view = views[this.tab]!;
    this.clear();
  }
  filter = "";
  filtering = false;
  dialog?: Dialog;
  status: "live" | "stale" | "disconnected" = "disconnected";
  message = "";
  busy = false;
  checked = 0;
  constructor(public options: ReturnType<typeof parseArgs>) {
    this.view = options.view;
    this.scope = options.scope;
    this.tab = views.indexOf(this.view);
  }
  get rows() {
    const items =
      this.doc?.sections.flatMap((s) =>
        s.status === "unavailable" ||
        (this.view === "ops" && s.id !== "pools") ||
        (this.view === "work" && s.id !== "continue")
          ? []
          : s.items,
      ) ?? [];
    return items.filter(
      (i) =>
        (!this.filter ||
          (i.title + " " + i.short + " " + i.id).toLowerCase().includes(this.filter.toLowerCase())) &&
        (this.view !== "work" || ["session", "run", "mission"].includes(i.subject.kind)),
    );
  }
  get item() {
    return this.rows.find((i) => i.id === this.selected) ?? this.rows[0];
  }
  get editable() {
    return (
      this.status === "live" &&
      this.doc?.scope.kind !== "empty" &&
      this.doc?.sections.every((s) => s.status === "fresh") === true
    );
  }
  move(step: number) {
    this.offset = 0;
    const rows = this.rows;
    const id = this.item?.id;
    this.select(rows[Math.max(0, Math.min(rows.length - 1, rows.findIndex((i) => i.id === id) + step))]?.id);
  }
  accept(doc: GlanceDoc) {
    this.doc = doc;
    this.checked = Date.now();
    this.status = doc.sections.some((s) => s.status !== "fresh") ? "stale" : "live";
    if (this.selected !== this.item?.id) this.offset = 0;
    this.selected = this.item?.id;
    if (this.dialog?.subject && this.dialog.subject !== this.item?.id) {
      this.dialog = undefined;
      this.message = "Объект изменился · откройте заново";
    }
  }
  clear() {
    this.doc = undefined;
    this.telemetry = {};
    this.agent = undefined;
    this.mission = undefined;
    this.samples = [];
    this.hits = [];
    this.demo = false;
    this.checked = 0;
    this.selected = undefined;
    this.dialog = undefined;
    this.message = "";
    this.offset = 0;
    this.detail = false;
    this.filter = "";
    this.filtering = false;
    this.status = "disconnected";
  }
}
export function uri(item: Item) {
  return safeTargetUri(item.open);
}
export function subjectId(item: Item) {
  return "id" in item.subject ? item.subject.id : undefined;
}

export function mouseKey(s: Store, key: string) {
  const [, b, x, y] = key.split(":").map(Number);
  if (!x || !y) return;
  const hit = s.hits.find((h) => x >= h.x && x < h.x + h.width && y >= h.y && y < h.y + h.height);
  if (b === 64 || b === 65) {
    const step = b === 64 ? -1 : 1;
    if (hit?.kind === "detail") s.offset = Math.max(0, s.offset + step);
    else if (hit?.kind === "agent") s.moveAgent(step);
    else s.move(step);
  } else if (hit?.kind === "tab") return hit.key;
  else if (hit?.kind === "row") s.select(hit.id);
  else if (hit?.kind === "agent") {
    s.agent = hit.id;
    s.offset = 0;
  }
}
