/** The frame of the cockpit: navigation, the status bar and the place a page is drawn in. */

import { FaultNotice, PageLink, Slot, useHost, useViewer } from "@niwa-labs/cockpit-sdk";
import type { PluginFault } from "@niwa-labs/cockpit-sdk";
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Outlet } from "@tanstack/react-router";

import { useFaults } from "./faults.tsx";
import { Navigation } from "./navigation.tsx";
import { readPreference, savePreference } from "./preferences.ts";

function Faults({ faults }: { faults: readonly PluginFault[] }) {
  if (faults.length === 0) return null;
  return (
    <div data-slot="faults" className="flex flex-col gap-1 border-b p-2">
      {faults.map((fault, index) => (
        <FaultNotice key={`${fault.plugin}:${fault.phase}:${String(index)}`} fault={fault} />
      ))}
    </div>
  );
}

export function Shell() {
  const viewer = useViewer();
  const host = useHost();
  const stop = useMutation({ mutationFn: () => host.call("niwa.host.stop", {}) });
  const faults = useFaults();
  const [compact, setCompact] = useState(() => readPreference("navigation") === "compact");
  return (
    <div data-slot="shell" className="desk-shell" data-compact={compact}>
      <Navigation compact={compact} toggle={() => {
        savePreference("navigation", compact ? "full" : "compact");
        setCompact(!compact);
      }} />
      <div className="desk-body">
        <Faults faults={faults} />
        <main>
          <Outlet />
        </main>
        <footer data-slot="status-bar" className="desk-footer">
          <Slot name="shell.status" />
          {viewer.can("niwa.host.stop") && <button disabled={stop.isPending || stop.isSuccess} onClick={() => {
            if (window.confirm("Остановить хост Niwa и его сессии?")) stop.mutate();
          }}>{stop.isSuccess ? "Остановка запрошена" : "Остановить хост"}</button>}
          {stop.error && <span role="alert">{stop.error.message}</span>}
          <span className="ml-auto min-w-0 wrap-anywhere">{viewer.owner ? "Владелец" : viewer.id}</span>
        </footer>
      </div>
    </div>
  );
}

export function NotFound() {
  return (
    <div className="flex flex-col gap-2 p-6">
      <h2 className="text-lg font-semibold">Страница не найдена</h2>
      <PageLink to="/" className="text-sm underline-offset-2 hover:underline">
        На пульт
      </PageLink>
    </div>
  );
}
