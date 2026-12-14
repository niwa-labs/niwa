/**
 * status.ts — zero-dependency status formatting for `niwa status`.
 *
 * Kept free of `zod`, `@niwa-labs/core`, and `@niwa-labs/client` runtime imports so status
 * rendering stays lightweight across both `@niwa-labs/cli` and fast CLI paths.
 * Supports both minimal 0-plugin host status responses (Astra §2.8) and full plugin listings.
 */

/** One plugin entry in a `niwa.host.status` answer. */
export interface StatusPluginView {
  readonly name: string;
  readonly version?: string;
  readonly summary?: Readonly<Record<string, number>>;
  readonly summaryAgeMs?: number;
  readonly summaryError?: string;
}

/** The status of a running host as returned by `niwa.host.status`. */
export interface StatusView {
  readonly pid: number;
  readonly home: string;
  readonly seq: number;
  readonly version?: string;
  readonly uptimeMs?: number;
  readonly health?: string;
  readonly pluginCount?: number;
  readonly plugins?: readonly StatusPluginView[];
  readonly nextCursor?: string;
  readonly hasMore?: true;
}

/** Narrow an unknown host reply to `StatusView` without pulling `zod`. */
export function isStatusView(value: unknown): value is StatusView {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj["pid"] !== "number" || !Number.isInteger(obj["pid"])) return false;
  if (typeof obj["home"] !== "string") return false;
  if (typeof obj["seq"] !== "number" || !Number.isInteger(obj["seq"]) || obj["seq"] < 0) return false;
  if (obj["version"] !== undefined && typeof obj["version"] !== "string") return false;
  if (obj["uptimeMs"] !== undefined && typeof obj["uptimeMs"] !== "number") return false;
  if (obj["health"] !== undefined && typeof obj["health"] !== "string") return false;
  if (obj["pluginCount"] !== undefined && (typeof obj["pluginCount"] !== "number" || !Number.isInteger(obj["pluginCount"]))) {
    return false;
  }
  if (obj["plugins"] !== undefined) {
    if (!Array.isArray(obj["plugins"])) return false;
    for (const plugin of obj["plugins"]) {
      if (plugin === null || typeof plugin !== "object" || Array.isArray(plugin)) return false;
      const item = plugin as Record<string, unknown>;
      if (typeof item["name"] !== "string") return false;
      if (item["version"] !== undefined && typeof item["version"] !== "string") return false;
      if (item["summary"] !== undefined) {
        if (item["summary"] === null || typeof item["summary"] !== "object" || Array.isArray(item["summary"])) {
          return false;
        }
        for (const count of Object.values(item["summary"] as Record<string, unknown>)) {
          if (typeof count !== "number") return false;
        }
      }
      if (item["summaryAgeMs"] !== undefined && typeof item["summaryAgeMs"] !== "number") return false;
      if (item["summaryError"] !== undefined && typeof item["summaryError"] !== "string") return false;
    }
  }
  if (obj["nextCursor"] !== undefined && (typeof obj["nextCursor"] !== "string" || obj["nextCursor"].length === 0)) {
    return false;
  }
  if (obj["hasMore"] !== undefined && obj["hasMore"] !== true) return false;
  return true;
}

function formatUptime(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${String(sec)}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${String(min)}m`;
  const hrs = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${String(hrs)}h${String(remMin)}m` : `${String(hrs)}h`;
}

/** The status of the host: one line for the host, one for each plugin returned. */
export function renderStatus(status: StatusView): string {
  const counts = (summary: Readonly<Record<string, number>>): string =>
    Object.entries(summary)
      .map(([name, count]) => `${name}=${String(count)}`)
      .join(" ");
  const plugins = status.plugins ?? [];
  const labels = plugins.map((plugin) => {
    const version = plugin.version ?? "1";
    return version === "1" ? plugin.name : `${plugin.name}@${version}`;
  });
  const width = labels.reduce((max, label) => Math.max(max, label.length), 0);

  const headParts = [
    status.health === undefined || status.health === "ok" ? "up" : status.health,
    `pid ${String(status.pid)}`,
    status.home,
    `journal seq ${String(status.seq)}`,
  ];
  if (status.version !== undefined) headParts.push(`v${status.version}`);
  if (status.uptimeMs !== undefined) headParts.push(`uptime ${formatUptime(status.uptimeMs)}`);
  if (status.pluginCount !== undefined && plugins.length === 0) {
    headParts.push(`${String(status.pluginCount)} ${status.pluginCount === 1 ? "plugin" : "plugins"}`);
  }

  const lines = [
    headParts.join("  "),
    ...plugins.map((plugin, index) => {
      const label = labels[index]!;
      const parts: string[] = [];
      if (plugin.summary !== undefined) {
        const rendered = counts(plugin.summary);
        if (rendered !== "") parts.push(rendered);
      }
      if (plugin.summaryAgeMs !== undefined) {
        parts.push(`age=${formatUptime(plugin.summaryAgeMs)}`);
      }
      if (plugin.summaryError !== undefined) {
        parts.push(`error=${plugin.summaryError}`);
      }
      const suffix = parts.join(" ");
      return suffix === "" ? label : `${label.padEnd(width)}  ${suffix}`;
    }),
  ];
  if (status.nextCursor !== undefined) lines.push(`nextCursor: ${status.nextCursor}`);
  return lines.join("\n");
}

function compactStatusToken(raw: string): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  return /\s/.test(cleaned) ? JSON.stringify(cleaned) : cleaned;
}

/** Compact, zero-padding agent status output (`key=val`, zero decorative formatting). */
export function renderStatusAgent(status: StatusView): string {
  const plugins = status.plugins ?? [];
  const headParts = [
    `status=${status.health === undefined || status.health === "ok" ? "up" : compactStatusToken(status.health)}`,
    `pid=${String(status.pid)}`,
    `seq=${String(status.seq)}`,
  ];
  if (status.version !== undefined) headParts.push(`v=${compactStatusToken(status.version)}`);
  if (status.uptimeMs !== undefined) headParts.push(`up=${formatUptime(status.uptimeMs)}`);
  if (status.pluginCount !== undefined) {
    headParts.push(`plugins=${String(status.pluginCount)}`);
  } else if (status.plugins !== undefined) {
    headParts.push(`plugins=${String(plugins.length)}`);
  }
  headParts.push(`home=${compactStatusToken(status.home)}`);

  const lines = [headParts.join(" ")];
  for (const plugin of plugins) {
    const version = plugin.version ?? "1";
    const label = version === "1" ? plugin.name : `${plugin.name}@${version}`;
    const parts = [`plugin=${compactStatusToken(label)}`];
    if (plugin.summary !== undefined) {
      for (const [k, v] of Object.entries(plugin.summary)) {
        parts.push(`${k}=${String(v)}`);
      }
    }
    if (plugin.summaryAgeMs !== undefined) parts.push(`age=${formatUptime(plugin.summaryAgeMs)}`);
    if (plugin.summaryError !== undefined) parts.push(`err=${compactStatusToken(plugin.summaryError)}`);
    lines.push(parts.join(" "));
  }
  if (status.nextCursor !== undefined) lines.push(`nextCursor=${compactStatusToken(status.nextCursor)}`);
  return lines.join("\n");
}
