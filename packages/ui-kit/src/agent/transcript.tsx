/**
 * A long list that grows at the bottom: the turns of a session, the records of a run. Only the
 * rows in view are rendered. While the reader is at the bottom the list follows new rows; once
 * they scroll up it stays where they are, and a button brings them back.
 */

import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDownIcon } from "lucide-react";
import { useLayoutEffect, type Key, type ReactNode } from "react";
import { useStickToBottom } from "use-stick-to-bottom";

import { cn } from "../lib/cn.ts";
import { Button } from "../ui/button.tsx";

export type TranscriptProps<T> = {
  items: readonly T[];
  /** A key that stays with an item while the list grows. */
  itemKey: (item: T, index: number) => Key;
  renderItem: (item: T, index: number) => ReactNode;
  /** A first guess of a row's height in pixels; rows are measured once rendered. */
  estimateSize?: ((index: number) => number) | undefined;
  /** Rows rendered beyond the visible ones on each side. */
  overscan?: number | undefined;
  /** Shown when there are no items. */
  empty?: ReactNode;
  onLoadEarlier?: (() => void) | undefined;
  loadingEarlier?: boolean | undefined;
  onReachStart?: (() => void) | undefined;
  preserveScrollAnchor?: boolean;
  className?: string | undefined;
};

export function Transcript<T>({
  items,
  itemKey,
  renderItem,
  estimateSize = () => 72,
  overscan = 6,
  empty,
  onReachStart,
  onLoadEarlier,
  loadingEarlier,
  preserveScrollAnchor,
  className,
}: TranscriptProps<T>) {
  const stick = useStickToBottom({ initial: "instant", resize: "smooth" });
  // Composer growth and opening the context pane resize the viewport without
  // necessarily resizing its content. Follow only if the reader is still pinned.
  const { scrollRef, scrollToBottom } = stick;
  useLayoutEffect(() => {
    const view = scrollRef.current;
    if (!view) return;
    const observer = new ResizeObserver(() => {
      if (view.clientHeight) void scrollToBottom({ animation: "instant", preserveScrollPosition: true });
    });
    observer.observe(view);
    return () => observer.disconnect();
  }, [scrollRef, scrollToBottom]);
  const virtualizer = useVirtualizer({
    count: items.length,
    paddingStart: onLoadEarlier ? 48 : 0,
    anchorTo: preserveScrollAnchor ? "end" : "start",
    getScrollElement: () => stick.scrollRef.current,
    estimateSize,
    overscan,
    getItemKey: (index) => {
      const item = items[index];
      return item === undefined ? index : itemKey(item, index);
    },
  });

  return (
    <div data-slot="transcript" className={cn("relative flex min-h-0 flex-1 flex-col", className)}>
      <div ref={stick.scrollRef}
        onScroll={event => {
          const view = event.currentTarget;
          if (!preserveScrollAnchor) return;
          if (view.scrollTop < 80 && view.scrollHeight - view.clientHeight > 80) onReachStart?.();
        }}
        onWheel={event => {
          if (event.deltaY >= 0) return;
          const view = event.currentTarget;
          if (view.scrollHeight > view.clientHeight) stick.stopScroll();
          if (view.scrollTop < 80) onReachStart?.();
        }}
        className="nw-chat-log min-h-0 flex-1 overflow-y-auto overscroll-contain" role="log" aria-live="polite">
        {items.length === 0 ? (
          <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">{empty}</div>
        ) : (
          <div ref={stick.contentRef} className="relative mt-auto w-full shrink-0" style={{ height: virtualizer.getTotalSize() }}>
            {onLoadEarlier && (
              <div className="flex h-12 items-center justify-center">
                <Button type="button" size="sm" variant="ghost" disabled={loadingEarlier}
                  onClick={() => { stick.stopScroll(); onLoadEarlier(); }}>
                  {loadingEarlier ? "Загружаю…" : "Более ранние"}
                </Button>
              </div>
            )}
            {virtualizer.getVirtualItems().map((row) => {
              const item = items[row.index];
              if (item === undefined) return null;
              return (
                <div
                  key={row.key}
                  data-index={row.index}
                  data-transcript-key={preserveScrollAnchor ? String(row.key) : undefined}
                  ref={virtualizer.measureElement}
                  className="absolute inset-x-0 top-0"
                  style={{ transform: `translateY(${row.start}px)` }}
                >
                  {renderItem(item, row.index)}
                </div>
              );
            })}
          </div>
        )}
      </div>
      {stick.isAtBottom ? null : (
        <Button
          variant="outline"
          size="sm"
          type="button"
          className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full shadow-sm"
          onClick={() => void stick.scrollToBottom("instant")}
        >
          К новым <ArrowDownIcon />
        </Button>
      )}
    </div>
  );
}
