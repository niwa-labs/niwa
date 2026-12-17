/** Lightweight viewer summary hook backed by `NiwaClient.viewer()`. */

import { useNiwa, type ViewerSummary } from "@niwa-labs/ui";
import { useCallback, useEffect, useMemo, useState } from "react";

export interface WorkflowViewer {
  readonly summary: ViewerSummary | null;
  readonly isOwner: boolean;
  can(action: string | { readonly name: string }): boolean;
}

export function useViewerSummary(): WorkflowViewer {
  const client = useNiwa();
  const [summary, setSummary] = useState<ViewerSummary | null>(null);

  useEffect(() => {
    let active = true;
    void client
      .viewer()
      .then((value) => {
        if (active) setSummary(value);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [client]);

  const isOwner = summary?.isOwner ?? false;
  const can = useCallback(
    (action: string | { readonly name: string }): boolean => {
      const name = typeof action === "string" ? action : action.name;
      if (summary === null) return true;
      if (summary.isOwner) return true;
      if (summary.allowedActions === undefined) return true;
      return summary.allowedActions.includes(name);
    },
    [summary],
  );

  // Screens keep this result in their data-loading effects. Preserve identity on local updates.
  return useMemo(() => ({ summary, isOwner, can }), [summary, isOwner, can]);
}
