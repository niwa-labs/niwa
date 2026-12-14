// Run in a separate process so React and the import map entries start with a clean DOM.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { strict as assert } from "node:assert";

GlobalRegistrator.register({ url: "file:///", settings: { disableCSSFileLoading: true } });
const root = document.createElement("div");
root.id = "root";
document.body.append(root);
globalThis.EventSource = undefined;
globalThis.fetch = async (url, options) => {
  if (url === "/api/viewer") return Response.json({ owner: true, id: "owner", actions: [] });
  if (url === "/api/catalogue") return Response.json({ modules: [], views: [], favorites: [] });
  if (url === "/api/call") {
    const { action } = JSON.parse(options.body);
    if (action === "surface.read")
      return Response.json({
        state: "ok",
        value: { view: "home", scope: { kind: "global" }, sections: [], asOf: 100 },
        stamp: { rev: "1" },
      });
    return Response.json({ items: [] });
  }
  throw Error(url);
};
const dir = process.argv[2];
const manifest = JSON.parse(readFileSync(join(dir, ".vite", "manifest.json"), "utf8"));
await import(pathToFileURL(join(dir, manifest["index.html"].file)).href);
for (let i = 0; i < 100 && !root.querySelector("[data-niwa-glance]"); i++)
  await new Promise((r) => setTimeout(r, 20));
assert.equal(root.querySelectorAll("nav button").length, 4);
assert.equal(root.querySelector("[data-niwa-glance]")?.getAttribute("data-niwa-glance"), "home");
process.exit(0);
