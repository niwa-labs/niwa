/**
 * Built-in trusted screens for host diagnostics, journal inspection, and access grants.
 * Strictly isolated under `src/ui/` so host server modules never import React.
 */

import { useEffect, useState, type ReactElement } from "react";
import { defineScreen, useNiwa, type ScreenComponentProps, type UiModuleBundle } from "@niwa-labs/ui";

interface HostStatusPayload {
  readonly pid?: number;
  readonly version?: string;
  readonly uptimeMs?: number;
  readonly health?: string;
  readonly seq?: number;
  readonly pluginCount?: number;
  readonly plugins?: ReadonlyArray<{
    readonly name: string;
    readonly version?: string;
    readonly summary?: Readonly<Record<string, number>>;
    readonly summaryAgeMs?: number;
    readonly summaryError?: string;
  }>;
}

function HostDiagnosticsView({ params }: ScreenComponentProps<{ plugin?: string }>): ReactElement {
  const client = useNiwa();
  const [status, setStatus] = useState<HostStatusPayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const input = params.plugin ? { plugin: params.plugin } : { detail: "full" };
    client
      .call<HostStatusPayload>("niwa.host.status", input)
      .then((res) => {
        if (active) setStatus(res);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [client, params.plugin]);

  if (error) return <div data-screen="host.diagnostics" data-error="true">{error}</div>;
  if (!status) return <div data-screen="host.diagnostics">Loading host diagnostics…</div>;

  return (
    <div data-screen="host.diagnostics">
      <h2>Host Diagnostics</h2>
      <dl>
        <dt>Health</dt>
        <dd>{status.health ?? "ok"}</dd>
        <dt>PID</dt>
        <dd>{String(status.pid ?? "")}</dd>
        <dt>Version</dt>
        <dd>{status.version ?? ""}</dd>
        <dt>Journal Seq</dt>
        <dd>{String(status.seq ?? 0)}</dd>
        <dt>Plugins</dt>
        <dd>{String(status.pluginCount ?? status.plugins?.length ?? 0)}</dd>
      </dl>
      {status.plugins && status.plugins.length > 0 ? (
        <ul>
          {status.plugins.map((p) => (
            <li key={p.name}>
              <strong>{p.name}</strong>
              {p.version ? ` @${p.version}` : ""}
              {p.summaryError ? ` (error: ${p.summaryError})` : ""}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function HostJournalView({ params }: ScreenComponentProps<{ type?: string; record?: string }>): ReactElement {
  const client = useNiwa();
  const [records, setRecords] = useState<readonly Record<string, unknown>[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    client
      .call<{ records?: readonly Record<string, unknown>[] }>("niwa.records.search", {
        ...(params.type ? { types: [params.type] } : {}),
        limit: 50,
      })
      .then((res) => {
        if (active) setRecords(res.records ?? []);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [client, params.type, params.record]);

  if (error) return <div data-screen="host.journal" data-error="true">{error}</div>;

  return (
    <div data-screen="host.journal">
      <h2>Journal</h2>
      <ul>
        {records.map((rec, idx) => (
          <li key={String(rec["id"] ?? idx)}>
            <code>{String(rec["seq"] ?? "")}</code> {String(rec["type"] ?? "")}
          </li>
        ))}
      </ul>
    </div>
  );
}

function HostAccessView(_props: ScreenComponentProps<{ record?: string }>): ReactElement {
  const client = useNiwa();
  const [profiles, setProfiles] = useState<readonly string[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    client
      .call<{ names?: readonly string[] }>("access.profile.get", {})
      .then((res) => {
        if (active) setProfiles(res.names ?? []);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [client]);

  if (error) return <div data-screen="host.access" data-error="true">{error}</div>;

  return (
    <div data-screen="host.access">
      <h2>Access & Grants</h2>
      <ul>
        {profiles.map((name) => (
          <li key={name}>{name}</li>
        ))}
      </ul>
    </div>
  );
}

export const hostDiagnosticsScreen = defineScreen({
  id: "host.diagnostics",
  title: "Host diagnostics",
  layouts: ["full", "pane"],
  component: HostDiagnosticsView,
});

export const hostJournalScreen = defineScreen({
  id: "host.journal",
  title: "Journal",
  layouts: ["full", "pane"],
  component: HostJournalView,
});

export const hostAccessScreen = defineScreen({
  id: "host.access",
  title: "Access & grants",
  layouts: ["full", "pane"],
  component: HostAccessView,
});

const hostUiModule: UiModuleBundle = {
  id: "host",
  screens: {
    "host.diagnostics": hostDiagnosticsScreen,
    "host.journal": hostJournalScreen,
    "host.access": hostAccessScreen,
  },
};

export default hostUiModule;
