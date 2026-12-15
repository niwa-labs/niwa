import type { HarnessBinding, HarnessModel } from "@niwa-labs/harness";

interface Snapshot {
  readonly models: readonly HarnessModel[];
  readonly source: "live" | "configured";
  readonly updatedAt?: number;
  readonly lastError?: string;
}

/** Host-local snapshots. Readers never wait for the adapter, including during refresh. */
export class ModelCatalog {
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly errors = new Map<string, string>();
  private readonly pending = new Map<string, Promise<void>>();

  private key({ instance }: HarnessBinding): string {
    return JSON.stringify([instance.machine, instance.kind, instance.home, instance.binary?.path, instance.binary?.version]);
  }

  read(binding: HarnessBinding): Snapshot & { refreshing: boolean } {
    const key = this.key(binding);
    const cached = binding.control?.listModels ? this.snapshots.get(key) : undefined;
    const configured = binding.instance.model;
    return {
      source: "configured",
      models: configured === undefined ? [] : [{ id: configured, default: true }],
      ...cached,
      ...(binding.control?.listModels && this.errors.has(key) ? { lastError: this.errors.get(key)! } : {}),
      refreshing: !!binding.control?.listModels && this.pending.has(key),
    };
  }

  refresh(binding: HarnessBinding): Promise<void> {
    const control = binding.control;
    if (!control?.listModels) return Promise.resolve();
    const key = this.key(binding);
    const existing = this.pending.get(key);
    if (existing) return existing;
    const probe = Promise.resolve().then(() => control.listModels!()).then((models) => {
      this.errors.delete(key);
      this.snapshots.set(key, { models: structuredClone(models), source: "live", updatedAt: Date.now() });
    }).catch((error: unknown) => {
      const lastError = (error instanceof Error ? error.message : String(error)) || "model discovery failed";
      this.errors.set(key, lastError);
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, probe);
    return probe;
  }
}
