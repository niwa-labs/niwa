import { NiwaSpinner } from "@niwa-labs/ui";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@niwa-labs/ui-kit";
import { NiwaProvider } from "@niwa-labs/ui";
import { useState, useEffect } from "react";
import { createWebClient, readBasePath, type TransportOptions } from "./client.ts";
import { Shell } from "./shell.tsx";
import { useRoute } from "./router.tsx";

export { readBasePath } from "./client.ts";

export async function bootCockpit(options: TransportOptions = {}) {
  const web = createWebClient(options);
  try {
    const viewer = await web.client.viewer();
    await web.listen();
    const catalog = await web.catalogue().catch(() => null);
    if (web.closed) throw Error("Доступ отозван");
    const queries = new QueryClient();
    return {
      base: web.base,
      web,
      viewer,
      catalog,
      queries,
      stop() {
        web.stop();
        queries.clear();
      },
    };
  } catch (e) {
    web.stop();
    throw e;
  }
}
export type Cockpit = Awaited<ReturnType<typeof bootCockpit>>;
export function CockpitApp({ cockpit: c }: { cockpit: Cockpit }) {
  const route = useRoute(c.web);
  const [denied, set] = useState(false);
  useEffect(() => {
    const revoke = () => {
      c.queries.clear();
      set(true);
    };
    c.web.revoked.add(revoke);
    if (c.web.closed) revoke();
    return () => {
      c.web.revoked.delete(revoke);
    };
  }, [c]);
  if (denied) return <p role="alert">Доступ отозван. Войдите заново.</p>;
  return (
    <QueryClientProvider client={c.queries}>
      <TooltipProvider>
        <NiwaProvider client={c.web.client} navigation={route.nav}>
          <Shell cockpit={c} route={route} />
        </NiwaProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}
export async function mountCockpit(container: Element) {
  const root = createRoot(container);
  root.render(<p role="status"><NiwaSpinner aria-hidden /> Подключаемся к Niwa…</p>);
  try {
    const base = readBasePath();
    const cockpit = await bootCockpit({ base });
    root.render(<CockpitApp cockpit={cockpit} />);
    return () => {
      root.unmount();
      cockpit.stop();
    };
  } catch (e) {
    root.render(
      <main role="alert">
        <h1>Не удалось открыть Niwa</h1>
        {String(e)} <button onClick={() => location.reload()}>Повторить</button>
      </main>,
    );
  }
}
