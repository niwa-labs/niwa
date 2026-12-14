/**
 * Shared TypeScript contracts for `@niwa-labs/ui` trusted screens, hooks, and components.
 */

import type { ComponentType, ReactNode } from "react";
import type {
  ChangeNotice,
  DiscussDraftInput,
  GlanceDoc,
  ModuleId,
  NiwaClient,
  NiwaClientCallOptions,
  PageOptions,
  PageResult,
  ScopeHint,
  ScreenId,
  ScreenLayout,
  Target,
  ThemeInfo,
  ViewId,
} from "@niwa-labs/surface/contract";

export interface ScreenComponentProps<
  P extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly params: P;
  readonly layout: ScreenLayout;
  readonly target?: Target;
  readonly client: NiwaClient;
}

export type ScreenComponent<
  P extends Record<string, unknown> = Record<string, unknown>,
> = ComponentType<ScreenComponentProps<P>>;

export interface DefineScreenOptions<
  P extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id: ScreenId;
  readonly title: string;
  readonly layouts?: readonly ScreenLayout[];
  readonly component: ScreenComponent<P>;
}

export interface DefinedScreen<
  P extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly kind: "niwa.screen";
  readonly id: ScreenId;
  readonly title: string;
  readonly layouts: readonly ScreenLayout[];
  readonly component: ScreenComponent<P>;
}

export interface UiModuleBundle {
  readonly id: ModuleId;
  readonly screens: Readonly<Record<ScreenId, DefinedScreen<any> | ScreenComponent<any>>>;
}

export interface NiwaProviderProps {
  readonly client: NiwaClient;
  readonly navigation?: NavigationController;
  readonly initialTheme?: ThemeInfo;
  readonly children?: ReactNode;
}

export interface UseLiveOptions {
  readonly enabled?: boolean;
  readonly onEvent?: (notice: ChangeNotice) => void;
}

export interface UseLiveResult {
  readonly connected: boolean;
  readonly lastNotice: ChangeNotice | null;
  readonly stale: boolean;
}

export interface UseReadOptions extends PageOptions {
  readonly enabled?: boolean;
  readonly liveTopic?: string;
}

export interface UseReadResult<T = unknown> {
  readonly stale?: boolean;
  readonly data: PageResult<T> | null;
  readonly loading: boolean;
  readonly error: Error | null;
  readonly refetch: () => Promise<void>;
}

export interface UseActionResult<I = Record<string, unknown>, O = unknown> {
  readonly call: (input?: I, opts?: NiwaClientCallOptions) => Promise<O>;
  readonly pending: boolean;
  readonly error: Error | null;
  readonly data: O | null;
  readonly operationId?: string;
  readonly unknownOutcome: boolean;
  readonly code?: import("@niwa-labs/surface/contract").ClientErrorCode | "unknown_outcome";
  readonly reset: () => void;
}

export interface NavigationController {
  readonly current: Target | null;
  navigate(to: Target | string): void;
  back(): void;
  openExternal?(url: string): void;
  href?(to: Target | string): string;
}

export interface GlanceViewProps {
  readonly placement?: string;
  readonly onRetry?: () => void;
  readonly doc?: GlanceDoc;
  readonly view?: ViewId;
  readonly scope?: ScopeHint;
  readonly layout?: ScreenLayout;
  readonly maxItems?: number;
  readonly onOpen?: (target: Target) => void;
  readonly className?: string;
}

export interface DiscussDraftProps {
  readonly draft: DiscussDraftInput;
  readonly open?: boolean;
  readonly onSend?: (draft: DiscussDraftInput) => Promise<void> | void;
  readonly onClose?: () => void;
}
