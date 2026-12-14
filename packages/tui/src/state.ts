import { formatTarget, type Item, type GlanceDoc, type ScopeHint } from "@niwa-labs/surface";
export const tabs = ["Ждут меня", "Работа", "Пулы", "Миссии", "Прогресс"];
export const views = ["inbox", "home", "ops", "missions", "progress"];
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
  return { scope: scope ?? { cwd: process.cwd() }, view: view ?? "inbox", compact, color };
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
  switchTab(key: string) {
    const next = key === "next" ? this.tab + 1 : key === "previous" ? Math.max(this.tab, 0) - 1 : Number(key) - 1;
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
        (this.tab === 2 && s.id !== "pools") ||
        (this.tab === 1 && s.id !== "continue")
          ? []
          : s.items,
      ) ?? [];
    return items.filter(
      (i) =>
        (!this.filter ||
          (i.title + " " + i.short + " " + i.id).toLowerCase().includes(this.filter.toLowerCase())) &&
        (this.tab !== 1 || ["session", "run", "mission"].includes(i.subject.kind)),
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
    this.selected = rows[Math.max(0, Math.min(rows.length - 1, rows.findIndex((i) => i.id === id) + step))]?.id;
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
  return formatTarget(item.open);
}
export function subjectId(item: Item) {
  return "id" in item.subject ? item.subject.id : undefined;
}
