"use client";

/**
 * The side question: a hidden branch of the conversation that answers a question without touching
 * the turn that is running. It says what the parent turn is doing, and closing it deletes the
 * branch — nothing of it ever reaches the conversation.
 */

import { useCallback, useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { X } from "lucide-react";
import { api } from "../api";
import { useI18n } from "../i18n";
import { reduceEvent, type Item } from "@/lib/thread-items";
import { Button } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { TooltipButton } from "@/components/tooltip-button";

/** What a branch row says, when it is one of the two kinds that carry words. */
function textOf(row: Item): string | null {
  return row.kind === "user" || row.kind === "assistant" ? row.text : null;
}

export function SideQuestionPanel({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const { t } = useI18n();
  const [question, setQuestion] = useState("");
  const [rows, setRows] = useState<Item[]>([]);
  const [parentBusy, setParentBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      if (document.hidden) return;
      try {
        const side = await api.side(sessionId);
        if (!alive) return;
        setParentBusy(side.parent.busy);
        if (!side.id) {
          setRows([]);
          return;
        }
        const branch = await api.session(side.id);
        if (!alive) return;
        setRows(branch.history.reduce((items, event) => reduceEvent(items, event), [] as Item[]));
      } catch {
        // The branch is not reachable right now; the next poll tries again and the panel keeps
        // what it already shows.
      }
    };
    void poll();
    const timer = setInterval(() => { void poll(); }, 2000);
    return () => { alive = false; clearInterval(timer); };
  }, [sessionId]);

  const ask = useCallback(async () => {
    const text = question.trim();
    if (!text || asking) return;
    setAsking(true);
    setNote(null);
    try {
      await api.sideAsk(sessionId, text);
      setQuestion("");
    } catch (failure: unknown) {
      setNote(t("queuedActionFailed", { error: failure instanceof Error ? failure.message : String(failure) }));
    } finally {
      setAsking(false);
    }
  }, [asking, question, sessionId, t]);

  const close = useCallback(async () => {
    // Closing the panel is what deletes the branch; a refusal still closes the panel, and the
    // next question replaces whatever is left.
    try { await api.sideClose(sessionId); } catch { /* nothing to delete, or the service refused */ }
    onClose();
  }, [onClose, sessionId]);

  return (
    <div data-testid="side-question" className="w-full rounded-xl border border-border bg-card p-3 text-sm shadow-sm">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-medium">{t("sideAskTitle")}</span>
        <span data-testid="side-parent-status" className="shrink-0 text-caption text-tertiary">
          {t(parentBusy ? "sideAskParentRunning" : "sideAskParentIdle")}
        </span>
        <TooltipButton label={t("sideAskClose")} onClick={() => { void close(); }} className="shrink-0">
          <X className="size-4" aria-hidden />
        </TooltipButton>
      </div>
      <div className="mt-2 flex max-h-60 flex-col gap-2 overflow-auto">
        {rows.length === 0 ? (
          <p className="text-caption text-tertiary">{t("sideAskEmpty")}</p>
        ) : rows.map((row) => {
          const text = textOf(row);
          if (text === null) return null;
          return row.kind === "user" ? (
            <p key={row.id} data-testid="side-user" className="whitespace-pre-wrap break-words text-foreground">{text}</p>
          ) : (
            <div key={row.id} data-testid="side-assistant" className="text-muted-foreground">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
            </div>
          );
        })}
      </div>
      <div className="mt-2 flex items-center gap-2">
        <Input
          value={question}
          onChange={setQuestion}
          placeholder={t("sideAskPlaceholder")}
          aria-label={t("sideAskTitle")}
          data-testid="side-question-input"
          className="flex-1"
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            void ask();
          }}
        />
        <Button
          size="sm"
          disabled={asking || question.trim() === ""}
          data-testid="side-question-send"
          onClick={() => { void ask(); }}
        >
          {t("sideAskSend")}
        </Button>
      </div>
      {note ? <p className="mt-1 text-caption text-pen-pink">{note}</p> : null}
    </div>
  );
}
