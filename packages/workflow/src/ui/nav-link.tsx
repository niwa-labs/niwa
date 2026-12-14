/** Navigation link and entity chip helpers built on `@niwa-labs/ui` (`useNavigation`, `target`). */

import { formatTarget, target, useNavigation, type Target } from "@niwa-labs/ui";
import { IdChip, isPlainClick } from "@niwa-labs/ui-kit";
import type { AnchorHTMLAttributes, ReactNode } from "react";

export function NavLink({
  to,
  children,
  onClick,
  ...rest
}: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & {
  readonly to: Target | string;
  readonly children?: ReactNode;
}) {
  const nav = useNavigation();
  const href = nav.href ? nav.href(to) : typeof to === "string" ? to : formatTarget(to);
  return (
    <a
      href={href}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented) return;
        if (isPlainClick(event)) {
          event.preventDefault();
          nav.navigate(to);
        }
      }}
      {...rest}
    >
      {children}
    </a>
  );
}

export function EntityChipLink({
  kind,
  id,
  label,
  short,
  className,
}: {
  readonly kind: "session" | "run" | "request";
  readonly id: string;
  readonly label?: string | undefined;
  readonly short?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const nav = useNavigation();
  const to = target.entity(kind, id);
  const href = nav.href ? nav.href(to) : formatTarget(to);
  return (
    <IdChip
      id={id}
      label={label}
      short={short}
      className={className}
      href={href}
      onNavigate={() => nav.navigate(to)}
    />
  );
}
