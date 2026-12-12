/** The state of the record feed, for the status bar. */

import { useStreamStatus } from "@niwa-labs/cockpit-sdk";

export function useStatus() {
  const { status, seq } = useStreamStatus();
  return { state: status, label: statusLabel(status, seq) };
}

function statusLabel(status: ReturnType<typeof useStreamStatus>["status"], seq: number): string {
  switch (status) {
    case "live":
      return `онлайн · ${String(seq)}`;
    case "connecting":
      return "подключение…";
    case "retrying":
      return "переподключение…";
    case "failed":
      return "связь прервана";
    case "idle":
      return "нет соединения";
  }
}
