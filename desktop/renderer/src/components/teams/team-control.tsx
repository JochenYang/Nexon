"use client";

/**
 * The composer's Agent Team entry: a pill that opens the team's roster, and the create dialog for
 * adding Workers. It sits beside the permission mode so starting a team is always one press away.
 */

import { useEffect, useState } from "react";
import { Archive, ExternalLink, Plus, UsersRound } from "lucide-react";
import { Button } from "@/components/motion/button";
import { MorphPopover, MorphPopoverContent, MorphPopoverTrigger } from "@/components/motion/popover-morph";
import type { ProviderRow, SavedTeamView, TeamLink, TeamView } from "@/api";
import { api } from "@/api";
import { roleLabel, statusLabel, teamForSession, workerTitle } from "@/lib/team-ui";
import { cn } from "@/lib/utils";
import { useSettingsStrings } from "@/settings/use-settings-strings";
import { TeamCreateDialog } from "./team-create-dialog";

export interface TeamControlButtonProps {
  sessionId: string | null;
  sessionTeam?: TeamLink | null;
  teams: readonly TeamView[];
  templates: readonly SavedTeamView[];
  providers: readonly ProviderRow[];
  onOpenSession: (id: string) => void;
  onOpenPanel?: () => void;
  onTeamChanged: () => void | Promise<void>;
  onError?: (message: string) => void;
}

export function TeamControlButton({
  sessionId,
  sessionTeam,
  teams,
  templates,
  providers,
  onOpenSession,
  onOpenPanel,
  onTeamChanged,
  onError,
}: TeamControlButtonProps) {
  const { t } = useSettingsStrings();
  const [open, setOpen] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const team = teamForSession(teams, sessionId);
  const isWorker = sessionTeam?.role === "worker";

  useEffect(() => {
    setFailure(null);
  }, [open, sessionId]);

  if (!sessionId || isWorker) return null;
  const running = team?.workers.filter((worker) => worker.status === "running").length ?? 0;

  const start = async () => {
    if (!sessionId || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await api.startTeam(sessionId);
      await onTeamChanged();
      setOpen(false);
      setDialogOpen(true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setFailure(message);
      onError?.(message);
    } finally {
      setBusy(false);
    }
  };

  const archive = async (workerId: string) => {
    if (!sessionId || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await api.controlTeamWorker(sessionId, "archive", { worker: workerId });
      await onTeamChanged();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <MorphPopover open={open} onOpenChange={setOpen} className="inline-flex">
        <MorphPopoverTrigger>
          <Button
            size="sm"
            variant="ghost"
            data-testid="composer-team-button"
            aria-label={t("teamButton")}
            className={cn(
              "h-7 gap-1.5 rounded-full px-2 text-caption font-normal text-muted-foreground hover:text-foreground",
              team && "text-foreground",
            )}
          >
            <UsersRound className="size-icon-xs" aria-hidden="true" />
            <span>{team ? t("teamButtonActive", { count: team.workers.length }) : t("teamButton")}</span>
            {team && running > 0 ? <span className="size-1.5 rounded-full bg-pen-blue" aria-hidden="true" /> : null}
          </Button>
        </MorphPopoverTrigger>
        <MorphPopoverContent side="top" align="start" sideOffset={8} className="w-[26rem] p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-caption font-medium text-muted-foreground">{t("teamPopoverTitle")}</span>
            {team ? (
              <Button
                size="sm"
                variant="ghost"
                data-testid="team-popover-add"
                disabled={busy}
                onClick={() => { setOpen(false); setDialogOpen(true); }}
              >
                <Plus className="size-icon-xs" aria-hidden="true" />
                {t("teamAddMember")}
              </Button>
            ) : null}
          </div>
          {!team ? (
            <div className="mt-2 space-y-2" data-testid="team-popover-empty">
              <p className="text-caption text-tertiary">{t("teamPopoverEmpty")}</p>
              <Button size="sm" variant="outline" data-testid="team-popover-start" disabled={busy} onClick={() => void start()}>
                <UsersRound className="size-icon-xs" aria-hidden="true" />
                {t("teamStartButton")}
              </Button>
            </div>
          ) : (
            <div className="mt-2 space-y-1" data-testid="team-popover-roster">
              {team.workers.length === 0 ? (
                <p className="px-1 py-2 text-caption text-tertiary">{t("teamRosterEmpty")}</p>
              ) : team.workers.map((worker) => (
                <div key={worker.id} className="flex items-center gap-2 rounded-md px-1.5 py-1.5 hover:bg-hover" data-testid={`team-popover-worker-${worker.id}`}>
                  <span
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      worker.status === "running" ? "bg-pen-blue"
                        : worker.status === "error" ? "bg-pen-pink"
                          : worker.status === "done" ? "bg-pen-green" : "bg-muted-foreground/40",
                    )}
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-caption text-foreground">
                      {roleLabel(worker.role, t)} <span className="font-mono text-tertiary">{worker.label}</span>
                    </p>
                    <p className="truncate text-caption text-tertiary">
                      {workerTitle(worker.role, worker.label)} · {statusLabel(worker.status, t)}
                      {worker.queued_count > 0 ? ` · ${t("teamQueueCount", { count: worker.queued_count })}` : ""}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t("teamOpenWorker")}
                    title={t("teamOpenWorker")}
                    data-testid={`team-popover-open-${worker.id}`}
                    onClick={() => { setOpen(false); onOpenSession(worker.session_id); }}
                  >
                    <ExternalLink className="size-icon-xs" aria-hidden="true" />
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t("teamArchiveWorker")}
                    title={t("teamArchiveWorker")}
                    data-testid={`team-popover-archive-${worker.id}`}
                    disabled={busy}
                    onClick={() => void archive(worker.id)}
                  >
                    <Archive className="size-icon-xs" aria-hidden="true" />
                  </Button>
                </div>
              ))}
              <div className="flex items-center justify-between gap-2 border-t border-border pt-2">
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid="team-popover-open-panel"
                  onClick={() => { setOpen(false); onOpenPanel?.(); }}
                >
                  {t("teamOpenPanel")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid="team-popover-end"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    setFailure(null);
                    void api.controlTeamWorker(sessionId, "end")
                      .then(() => { setOpen(false); return onTeamChanged(); })
                      .catch((error: unknown) => setFailure(error instanceof Error ? error.message : String(error)))
                      .finally(() => setBusy(false));
                  }}
                >
                  {t("teamEndButton")}
                </Button>
              </div>
            </div>
          )}
          {failure ? <p className="mt-2 text-caption text-pen-pink" data-testid="team-popover-error">{failure}</p> : null}
        </MorphPopoverContent>
      </MorphPopover>
      <TeamCreateDialog
        open={dialogOpen}
        onOpenChange={(next) => {
          setDialogOpen(next);
          if (!next) void onTeamChanged();
        }}
        sessionId={sessionId}
        team={team}
        templates={templates}
        providers={providers}
        onCreated={async () => { await onTeamChanged(); }}
      />
    </>
  );
}
