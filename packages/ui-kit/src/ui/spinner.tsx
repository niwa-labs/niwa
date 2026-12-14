import { useId, type ComponentProps } from "react";
import { cn } from "../lib/cn.ts";

// Keep the paths identical to the standalone artwork. UI Kit cannot import host packages.
export function NiwaMark({ className, ...props }: ComponentProps<"svg">) {
  const id = "niwa-" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  return (
    <svg viewBox="0 0 64 64" width="1em" height="1em" aria-hidden="true" className={className} {...props}>
      <defs>
        <linearGradient id={id} x2="0" y2="1">
          <stop stopColor="#93D2FF" />
          <stop offset=".5" stopColor="#68C0FF" />
          <stop offset="1" stopColor="#3DAEFF" />
        </linearGradient>
      </defs>
      <path fill={`url(#${id})`} d="M32 3 61 32 46 47V36L50 32 32 14 24 22V11ZM32 61 3 32 18 17V28L14 32 32 50 40 42V53Z" />
      <path fill="#1CCDD2" d="M32 21 43 32 32 43 21 32Z" />
    </svg>
  );
}

export function NiwaSpinner({ className, ...props }: ComponentProps<"svg">) {
  return (
    <NiwaMark
      data-slot="spinner"
      role="status"
      aria-hidden={undefined}
      aria-label="Загрузка"
      className={cn("niwa-spinner size-4", className)}
      {...props}
    />
  );
}
export { NiwaSpinner as Spinner };
