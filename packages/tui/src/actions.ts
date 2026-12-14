import { buildCockpitUrl, discoverWebEndpointLite } from "@niwa-labs/adapters/lite";
import type { LiteClient } from "@niwa-labs/client/lite";
import { spawn } from "node:child_process";
import { subjectId, uri, type Store, type Dialog } from "./state.ts";

export async function endpointUrl(client: LiteClient, home: string, target?: string) {
  const endpoint = await discoverWebEndpointLite(home, client, { target });
  if (!endpoint) return;
  const value = endpoint.url ?? (target ? buildCockpitUrl(endpoint.origin, target) : endpoint.origin);
  if (!value) return;
  return cockpitUrl(value, endpoint.origin);
}
export async function openWeb(client: LiteClient, s: Store, home: string) {
  const target = s.item && uri(s.item);
  if (target) await client.call("surface.resolve", { target });
  const url = await endpointUrl(client, home, target);
  if (!url) {
    s.message = "Cockpit недоступен";
    return;
  }
  await launch(url);
}
export function cockpitUrl(value: string, origin?: string) {
  const url = new URL(value);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    (origin && origin !== url.origin) ||
    (!/^(?:niwa-[a-f0-9]{16}[.])?localhost$/.test(url.hostname) &&
      !["127.0.0.1", "[::1]"].includes(url.hostname)) ||
    url.searchParams.has("secret") ||
    url.pathname.startsWith("/login")
  )
    throw Error("Недоступный адрес Cockpit");
  return url;
}
async function launch(url: URL) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open",
      [url.href],
      { stdio: "ignore" },
    );
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? resolve() : reject(Error("Не удалось открыть Cockpit"))));
  });
}
type Profile = { name: string; model?: string; block?: string; sandbox?: unknown; primary?: boolean };
async function preflight(client: LiteClient, s: Store) {
  const cwd = s.doc?.scope.worktree ?? s.doc?.scope.rootPath ?? s.scope.cwd;
  if (!cwd) throw Error("Нет рабочего дерева · g выбрать текущий проект");
  const config = await client.call<{ harnesses: Profile[] }>("session.overview", { detail: "full" });
  const profile =
    config.harnesses.find((h) => h.primary && !h.block) ?? config.harnesses.find((h) => !h.block);
  if (!profile) throw Error("Нет доступного профиля");
  const { name: harness, model, sandbox } = profile;
  const pool = await client.call<{ pool: string; available: boolean; reason?: string }>(
    "session.pool.resolve",
    {
      harness,
      model,
    },
  );
  if (!pool.available) throw Error(pool.pool + " · " + (pool.reason ?? "Пул занят"));
  return { cwd, harness, model, sandbox, pool: pool.pool };
}
type Request = {
  id: string;
  status: string;
  input: { kind: string; title: string; detail?: string; options?: { id: string; label: string }[] };
};
const request = (client: LiteClient, id: string) =>
  client.call<Request>("request.get", { id, detail: "full" });
export async function prepare(client: LiteClient, s: Store, launch: boolean): Promise<Dialog> {
  const common = { field: 0, values: [""], confirm: false };
  if (launch) {
    const info = await preflight(client, s);
    return {
      ...common,
      kind: "launch",
      title: "Новая сессия",
      description: [
        info.cwd,
        info.harness + " · " + (info.model ?? "по умолчанию"),
        "Пул " + info.pool + " готов",
        "Доступ · " + JSON.stringify(info.sandbox ?? "по профилю"),
      ],
      fields: ["Задача"],
      signature: JSON.stringify(info),
    };
  }
  const item = s.item,
    id = item && subjectId(item);
  if (!item || !id) throw Error("Выберите объект");
  const subject = item.id;
  if (item.subject.kind === "request") {
    if (!item.commands.includes("request.answer")) throw Error("Ответ недоступен · o Cockpit");
    const req = await request(client, id);
    if (req.status !== "open" || !["choice", "text", "confirm"].includes(req.input.kind))
      throw Error("Для этой формы нажмите o · Cockpit");
    const choices = req.input.options;
    return {
      ...common,
      subject,
      kind: "answer",
      title: "Ответить · " + req.id,
      description: [
        req.input.title,
        req.input.detail ?? "",
        ...(choices ?? []).map((c, i) => i + 1 + " · " + c.label),
      ],
      choices,
      fields: [choices ? "Номер варианта" : "Ответ"],
      signature: JSON.stringify(req),
    };
  }
  if (item.subject.kind === "operation") {
    const op = await client.call<{ revision: number; state: string; reason?: string }>(
      "session.operation.get",
      {
        operation: id,
      },
    );
    if (op.state !== "uncertain" || !item.commands.includes("session.operation.resolve"))
      throw Error("Сверено · " + op.state);
    return {
      ...common,
      subject,
      version: op.revision,
      kind: "resolve",
      title: "Сверка · " + id + " · v" + op.revision,
      description: [
        op.reason ?? op.state,
        "attach — подтверждено · absent — вернуть в очередь · abandon — прекратить",
      ],
      fields: ["Решение", "Доказательство", "Причина"],
      values: ["", "", ""],
    };
  }
  throw Error("Подробности · o открыть в Cockpit");
}
export function preview(d: Dialog) {
  const answer = d.values[0]?.trim();
  if (!answer || d.values.some((v) => !v.trim())) throw Error("Заполните все поля");
  if (d.choices) {
    const choice = d.choices[Number(answer) - 1];
    if (!choice) throw Error("Укажите номер варианта");
    return choice.label;
  }
  if (d.kind === "resolve" && !["attach", "absent", "abandon"].includes(answer))
    throw Error("Укажите attach, absent или abandon");
  return answer;
}
export async function execute(client: LiteClient, s: Store, d: Dialog) {
  if (!d.confirm) throw Error("Действие не подтверждено");
  const key = crypto.randomUUID();
  const opts = { operation: key };
  const valid = () => {
    if (!s.editable || s.dialog !== d) throw Error("Сначала сверьте снимок");
  };
  valid();
  const [value, evidenceRef, reason] = d.values;
  if (d.kind === "launch") {
    const info = await preflight(client, s);
    valid();
    if (JSON.stringify(info) !== d.signature) throw Error("Изменились условия запуска");
    const result = await client.call<{ session: string }>(
      "session.start",
      { cwd: info.cwd, harness: info.harness, model: info.model, prompt: value, operation: key },
      opts,
    );
    return "Запущена сессия " + result.session;
  }
  const id = s.item && subjectId(s.item);
  if (!id || s.item?.id !== d.subject) throw Error("Объект изменился");
  if (d.kind === "answer") {
    const req = await request(client, id);
    valid();
    if (req.status !== "open" || JSON.stringify(req) !== d.signature) throw Error("Вопрос изменился");
    const answer = d.choices ? { ids: [d.choices[Number(value) - 1]!.id] } : { text: value };
    const result = await client.call<{ accepted: boolean; reason?: string }>(
      "request.answer",
      { id: req.id, answer },
      opts,
    );
    return result.accepted ? "Ответ принят" : (result.reason ?? "Ответ не принят");
  }
  const result = await client.call<{ state: string }>(
    "session.operation.resolve",
    { operation: id, key, expectedRev: d.version, decision: value?.trim(), reason, evidenceRef },
    opts,
  );
  return "Сверено · " + result.state;
}
