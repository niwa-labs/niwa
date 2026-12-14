/** Hook for loading and draining full `workflow.inspect` pages on `@niwa-labs/ui`. */

import { useLive, useNiwa } from "@niwa-labs/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { workflowInspect, type WorkflowInspection as Inspection, type WorkflowStep as Step } from "../actions.ts";
import { WORKFLOW_LIVE_TOPIC } from "./catalogue-actions.ts";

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

export interface WorkflowInspectionResult {
  readonly data: Inspection | undefined;
  readonly loading: boolean;
  readonly error: Error | null;
  readonly refetch: () => Promise<void>;
}

export function useWorkflowInspection(
  run: string,
  options: {
    readonly historical?: boolean;
    readonly enabled?: boolean;
    readonly initial?: Inspection;
  } = {},
): WorkflowInspectionResult {
  const client = useNiwa();
  const historical = options.historical ?? false;
  const enabled = options.enabled ?? true;
  const baseInput = useMemo(() => workflowInspectInput(run, historical), [run, historical]);

  const [overview, setOverview] = useState<Inspection | undefined>(options.initial);
  const [loading, setLoading] = useState<boolean>(enabled && options.initial === undefined);
  const [error, setError] = useState<Error | null>(null);
  const [drained, setDrained] = useState<{
    readonly forData: Inspection;
    readonly steps: readonly Step[];
    readonly complete: boolean;
  }>();

  const requestSeq = useRef(0);

  const load = useCallback(async () => {
    if (!enabled) return;
    const seq = ++requestSeq.current;
    setError(null);
    try {
      const next = await client.call<Inspection>(workflowInspect.name, baseInput);
      if (seq !== requestSeq.current) return;
      setOverview(next);
      setLoading(false);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setError(err instanceof Error ? err : new Error(String(err)));
      setLoading(false);
    }
  }, [baseInput, client, enabled]);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    setLoading((prev) => prev || overview === undefined);
    void load();
  }, [enabled, load]);

  useLive(WORKFLOW_LIVE_TOPIC, {
    enabled,
    onEvent: () => {
      void load();
    },
  });

  useLive("request.*", {
    enabled,
    onEvent: () => {
      void load();
    },
  });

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
        const next = await client.call<Inspection>(
          workflowInspect.name,
          { ...baseInput, section: "steps", cursor },
          { signal: controller.signal },
        );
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
  }, [baseInput, client, enabled, overview]);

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

  return { data, loading, error, refetch: load };
}
