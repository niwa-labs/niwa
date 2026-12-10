import { useEffect, useMemo, useState } from "react";
import { useCall, useHost, type UseCallOptions } from "@niwa-labs/cockpit-sdk";

import { workflowInspect, type WorkflowInspection as Inspection, type WorkflowStep as Step } from "../actions.ts";

const INSPECT_PAGE_LIMIT = 100;
const INSPECT_MAX_BYTES = 65_536;
const MAX_STEP_PAGES = 50;

export function workflowInspectInput(run: string, historical = false) {
  return {
    run,
    limit: INSPECT_PAGE_LIMIT,
    maxBytes: INSPECT_MAX_BYTES,
    includeResult: true,
    ...(historical ? { historical: true } : {}),
  } as const;
}

export function useWorkflowInspection(
  run: string,
  options: {
    historical?: boolean;
    enabled?: boolean;
    refreshOn?: UseCallOptions["refreshOn"];
  } = {},
) {
  const host = useHost();
  const historical = options.historical ?? false;
  const enabled = options.enabled ?? true;
  const baseInput = useMemo(() => workflowInspectInput(run, historical), [run, historical]);
  const query = useCall(workflowInspect, baseInput, { enabled, refreshOn: options.refreshOn });
  const overview = query.data as unknown as Inspection | undefined;
  const [drained, setDrained] = useState<{
    readonly forData: Inspection;
    readonly steps: readonly Step[];
    readonly complete: boolean;
  }>();

  useEffect(() => {
    if (!enabled || overview === undefined || overview.hasMore !== true || overview.nextCursor === undefined) {
      return;
    }
    const controller = new AbortController();
    let active = true;
    const seen = new Set<string>((overview.steps ?? []).map((step) => step.id));
    const extra: Step[] = [];

    void (async () => {
      let cursor: string | undefined = overview.nextCursor;
      const visited = new Set<string>();
      for (let page = 0; page < MAX_STEP_PAGES && cursor !== undefined && !visited.has(cursor); page += 1) {
        visited.add(cursor);
        const next = (await host.call(
          workflowInspect.name,
          { ...baseInput, section: "steps", cursor },
          { signal: controller.signal },
        )) as unknown as Inspection;
        if (!active || controller.signal.aborted) return;
        for (const step of next.steps ?? []) {
          if (seen.has(step.id)) continue;
          seen.add(step.id);
          extra.push(step);
        }
        cursor = next.hasMore === true ? next.nextCursor : undefined;
        setDrained({ forData: overview, steps: [...extra], complete: cursor === undefined });
      }
    })().catch(() => {
      // Keep the steps already fetched; a live refresh or reload retries draining.
    });

    return () => {
      active = false;
      controller.abort();
    };
  }, [baseInput, enabled, host, overview]);

  const data = useMemo<Inspection | undefined>(() => {
    if (overview === undefined) return undefined;
    if (drained === undefined || drained.forData !== overview || drained.steps.length === 0) {
      return overview;
    }
    const mergedSteps = [...(overview.steps ?? []), ...drained.steps];
    if (drained.complete) {
      const { hasMore: _hasMore, nextCursor: _nextCursor, ...rest } = overview;
      return { ...rest, steps: mergedSteps };
    }
    return { ...overview, steps: mergedSteps };
  }, [drained, overview]);

  return { ...query, data };
}
