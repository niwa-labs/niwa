import { Input as BaseInput } from "@base-ui/react/input";
import { Separator as BaseSeparator } from "@base-ui/react/separator";
import { Check, ChevronRight, Copy } from "lucide-react";
import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { cn, cnWith } from "../lib/cn.ts";
import { Button } from "./button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./collapsible.tsx";

export function Card({ className, ...props }: ComponentProps<"section">) {
  return <section data-slot="card" className={cn("desk-pane", className)} {...props} />;
}

const field = "w-full min-w-0 rounded-md border border-input bg-card px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-ring disabled:opacity-60 aria-invalid:border-destructive";

export function Input({ className, ...props }: BaseInput.Props) {
  return <BaseInput data-slot="input" className={cnWith<BaseInput.State>(field, className)} {...props} />;
}

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return <textarea data-slot="textarea" className={cn(field, "resize-y", className)} {...props} />;
}

export function Separator({ className, ...props }: BaseSeparator.Props) {
  return <BaseSeparator className={cnWith<BaseSeparator.State>("shrink-0 bg-border data-[orientation=horizontal]:h-px data-[orientation=vertical]:w-px", className)} {...props} />;
}

export function EmptyState({ title, icon, children }: { title: ReactNode; icon?: ReactNode; children?: ReactNode }) {
  return <div className="desk-empty" role="status">{icon}<h2>{title}</h2>{children}</div>;
}

export function Alert({ className, ...props }: ComponentProps<"div">) {
  return <div role="alert" className={cn("rounded-md bg-destructive/10 px-3 py-2 text-sm wrap-anywhere text-destructive", className)} {...props} />;
}

export function Disclosure({ label, children, ...props }: ComponentProps<typeof Collapsible> & { label: ReactNode }) {
  return (
    <Collapsible {...props}>
      <CollapsibleTrigger type="button" className="group flex cursor-pointer items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground">
        <ChevronRight className="size-4 group-aria-expanded:rotate-90" aria-hidden />{label}
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 border-l border-input pl-4">{children}</CollapsibleContent>
    </Collapsible>
  );
}

export function CopyButton({ text, label = "Скопировать" }: { text: string; label?: string }) {
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (!notice) return;
    const id = setTimeout(() => setNotice(""), 2200);
    return () => clearTimeout(id);
  }, [notice]);
  return (
    <Button type="button" size="xs" variant="ghost" title={label} aria-label={notice || label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setNotice("Скопировано");
        } catch {
          setNotice("Не удалось скопировать");
        }
      }}>
      {notice === "Скопировано" ? <Check /> : <Copy />}<span role="status">{notice}</span>
    </Button>
  );
}
