import { ArrowUp, Brain, Square } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { NiwaMark, NiwaSpinner } from "../ui/spinner.tsx";
import { Button } from "../ui/button.tsx";
import { Alert, CopyButton, Disclosure, Separator, Textarea } from "../ui/foundation.tsx";
import { Markdown } from "./markdown.tsx";

export function ChatDay({ at }: { at: number }) {
  return <div className="nw-chat-day"><Separator />{new Date(at).toLocaleDateString("ru", { dateStyle: "long" })}<Separator /></div>;
}

export function ChatStatus({ children }: { children: ReactNode }) {
  return <div className="nw-chat-status" role="status"><NiwaSpinner aria-hidden />{children}</div>;
}

export function ChatReasoning({ text, label = "Ход мыслей" }: { text: string; label?: string }) {
  return <Disclosure className="px-4 py-2 text-muted-foreground" label={<><Brain size={15} />{label}</>}>
    <Markdown text={text} />
  </Disclosure>;
}

export function ChatMessage({ author, text, mine, at, status, streaming, actions }: {
  author: ReactNode; text: string; mine?: boolean; at?: number; status?: ReactNode; streaming?: boolean; actions?: ReactNode;
}) {
  return (
    <article className="nw-chat-message" data-mine={!!mine}>
      <header>{!mine && <NiwaMark width={17} height={17} />}<strong>{author}</strong>
        {at != null && <time dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString("ru")}>
          {new Date(at).toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit" })}
        </time>}
      </header>
      <Markdown className="nw-chat-body" text={text} streaming={streaming} />
      <footer>{status}<span className="nw-chat-actions">{actions}<CopyButton text={text} label="Скопировать сообщение" /></span></footer>
    </article>
  );
}

export function ChatSuggestions({ items, onSelect }: { items: readonly string[]; onSelect: (text: string) => void }) {
  return <div className="nw-chat-suggestions">{items.map(text =>
    <Button key={text} variant="outline" type="button" size="sm" onClick={() => onSelect(text)}>{text}</Button>)}</div>;
}

export type ChatComposerProps = {
  onSend?: ((text: string) => Promise<unknown>) | undefined;
  onStop?: (() => Promise<unknown>) | undefined;
  placeholder?: string;
  sendLabel?: string;
  toolbar?: ReactNode;
  suggestions?: readonly string[] | undefined;
};

export function ChatComposer({ onSend, onStop, placeholder = "Написать сообщение", sendLabel = "Отправить", toolbar, suggestions }: ChatComposerProps) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState<"send" | "stop">();
  const [error, setError] = useState("");
  const lock = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const hint = useId();
  const editable = !!onSend;
  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    const fit = () => {
      field.style.height = "auto";
      field.style.height = field.scrollHeight + "px";
    };
    fit();
    let width: number | undefined;
    const observer = new ResizeObserver(entries => {
      if (entries[0]?.contentRect.width !== width) {
        width = entries[0]?.contentRect.width;
        fit();
      }
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [draft, editable]);

  async function submit(action: "send" | "stop") {
    if (lock.current || (action === "send" ? !draft.trim() || !onSend : !onStop)) return;
    lock.current = true;
    setError("");
    setBusy(action);
    try {
      if (action === "stop") await onStop!();
      else {
        await onSend!(draft);
        setDraft(current => current === draft ? "" : current);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      lock.current = false;
      setBusy(undefined);
    }
  }

  return (
    <form className="nw-composer" onSubmit={event => { event.preventDefault(); void submit("send"); }}>
      {error && <Alert>{error}</Alert>}
      {onSend && !draft && suggestions && <ChatSuggestions items={suggestions} onSelect={text => {
        setDraft(text);
        input.current?.focus();
      }} />}
      {onSend && <Textarea ref={input} rows={1} aria-label={placeholder} placeholder={placeholder} aria-describedby={hint}
        value={draft} onChange={event => setDraft(event.target.value)}
        onKeyDown={event => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          if (!event.repeat) void submit("send");
        }} />}
      <div className="nw-compose-tools">
        {toolbar}
        {onSend && <span id={hint}>{busy === "send" ? "Отправляю…" : "Enter — отправить · Shift+Enter — новая строка"}</span>}
        {onStop && <Button variant="destructive" type="button" size="sm" disabled={!!busy} onClick={() => void submit("stop")}>
          <Square fill="currentColor" />{busy === "stop" ? "Прерываю…" : "Прервать ход"}
        </Button>}
        {onSend && <Button type="submit" size="icon" aria-label={sendLabel} title={sendLabel} disabled={!!busy || !draft.trim()}><ArrowUp /></Button>}
      </div>
    </form>
  );
}
