import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { act } from "react";

import { ChatComposer } from "../src/index.ts";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  GlobalRegistrator.register();
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  ({ createRoot } = await import("react-dom/client"));
});

afterAll(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
  await GlobalRegistrator.unregister();
});

async function mount(element: React.ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(element));
  return { host, root };
}

test("suggestions fill the editor, a failed submit keeps the text and retry clears it", async () => {
  const calls: string[] = [];
  const { host, root } = await mount(
    <ChatComposer suggestions={["Что нового?"]} onSend={async text => {
      calls.push(text);
      if (calls.length === 1) throw new Error("Нет связи");
    }} />,
  );
  try {
    const field = host.querySelector("textarea")!;
    await act(async () => host.querySelector("button")!.click());
    expect(field.value).toBe("Что нового?");
    expect(calls).toEqual([]);
    const submit = () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); };
    await act(async () => { submit(); submit(); });
    expect(calls).toEqual(["Что нового?"]);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Нет связи");
    expect(field.value).toBe("Что нового?");
    await act(async () => submit());
    expect(calls).toHaveLength(2);
    expect(field.value).toBe("");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("interrupt permission alone does not create an editable composer", async () => {
  let stopped = 0;
  const { host, root } = await mount(<ChatComposer onStop={async () => { stopped++; }} />);
  try {
    expect(host.querySelector("textarea")).toBeNull();
    await act(async () => host.querySelector("button")!.click());
    expect(stopped).toBe(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
