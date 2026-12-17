"use client";

/**
 * Split view for one Worker and its Lead: two live, read-only transcript panes side by side.
 * Each pane opens its own event stream, so a running Worker's progress appears without leaving
 * the current conversation; either pane can still open the full session.
 */

import { useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Columns2, ExternalLink } from "lucide-react";
import { Button } from "@/components/motion/button";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";
import { api, eventSource, type UiEvent } from "@/api";
import { createMarkdownComponents } from "@/lib/markdown";
import { useSettingsStrings } from "@/settings/use-settings-strings";

const splitMarkdown = createMarkdownComponents();

interface PaneLine {
  id: string;
  role: "user" | "assistant";
  text: string;
  from?: string;
}

interface SplitPaneProps {
  testId: string;
  title: string;
  subtitle: string;
  sessionId: string;
  onOpenSession: (id: string) => void;
}

const MAX_LINES = 60;

function linesFromHistory(history: readonly UiEvent[]): PaneLine[] {
  const out: PaneLine[] = [];
  history.forEach((event, index) => {
    if (event.type !== "user" && event.type !== "assistant") return;
    const text = typeof event.text === "string" ? event.text.trim() : "";
    if (!text) return;
    const from = event.type === "user" && (event.source === "lead" || event.source === "worker") ? event.source : undefined;
    out.push({ id: `h-${index}`, role: event.type === "assistant" ? "assistant" : "user", text, ...(from ? { from } : {}) });
  });
  return out.slice(-MAX_LINES);
}

function SplitPane({ testId, title, subtitle, sessionId, onOpenSession }: SplitPaneProps) {
  const { t } = useSettingsStrings();
  const [lines, setLines] = useState<PaneLine[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [mode, setMode] = useState("");

  useEffect(() => {
    let alive = true;
    let counter = 0;
    setLines([]);
    setStatus("loading");
    setMode("");
    void api.session(sessionId).then((data) => {
      if (!alive) return;
      setLines(linesFromHistory(data.history));
      setMode(String(data.state.mode ?? ""));
      setStatus("ready");
    }).catch(() => { if (alive) setStatus("error"); });
    const off = eventSource(sessionId, (event) => {
      if (!alive) return;
      if (event.type === "user" || event.type === "assistant") {
        const text = typeof event.text === "string" ? event.text.trim() : "";
        if (!text) return;
        const from = event.type === "user" && (event.source === "lead" || event.source === "worker") ? event.source : undefined;
        counter += 1;
        const line: PaneLine = {
          id: `e-${Date.now()}-${counter}`,
          role: event.type === "assistant" ? "assistant" : "user",
          text,
          ...(from ? { from } : {}),
        };
        setLines((current) => [...current, line].slice(-MAX_LINES));
        setStatus("ready");
      }
    }, () => { if (alive) setStatus("ready"); });
    return () => { alive = false; off(); };
  }, [sessionId]);

  return (
    <section className="flex min-h-0 min-w-0 flex-col rounded-lg border border-border bg-background" data-testid={testId}>
      <header className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="min-w-0">
          <p className="truncate text-caption font-medium text-foreground">{title}</p>
          <p className="truncate text-caption text-tertiary">
            {status === "loading" ? t("teamSplitLoading") : status === "error" ? "—" : `${subtitle}${mode ? ` · ${mode}` : ""}`}
          </p>
        </div>
        <Button size="sm" variant="ghost" className="h-7 shrink-0 px-2 text-caption" data-testid={`${testId}-open`} onClick={() => onOpenSession(sessionId)}>
          <ExternalLink className="size-icon-xs" aria-hidden="true" />
          {t("teamSplitOpen")}
        </Button>
      </header>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3" style={{ maxHeight: "52vh" }}>
        {lines.map((line) => {
          const markdown = line.role === "assistant" || line.from !== undefined;
          return (
            <div
              key={line.id}
              data-role={line.role}
              data-from={line.from}
              className={line.role === "assistant" || line.from !== undefined
                ? "break-words rounded-md bg-muted/50 px-2.5 py-1.5 text-caption leading-relaxed text-foreground"
                : "whitespace-pre-wrap break-words rounded-md border border-border px-2.5 py-1.5 text-caption leading-relaxed text-muted-foreground"}
            >
              {markdown ? (
                <div className="prose prose-sm max-w-none break-words [overflow-wrap:anywhere] dark:prose-invert">
                  <ReactMarkdown remarkPlugins={[remarkGfm]} components={splitMarkdown}>{line.text}</ReactMarkdown>
                </div>
              ) : line.text}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export interface TeamSplitDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  leadSessionId: string;
  leadTitle: string;
  worker: { session_id: string; role: string; label: string } | null;
  onOpenSession: (id: string) => void;
}

export function TeamSplitDialog({
  open,
  onOpenChange,
  leadSessionId,
  leadTitle,
  worker,
  onOpenSession,
}: TeamSplitDialogProps) {
  const { t } = useSettingsStrings();
  const workerTitle = useMemo(() => worker ? `${worker.role} · ${worker.label}` : "", [worker]);
  return (
    <CenterMorphModal open={open} onOpenChange={onOpenChange}>
      <CenterMorphModalContent
        ariaLabel={t("teamSplitTitle")}
        className="w-full max-w-5xl border border-border bg-card p-0 shadow-elevation-high"
      >
        <div className="flex max-h-[86vh] flex-col" data-testid="team-split-dialog">
          <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3">
            <div className="min-w-0">
              <h2 className="flex items-center gap-2 font-serif text-title">
                <Columns2 className="size-4" aria-hidden="true" />
                {t("teamSplitTitle")}
              </h2>
              <p className="text-caption text-tertiary">{t("teamSplitHint")}</p>
            </div>
            <Button size="sm" variant="outline" data-testid="team-split-close" onClick={() => onOpenChange(false)}>
              {t("teamSplitClose")}
            </Button>
          </div>
          <div className="grid min-h-0 grid-cols-1 gap-3 p-4 md:grid-cols-2">
            <SplitPane
              testId="team-split-lead"
              title={`${t("teamSplitLead")}${leadTitle ? ` · ${leadTitle}` : ""}`}
              subtitle={t("teamSplitLead")}
              sessionId={leadSessionId}
              onOpenSession={(id) => { onOpenChange(false); onOpenSession(id); }}
            />
            {worker ? (
              <SplitPane
                testId="team-split-worker"
                title={`${t("teamSplitWorker")} · ${workerTitle}`}
                subtitle={t("teamSplitWorker")}
                sessionId={worker.session_id}
                onOpenSession={(id) => { onOpenChange(false); onOpenSession(id); }}
              />
            ) : null}
          </div>
        </div>
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}
