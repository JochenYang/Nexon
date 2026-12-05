"use client";

/**
 * The Snapshots panel: the file checkpoints a rewind can go back to.
 *
 * A rewind restores files and deletes the ones added since, so it never runs
 * on one click: the row's button opens the beUI approval card, which names the
 * checkpoint and what will happen. The answer is the server's own count of
 * restored and removed files, or its error.
 */

import { useState } from "react";
import { CircleCheck, History } from "lucide-react";
import { Button } from "@/components/motion/button";
import { Loader } from "@/components/motion/loader";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
import { api } from "../api";
import {
  ConfirmCard,
  PanelEmpty,
  PanelError,
  PanelLoading,
  errorText,
  formatTime,
  useAsync,
} from "./shared";
import { usePanelStrings } from "./use-panel-strings";

type Snapshot = { id: string; label: string; at: number; files: number };

export function SnapshotsPanel({ sessionId }: { sessionId: string }) {
  const { t } = usePanelStrings();
  const state = useAsync(() => api.snapshots(sessionId), [sessionId]);
  const [pending, setPending] = useState<Snapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ restored: number; removed: number } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const rewind = async (snapshot: Snapshot) => {
    setBusy(true);
    setFailure(null);
    setResult(null);
    try {
      const data = await api.rewind(sessionId, snapshot.id);
      if (data.ok === false) {
        setFailure(data.error || t("snapshotsFailed"));
        return;
      }
      setResult({ restored: data.restored.length, removed: data.removed.length });
      state.reload();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  if (state.loading) return <PanelLoading />;
  if (state.error) return <PanelError message={state.error} onRetry={state.reload} />;
  const snapshots = state.data?.snapshots ?? [];
  if (snapshots.length === 0) return <PanelEmpty>{t("snapshotsEmpty")}</PanelEmpty>;

  return (
    <div className="flex flex-col gap-2">
      {failure ? <PanelError message={failure} /> : null}
      {result ? (
        <p role="status" className="flex items-start gap-2 text-caption text-success">
          <CircleCheck className="size-icon-s shrink-0" aria-hidden="true" />
          <span className="min-w-0">
            {t("snapshotsRestored", { count: result.restored })}{" "}
            {t("snapshotsRemoved", { count: result.removed })}
          </span>
        </p>
      ) : null}
      {busy ? (
        <div className="flex items-center gap-2 text-caption text-muted-foreground">
          <Loader variant="dots" size={16} label={t("working")} />
          <span>{t("working")}</span>
        </div>
      ) : null}

      {pending ? (
        <ConfirmCard
          title={t("snapshotsConfirm", { label: pending.label })}
          confirmLabel={t("snapshotsRewind")}
          busy={busy}
          onCancel={() => setPending(null)}
          onConfirm={() => {
            const snapshot = pending;
            setPending(null);
            void rewind(snapshot);
          }}
        />
      ) : null}

      <ul className="flex flex-col gap-1">
        {snapshots.map((snapshot) => (
          <li key={snapshot.id} className="rounded-md border border-border bg-card px-2 py-1">
            <div className="flex items-center gap-2">
              <History className="size-icon-s shrink-0 text-tertiary" aria-hidden="true" />
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="min-w-0 flex-1 truncate text-body">
                    {snapshot.label}
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top">{snapshot.label}</TooltipContent>
              </Tooltip>
            </div>
            <div className="mt-1 flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-caption tabular-nums text-tertiary">
                {formatTime(snapshot.at)} · {t("snapshotsFiles", { count: snapshot.files })}
              </span>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => setPending(snapshot)}
              >
                {t("snapshotsRewind")}
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
