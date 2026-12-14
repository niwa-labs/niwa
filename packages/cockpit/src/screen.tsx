import { NiwaSpinner } from "@niwa-labs/ui";
import { lazy, Suspense, useMemo } from "react";
import { DataValue } from "@niwa-labs/ui-kit";
import {
  GlanceView,
  ScreenErrorBoundary,
  useNiwa,
  useNavigation,
  useSnapshot,
  formatTarget,
  type Target,
  type UiModuleBundle,
  type Item,
  type ScopeHint,
} from "@niwa-labs/ui";
import type { SurfaceResolveOutput, SurfaceCatalogOutput } from "@niwa-labs/surface/contract";
import { normalizeBasePath } from "./client.ts";

export function moduleAsset(path: string, id: string, base = "") {
  const prefix = normalizeBasePath(base);
  let inner = path;
  if (prefix !== "") {
    if (!path.startsWith(prefix + "/")) throw Error("Некорректный адрес модуля");
    inner = path.slice(prefix.length);
  }
  if (
    !/^\/modules\/[a-z0-9._-]+\/[a-z0-9_-]+\/[a-z0-9._-]+\.(js|css)$/i.test(inner) ||
    inner.split("/")[2] !== id ||
    id === ".." ||
    id === "."
  )
    throw Error("Некорректный адрес модуля");
  return path;
}
export async function loadScreen(
  module: SurfaceCatalogOutput["modules"][number],
  id: string,
  load: (url: string) => Promise<{ default: UiModuleBundle }> = (url) => import(/* @vite-ignore */ url),
  base = "",
) {
  if (!module.screens.some((s) => s.id === id)) throw Error("Экран отсутствует");
  const url = moduleAsset(module.entry, module.id, base);
  for (const path of module.styles ?? []) {
    const href = moduleAsset(path, module.id, base);
    if (!document.querySelector('link[href="' + href + '"]')) {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = href;
      document.head.append(link);
    }
  }
  const { default: bundle } = await load(url);
  const screen = bundle.screens[id];
  if (bundle.id !== module.id || !screen) throw Error("Модуль недоступен");
  return { default: typeof screen === "function" ? screen : screen.component };
}
export function Screen({
  to,
  layout,
  catalog,
  item,
  scope,
  base = "",
}: {
  to: Target;
  layout: "full" | "pane";
  catalog: CockpitCatalog;
  item?: Item;
  scope: ScopeHint;
  base?: string;
}) {
  const client = useNiwa();
  const nav = useNavigation();
  const result = useSnapshot(
    [to, layout, scope],
    async () => ({
      value: await client.call<SurfaceResolveOutput>("surface.resolve", { target: to, layout, scope }),
    }),
    "surface",
    to.type !== "view",
  );
  const info = result.data;
  const related = to.type === "entity" ? info?.related?.find((r) => r.section === to.section) : undefined;
  const screen = related ?? info?.screen;
  const module = catalog?.modules.find((m) => m.id === screen?.moduleId);
  const id = screen?.screenId;
  const View = useMemo(() => (module && id ? lazy(() => loadScreen(module, id, undefined, base)) : null), [module, id, base]);
  if (to.type === "view") return <GlanceView view={to.id} scope={to.scope ?? scope} layout={layout} />;
  const fallback = (
    <>
      {info?.fallback ? (
        <GlanceView doc={info.fallback} layout={layout} />
      ) : (
        <>
          <p>{info?.reason ?? result.error?.message ?? "Стандартный просмотр"}</p>
          <DataValue value={item ?? to} />
        </>
      )}
    </>
  );
  if (!info && result.loading) return <p role="status"><NiwaSpinner aria-hidden /> Открываем…</p>;
  const layouts = module?.screens.find((s) => s.id === id)?.layouts;
  if (!View || !layouts?.includes(layout)) return fallback;
  const params = to.type === "screen" ? to.params : { ...to.ref, section: to.section, anchor: to.anchor };
  return (
    <ScreenErrorBoundary
      key={formatTarget(to)}
      fallback={
        <>
          <p role="alert">Не удалось открыть экран</p>
          {fallback}
        </>
      }
    >
      {to.type === "entity" && !!info?.related?.length && (
        <div className="tools">
          <button onClick={() => nav.navigate({ type: "entity", ref: to.ref })}>Обзор</button>
          {info.related.map((r) => (
            <button
              key={r.section}
              aria-pressed={to.section === r.section}
              onClick={() => nav.navigate({ ...to, section: r.section })}
            >
              {r.title ?? r.section}
            </button>
          ))}
        </div>
      )}
      <Suspense fallback={<p>Загружаем экран…</p>}>
        <View params={params} target={to} client={client} layout={layout} />
      </Suspense>
    </ScreenErrorBoundary>
  );
}
type CockpitCatalog = SurfaceCatalogOutput | null;
