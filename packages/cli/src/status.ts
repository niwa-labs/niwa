/**
 * status.ts — zero-dependency status formatting for `niwa status`.
 *
 * Kept free of `zod`, `@niwa-labs/core`, and `@niwa-labs/client` runtime imports so status
 * rendering stays lightweight across both `@niwa-labs/cli` and fast CLI paths.
 */

/** One plugin entry in a `niwa.host.status` answer. */
export interface StatusPluginView {
  readonly name: string;
  readonly version?: string;
  readonly summary?: Readonly<Record<string, number>>;
}

/** The status of a running host as returned by `niwa.host.status`. */
export interface StatusView {
  readonly pid: number;
  readonly home: string;
  readonly seq: number;
  readonly pluginCount?: number;
  readonly plugins: readonly StatusPluginView[];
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
  }
  if (obj["nextCursor"] !== undefined && (typeof obj["nextCursor"] !== "string" || obj["nextCursor"].length === 0)) {
    return false;
  }
  if (obj["hasMore"] !== undefined && obj["hasMore"] !== true) return false;
  return true;
}

/** The status of the host: one line for the host, one for each plugin that counts something. */
export function renderStatus(status: StatusView): string {
  const counts = (summary: Readonly<Record<string, number>>): string =>
    Object.entries(summary)
      .map(([name, count]) => `${name}=${String(count)}`)
      .join(" ");
  const labels = status.plugins.map((plugin) => {
    const version = plugin.version ?? "1";
    return version === "1" ? plugin.name : `${plugin.name}@${version}`;
  });
  const width = labels.reduce((max, label) => Math.max(max, label.length), 0);
  const lines = [
    `up  pid ${String(status.pid)}  ${status.home}  journal seq ${String(status.seq)}`,
    ...status.plugins.map((plugin, index) => {
      const label = labels[index]!;
      const suffix = plugin.summary === undefined ? "" : counts(plugin.summary);
      return suffix === "" ? label : `${label.padEnd(width)}  ${suffix}`;
    }),
  ];
  if (status.nextCursor !== undefined) lines.push(`nextCursor: ${status.nextCursor}`);
  return lines.join("\n");
}
