"use client";

/**
 * The quick window: a small box the global shortcut raises over whatever the person is doing, for
 * sending one message to the conversation that is open. Enter sends it the way the composer does,
 * Ctrl+Enter does the other thing, Escape puts the window away without sending. With no
 * conversation open the message starts one in the folder the app last worked in, and the next
 * message sent from the same window goes on in that conversation rather than starting another.
 */

import { useEffect, useRef, useState } from "react";
import { Textarea } from "@/components/motion/textarea";
import { api } from "@/api";
import { useI18n } from "@/i18n";
import { bridge } from "@/TitleBar";

export function QuickWindow() {
  const { t } = useI18n();
  const [text, setText] = useState("");
  /** The conversation open in the main window; null when it has none. */
  const [sessionId, setSessionId] = useState<string | null>(null);
  /** The conversation this window started itself, which its later messages go on in. */
  const [own, setOwn] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement | null>(null);

  // Asked again every time the window is raised: the conversation open in the main window may
  // have changed while this one was put away.
  useEffect(() => {
    let alive = true;
    const refresh = async () => {
      const id = (await bridge()?.quickTarget?.())?.sessionId ?? null;
      if (!alive) return;
      setSessionId(id);
      field.current?.focus();
    };
    void refresh();
    const onShown = () => { void refresh(); };
    window.addEventListener("nexon-quick-shown", onShown);
    return () => { alive = false; window.removeEventListener("nexon-quick-shown", onShown); };
  }, []);

  const hide = () => { void bridge()?.hideWindow?.(); };

  /** `other` is the key that does what Enter does not: with nothing running both send at once. */
  const send = (other: boolean) => {
    const message = text.trim();
    if (!message || sending) return;
    setSending(true);
    setFailure(null);
    void (async () => {
      try {
        // Asked again at the moment of sending: the window can be raised and typed into before the
        // shell has answered the first time, and a message must never start a conversation of its
        // own while one is open.
        let open: string | null = null;
        let answered = false;
        try {
          open = (await bridge()?.quickTarget?.())?.sessionId ?? null;
          answered = true;
        } catch {
          // The shell could not be asked; what this window already knows is the best answer.
        }
        // With nothing open in the main window the conversation this window started goes on; only
        // a window that has neither starts a conversation.
        let id = open ?? own ?? (answered ? null : sessionId);
        if (!id) {
          const folder = (await bridge()?.lastFolder?.()) ?? null;
          id = (await api.createSession(folder)).id;
          setOwn(id);
        }
        // What Enter does follows the conversation as it is now and the setting as it is saved now,
        // not as either was when the window first opened.
        const [state, settings] = await Promise.all([
          api.session(id).catch(() => null),
          api.settings().catch(() => null),
        ]);
        const busyNow = state?.state.busy === true;
        const running = settings?.values.send_while_running === "queue" ? "queue" : "steer";
        const mode = !busyNow ? "steer" : other ? (running === "queue" ? "steer" : "queue") : running;
        await api.message(id, message, mode);
        setText("");
        hide();
      } catch (error: unknown) {
        setFailure(error instanceof Error ? error.message : String(error));
      } finally {
        setSending(false);
      }
    })();
  };

  return (
    <div className="flex h-dvh flex-col gap-2 bg-background p-3 text-foreground" data-testid="quick-window">
      <Textarea
        ref={field}
        value={text}
        onChange={setText}
        placeholder={t("quickPlaceholder")}
        aria-label={t("quickPlaceholder")}
        className="min-h-16 flex-1 resize-none"
        data-testid="quick-field"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            hide();
            return;
          }
          if (event.key !== "Enter" || event.shiftKey) return;
          event.preventDefault();
          send(event.ctrlKey || event.metaKey);
        }}
      />
      <div className="flex items-center justify-between gap-2">
        <p className="text-caption text-tertiary" data-testid="quick-hint">
          {sessionId || own ? t("quickHint") : t("quickNoSession")}
        </p>
        {failure ? (
          <p className="text-caption text-destructive" role="alert" data-testid="quick-failure">
            {t("quickSendFailed", { error: failure })}
          </p>
        ) : null}
      </div>
    </div>
  );
}
