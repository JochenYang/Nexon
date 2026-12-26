"use client";

/**
 * The Checkpoints panel: per-session workspace checkpoints captured before file-mutating turns
 * and before rewinds.
 *
 * Rewinding always inspects a live preview first so the user sees every file that will be
 * modified, recreated, or deleted. Confirming passes the previewed file lists (`expect`) back
 * to the service so files created after the preview opened are never touched silently, and
 * file-only rewinds automatically record a safety checkpoint for redo.
 */

import { useEffect, useRef, useState } from "react";
import { enforceCacheBudget, registerSessionCachePruner } from "@/lib/cache-budget";
import { AlertTriangle, CircleCheck, History, RefreshCw, ShieldCheck, X } from "lucide-react";
import { Button } from "@/components/motion/button";
import { Loader } from "@/components/motion/loader";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
import { cn } from "@/lib/utils";
import { api, type RetractChange, type RewindPreviewResult, type SnapshotItem, type SnapshotOverview } from "../api";
import {
  IconButton,
  PanelEmpty,
  PanelError,
  PanelLoading,
  errorText,
  formatTime,
  useAsync,
} from "./shared";
import { usePanelStrings } from "./use-panel-strings";

const SNAPSHOT_CACHE_LIMIT = 8;
const COLD_SPINNER_DELAY_MS = 150;
const snapshotsCache = new Map<string, SnapshotOverview>();

registerSessionCachePruner((targetSessionId, _keepCwd, mode = "keep") => {
  if (!targetSessionId) return;
  if (mode === "drop") {
    snapshotsCache.delete(targetSessionId);
    return;
  }
  for (const key of [...snapshotsCache.keys()]) {
    if (key !== targetSessionId) snapshotsCache.delete(key);
  }
});

function storeSnapshotsCache(sessionId: string, overview: SnapshotOverview): void {
  if (snapshotsCache.has(sessionId)) snapshotsCache.delete(sessionId);
  snapshotsCache.set(sessionId, overview);
  enforceCacheBudget(snapshotsCache, { maxEntries: SNAPSHOT_CACHE_LIMIT });
}

const ACTION_LABEL = {
  create: "snapshotsActionCreate",
  modify: "snapshotsActionRestore",
  delete: "snapshotsActionDelete",
} as const;

const ACTION_CLASS = {
  create: "text-pen-green",
  modify: "text-pen-orange",
  delete: "text-pen-pink",
} as const;

type RewindScope = "conversation" | "files" | "both";

interface PendingRewind {
  snapshot: SnapshotItem;
  preview: RewindPreviewResult | null;
  previewError: string | null;
  loading: boolean;
  changedNotice: boolean;
  scope: RewindScope;
}

function PreviewFileRow({
  change,
  label,
}: {
  change: RetractChange;
  label: string;
}) {
  return (
    <li className="flex items-center gap-2 rounded px-1.5 py-1 text-caption hover:bg-hover/60">
      <span className={cn("shrink-0 font-medium", ACTION_CLASS[change.action])}>{label}</span>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="min-w-0 flex-1 truncate font-mono text-foreground">
            {change.path}
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" interactive={false}>{change.path}</TooltipContent>
      </Tooltip>
      {typeof change.added === "number" || typeof change.removed === "number" ? (
        <span className="shrink-0 font-mono tabular-nums text-tertiary">
          {change.added ? <span className="text-pen-green">+{change.added}</span> : null}
          {change.added && change.removed ? " " : null}
          {change.removed ? <span className="text-pen-pink">−{change.removed}</span> : null}
        </span>
      ) : null}
    </li>
  );
}

