/**
 * deps.ts — resolves `@niwa-labs/client/lite` and `@niwa-labs/adapters/lite` whether running
 * from an installed npm package in OpenCode or directly from a monorepo checkout.
 */

import type * as AdaptersLite from "../../../packages/adapters/src/lite.ts";
import type * as ClientLite from "../../../packages/client/src/lite.ts";

let cachedAdapters: typeof AdaptersLite | undefined;
let cachedClient: typeof ClientLite | undefined;

async function loadPackage<T>(pkgSpecifier: string, localFallback: string): Promise<T> {
  try {
    return (await import(pkgSpecifier)) as T;
  } catch {
    return (await import(localFallback)) as T;
  }
}

export async function loadAdaptersLite(): Promise<typeof AdaptersLite> {
  if (cachedAdapters === undefined) {
    cachedAdapters = await loadPackage<typeof AdaptersLite>(
      "@niwa-labs/adapters/lite",
      new URL("../../../packages/adapters/src/lite.ts", import.meta.url).href,
    );
  }
  return cachedAdapters;
}

export async function loadClientLite(): Promise<typeof ClientLite> {
  if (cachedClient === undefined) {
    cachedClient = await loadPackage<typeof ClientLite>(
      "@niwa-labs/client/lite",
      new URL("../../../packages/client/src/lite.ts", import.meta.url).href,
    );
  }
  return cachedClient;
}
