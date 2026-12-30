"use client";

/**
 * The PR page's in-page conversation: reads and subscribes to the session bound to a pull request
 * and shows only the person's own messages and the assistant's replies. The full conversation
 * (tools, approvals, reasoning) stays one click away via "Open full conversation".
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/motion/button";
import { useMessages } from "@/lib/i18n";
import { api, eventSource, type UiEvent } from "../api";
import { foldPrChat, type PrChatEvent } from "../lib/code-review";

const chatMessages = {
  conversationTitle: "Conversation",
  chatOpenFull: "Open full conversation",
  chatLoading: "Loading conversation…",
  chatOpenFailed: "Could not load the conversation: {error}",
};

export function PrChatThread({ sessionId, onOpenSession }: {
  sessionId: string;
  onOpenSession: (sessionId: string) => void;
}) {
  const t = useMessages("codeReview", chatMessages);
  const [events, setEvents] = useState<PrChatEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let alive = true;
    let reading = false;
    let reloadQueued = false;
    // Events that arrived while a reload was in flight, so the reload's snapshot cannot silently
    // drop them.
    let pending: PrChatEvent[] = [];
    let lastSeq = 0;
    setEvents([]);
    setLoading(true);
    setError(null);
    const reload = async (): Promise<void> => {
      if (reading) {
        // A reset or finish arrived mid-read: run again once this snapshot is applied.
        reloadQueued = true;
        return;
      }
      reading = true;
      try {
        const data = await api.session(sessionId);
        if (!alive) return;
        const seqNow = typeof data.seq === "number" ? data.seq : 0;
        // Keep the events that arrived after the snapshot was taken, then clear the buffer.
        const kept = pending.filter((event) => typeof event.seq !== "number" || event.seq > seqNow);
        pending = [];
        lastSeq = seqNow;
        for (const event of kept) {
          if (typeof event.seq === "number" && event.seq > lastSeq) lastSeq = event.seq;
        }
        setEvents([...(data.history as PrChatEvent[]), ...kept]);
        setError(null);
      } catch (err) {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      } finally {
        reading = false;
        if (alive && reloadQueued) {
          reloadQueued = false;
          void reload();
        } else if (alive) {
          setLoading(false);
        }
      }
    };
    void reload();
    const close = eventSource(sessionId, (event: UiEvent) => {
      if (!alive) return;
      if (event.type === "reset") {
        lastSeq = 0;
        pending = [];
        setEvents([]);
        void reload();
        return;
      }
      if (event.type === "hello" || event.type === "idle") {
        void reload();
        return;
      }
      if (
        event.type === "user" || event.type === "assistant" || event.type === "text"
        || event.type === "model_call" || event.type === "tool" || event.type === "turn_end"
      ) {
        const seq = typeof event.seq === "number" ? event.seq : 0;
        // Ignore a duplicate of the same event (the snapshot and the stream can both deliver it).
        if (seq !== 0 && seq <= lastSeq) return;
        if (seq !== 0) lastSeq = seq;
        if (reading) pending.push(event as PrChatEvent);
        setEvents((current) => [...current, event as PrChatEvent]);
      }
    }, () => undefined);
    return () => {
      alive = false;
      close();
    };
  }, [sessionId]);

  const rows = useMemo(() => foldPrChat(events), [events]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [rows.length]);

  return (
    <section className="flex min-h-0 flex-col gap-1.5 rounded-md border border-border bg-background px-2.5 py-2" data-testid="code-review-chat-thread">
      <div className="flex items-center gap-2">
        <h4 className="min-w-0 flex-1 text-caption font-semibold text-foreground">{t("conversationTitle")}</h4>
        <Button
          variant="ghost"
          size="sm"
          data-testid="code-review-chat-open"
          onClick={() => onOpenSession(sessionId)}
          className="h-6 shrink-0 px-1.5 text-caption"
        >
          {t("chatOpenFull")}
        </Button>
      </div>
      <div className="flex max-h-48 min-h-0 flex-col gap-1.5 overflow-y-auto scrollbar-visible" data-testid="code-review-chat-messages">
        {error ? (
          <p role="alert" className="text-caption text-destructive" data-testid="code-review-chat-load-error">
            {t("chatOpenFailed", { error })}
          </p>
        ) : loading && rows.length === 0 ? (
          <p className="text-caption text-tertiary">{t("chatLoading")}</p>
        ) : (
          rows.map((row) => (
            <p
              key={row.id}
              data-testid={`code-review-chat-${row.role}`}
              className={
                row.role === "user"
                  ? "ml-6 self-end whitespace-pre-wrap break-words rounded-lg bg-muted px-2 py-1 text-caption text-foreground"
                  : "mr-6 self-start whitespace-pre-wrap break-words text-caption text-muted-foreground"
              }
            >
              {row.text}
            </p>
          ))
        )}
        <div ref={endRef} />
      </div>
    </section>
  );
}