export function SnapshotsPanel({ sessionId, refreshKey = 0 }: { sessionId: string; refreshKey?: number }) {
  const { t } = usePanelStrings();
  const state = useAsync(() => api.snapshots(sessionId), [sessionId]);
  const [pending, setPending] = useState<PendingRewind | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusNote, setStatusNote] = useState<{
    restored: number;
    removed: number;
    safetySaved: boolean;
    unchanged: boolean;
    conversationRemoved: number;
  } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    if (state.data) storeSnapshotsCache(sessionId, state.data);
  }, [sessionId, state.data]);

  const seenRefresh = useRef(refreshKey);
  const { reload } = state;
  useEffect(() => {
    if (seenRefresh.current === refreshKey) return;
    seenRefresh.current = refreshKey;
    reload();
  }, [refreshKey, reload]);

  useEffect(() => {
    setPending(null);
    setFailure(null);
    setStatusNote(null);
  }, [sessionId]);

  const overview = state.data ?? snapshotsCache.get(sessionId) ?? null;
  const [showColdLoading, setShowColdLoading] = useState(false);
  useEffect(() => {
    if (!(state.loading && overview === null)) {
      setShowColdLoading(false);
      return;
    }
    const timer = window.setTimeout(() => setShowColdLoading(true), COLD_SPINNER_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [state.loading, overview]);

  const loadPreview = async (snapshot: SnapshotItem, scope: RewindScope, changedNotice = false) => {
    setFailure(null);
    setStatusNote(null);
    setPending({ snapshot, preview: null, previewError: null, loading: true, changedNotice, scope });
    try {
      const preview = await api.rewindPreview(sessionId, snapshot.id, scope);
      setPending((current) => {
        if (!current || current.snapshot.id !== snapshot.id || current.scope !== scope) return current;
        if (!preview.ok) {
          return { ...current, loading: false, preview: null, previewError: preview.error || t("snapshotsFailed") };
        }
        return { ...current, loading: false, preview, previewError: null };
      });
    } catch (error) {
      setPending((current) => {
        if (!current || current.snapshot.id !== snapshot.id || current.scope !== scope) return current;
        return { ...current, loading: false, preview: null, previewError: errorText(error) };
      });
    }
  };

  const changeScope = (next: RewindScope) => {
    if (!pending || pending.scope === next) return;
    void loadPreview(pending.snapshot, next, pending.changedNotice);
  };

  const confirmRewind = async () => {
    const preview = pending?.preview;
    if (!pending || pending.loading || !preview) return;
    const target = pending;
    const scope = target.scope;
    const conversationRemoved = scope === "files" ? 0 : (preview.conversation?.removed_messages ?? 0);
    setBusy(true);
    setFailure(null);
    setStatusNote(null);
    try {
      // The previewed file lists guard a files-changing rewind; a conversation-only rewind touches
      // no files and has no list to check.
      const expect = scope === "conversation"
        ? undefined
        : { restored: preview.restored, removed: preview.removed };
      const data = await api.rewind(sessionId, target.snapshot.id, {
        ...(expect ? { expect } : {}),
        scope,
      });
      if (data.ok === false) {
        if (data.code === "rewind-changed" || data.code === "retract-changed") {
          setBusy(false);
          await loadPreview(target.snapshot, scope, true);
          return;
        }
        setFailure(data.error || t("snapshotsFailed"));
        setPending(null);
        return;
      }
      setPending(null);
      setStatusNote({
        restored: data.restored.length,
        removed: data.removed.length,
        safetySaved: Boolean(data.safetyId),
        unchanged: data.unchanged === true && conversationRemoved === 0,
        conversationRemoved,
      });
      state.reload();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  if (state.loading && overview === null) {
    return showColdLoading ? <PanelLoading /> : <div className="min-h-24" />;
  }
  if (state.error && overview === null) return <PanelError message={state.error} onRetry={state.reload} />;

  const snapshots = overview?.snapshots ?? [];
  const sshRemote = overview?.sshRemote === true;
  const disabledReason = overview?.disabledReason ?? null;

  const titleOf = (snapshot: SnapshotItem): string => {
    if (snapshot.kind === "safety") return t("snapshotsSafetyLabel");
    if (typeof snapshot.messageN === "number") return t("snapshotsBeforeMessage", { n: snapshot.messageN });
    return snapshot.label;
  };

  return (
    <div className="flex flex-col gap-2.5" data-testid="snapshots-panel">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-caption text-tertiary tabular-nums">
          {snapshots.length > 0 ? `${snapshots.length}` : ""}
        </span>
        <IconButton
          label={t("refresh")}
          onClick={() => state.reload()}
          testId="snapshots-refresh"
          className="size-7"
        >
          <RefreshCw className={cn("size-icon-s", state.loading && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
        </IconButton>
      </div>

      {sshRemote ? (
        <div className="flex items-start gap-2 rounded-md border border-pen-orange/30 bg-pen-orange/10 px-2.5 py-2 text-caption text-pen-orange" data-testid="snapshots-ssh-notice">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0">{t("snapshotsSshNotice")}</span>
        </div>
      ) : null}

      {failure ? <PanelError message={failure} /> : null}

      {statusNote ? (
        <div role="status" className="flex items-start gap-2 rounded-md border border-border bg-card px-2.5 py-2 text-caption text-success" data-testid="snapshots-status">
          <CircleCheck className="mt-0.5 size-icon-s shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1 space-y-0.5">
            {statusNote.unchanged ? (
              <p>{t("snapshotsUnchanged")}</p>
            ) : (
              <>
                {statusNote.restored > 0 || statusNote.removed > 0 ? (
                  <p>
                    {t("snapshotsRestored", { count: statusNote.restored })}{" "}
                    {t("snapshotsRemoved", { count: statusNote.removed })}
                  </p>
                ) : null}
                {statusNote.conversationRemoved > 0 ? (
                  <p>{t("snapshotsConversationRemoved", { count: statusNote.conversationRemoved })}</p>
                ) : null}
              </>
            )}
            {statusNote.safetySaved ? (
              <p className="text-tertiary">{t("snapshotsSafetySaved")}</p>
            ) : null}
          </div>
        </div>
      ) : null}

      {pending ? (
        <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3" data-testid="snapshots-confirm">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="text-body font-medium text-foreground">
                {t("snapshotsConfirm", { label: titleOf(pending.snapshot) })}
              </p>
              {pending.snapshot.summary ? (
                <p className="mt-0.5 truncate text-caption text-tertiary">{pending.snapshot.summary}</p>
              ) : null}
            </div>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t("cancel")}
              disabled={busy}
              onClick={() => setPending(null)}
              className="size-6 shrink-0"
            >
              <X className="size-3.5" aria-hidden="true" />
            </Button>
          </div>

          {pending.changedNotice ? (
            <p className="rounded bg-pen-orange/10 px-2 py-1.5 text-caption text-pen-orange">
              {t("snapshotsPreviewChanged")}
            </p>
          ) : null}

          {pending.loading ? (
            <div className="flex items-center gap-2 py-2 text-caption text-muted-foreground">
              <Loader variant="dots" size={16} label={t("snapshotsPreviewLoading")} />
              <span>{t("snapshotsPreviewLoading")}</span>
            </div>
          ) : pending.previewError ? (
            <PanelError message={pending.previewError} onRetry={() => void loadPreview(pending.snapshot, pending.scope)} />
          ) : pending.preview ? (
            <>
              {pending.scope !== "conversation" ? (
                pending.preview.changes.length === 0 && pending.preview.restored.length === 0 && pending.preview.removed.length === 0 ? (
                  <p className="rounded bg-muted/50 px-2.5 py-2 text-caption text-muted-foreground" data-testid="snapshots-no-changes">
                    {t("snapshotsNoChanges")}
                  </p>
                ) : (
                  <ul className="max-h-48 overflow-y-auto rounded-md border border-border bg-background/60 p-1" data-testid="snapshots-preview-list">
                    {pending.preview.changes.map((change) => (
                      <PreviewFileRow key={`${change.action}:${change.path}`} change={change} label={t(ACTION_LABEL[change.action])} />
                    ))}
                  </ul>
                )
              ) : null}

              {pending.scope !== "files" && pending.preview.conversation ? (
                pending.preview.conversation.ok ? (
                  pending.preview.conversation.removed_messages > 0 ? (
                    <p
                      data-testid="snapshots-conversation-impact"
                      className="rounded bg-muted/50 px-2.5 py-2 text-caption text-muted-foreground"
                    >
                      {t("snapshotsConversationImpact", {
                        messages: pending.preview.conversation.removed_messages,
                        user: pending.preview.conversation.removed_user_messages,
                      })}
                    </p>
                  ) : pending.scope === "conversation" ? (
                    <p className="rounded bg-muted/50 px-2.5 py-2 text-caption text-muted-foreground" data-testid="snapshots-no-changes">
                      {t("snapshotsNoConversationChanges")}
                    </p>
                  ) : null
                ) : (
                  <p className="rounded bg-pen-orange/10 px-2.5 py-2 text-caption text-pen-orange">
                    {pending.preview.conversation.error || t("snapshotsFailed")}
                  </p>
                )
              ) : null}

              <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/35 px-2.5 py-2 text-caption text-foreground">
                <span className="min-w-0">{t("snapshotsScopeLabel")}</span>
                <Select
                  value={pending.scope}
                  disabled={busy}
                  onValueChange={(value) => changeScope(value as RewindScope)}
                >
                  <SelectTrigger compact className="w-44" aria-label={t("snapshotsScopeLabel")} data-testid="snapshots-scope">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="files">{t("snapshotsScopeFiles")}</SelectItem>
                    {pending.snapshot.canRetract ? (
                      <>
                        <SelectItem value="conversation">{t("snapshotsScopeConversation")}</SelectItem>
                        <SelectItem value="both">{t("snapshotsScopeBoth")}</SelectItem>
                      </>
                    ) : null}
                  </SelectContent>
                </Select>
              </div>

              <div className="flex items-center justify-end gap-2 pt-0.5">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => setPending(null)}
                >
                  {t("cancel")}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  onClick={() => void confirmRewind()}
                  data-testid="snapshots-confirm-apply"
                >
                  {busy ? <Loader variant="dots" size={14} label={t("working")} /> : null}
                  <span>
                    {pending.scope === "both"
                      ? t("snapshotsRewindAll")
                      : pending.scope === "conversation"
                        ? t("snapshotsRewindConversationOnly")
                        : t("snapshotsRewindFilesOnly")}
                  </span>
                </Button>
              </div>
            </>
          ) : null}
        </div>
      ) : null}

      {snapshots.length === 0 ? (
        disabledReason ? (
          <div className="rounded-md border border-border bg-card px-3 py-2.5 text-caption" data-testid="snapshots-disabled">
            <p className="font-medium text-foreground">{t("snapshotsDisabledTitle")}</p>
            <p className="mt-1 break-words text-muted-foreground">{disabledReason}</p>
          </div>
        ) : (
          <PanelEmpty>{t("snapshotsEmpty")}</PanelEmpty>
        )
      ) : (
        <ul className="flex flex-col gap-1.5" data-testid="snapshots-list">
          {snapshots.map((snapshot) => (
            <li key={snapshot.id} className="rounded-md border border-border bg-card px-2.5 py-2">
              <div className="flex items-center gap-2">
                {snapshot.kind === "safety" ? (
                  <ShieldCheck className="size-icon-s shrink-0 text-pen-green" aria-hidden="true" />
                ) : (
                  <History className="size-icon-s shrink-0 text-tertiary" aria-hidden="true" />
                )}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="min-w-0 flex-1 truncate text-body font-medium text-foreground">
                      {titleOf(snapshot)}
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="top">{titleOf(snapshot)}</TooltipContent>
                </Tooltip>
              </div>
              {snapshot.summary ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <p className="mt-0.5 truncate pl-6 text-caption text-muted-foreground">
                      {snapshot.summary}
                    </p>
                  </TooltipTrigger>
                  <TooltipContent side="top" interactive={false}>
                    <span className="max-w-xs break-words">{snapshot.summary}</span>
                  </TooltipContent>
                </Tooltip>
              ) : null}
              <div className="mt-1.5 flex items-center gap-2 pl-6">
                <span className="min-w-0 flex-1 truncate text-caption tabular-nums text-tertiary">
                  {formatTime(snapshot.at)} · {t("snapshotsFiles", { count: snapshot.files })}
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() => void loadPreview(snapshot, "files")}
                  data-testid={`snapshots-rewind-${snapshot.id}`}
                >
                  {t("snapshotsRewind")}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
