import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { NiwaMark, NiwaSpinner, niwaFavicon, niwaFrame, niwaSymbol } from "../src/index.ts";

test("the web, terminal and program marks use the same seed and folded leaves", async () => {
  const svg = decodeURIComponent(niwaFavicon().split(",")[1]!);
  const mark = renderToStaticMarkup(<NiwaMark />);
  const spinner = renderToStaticMarkup(<NiwaSpinner />);
  for (const [, path] of svg.matchAll(/ d="([^"]+)"/g)) {
    expect(mark).toContain(path!);
    expect(spinner).toContain(path!);
  }
  expect(spinner).toContain("niwa-spinner");
  expect([0, 1, 2, 3].map(niwaFrame)).toEqual(["◇", niwaSymbol, "◆", niwaSymbol]);
  expect(svg).not.toContain("<text");
  for (const path of ["../assets/niwa-app.svg", "../../../integrations/mcpb/niwa.svg"]) {
    expect((await Bun.file(import.meta.dir + "/" + path).text()).trim()).toBe(svg);
  }
  expect(await Bun.file(import.meta.dir + "/../../cockpit/index.html").text()).toContain(niwaFavicon());
});
