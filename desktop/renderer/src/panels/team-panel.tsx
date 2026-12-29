"use client";

/**
 * Right-hand team panel: the lead conversation's current team, every Worker's status, model,
 * workspace and queue, with direct actions (open, send, steer/interrupt, idle, edit, archive,
 * end team). It reads the same team payload as the composer and sidebar so the three never drift.
 */

import { useMemo, useState } from "react";
import {
  Archive,
  ArrowDown,
  ArrowUp,
  CheckSquare,
  ChevronsUp,
  CircleAlert,
  Clock3,
  FolderGit2,
  MessageSquareText,
  PauseCircle,
  Pencil,
  Square,
  Trash2,
  UserPlus,
  UsersRound,
} from "lucide-react";
import { Button } from "@/components/motion/button";
import { Tooltip } from "@/components/motion/tooltip";
import { TooltipButton } from "@/components/tooltip-button";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";
import { Textarea } from "@/components/motion/textarea";
import type { ProviderRow, SavedTeamView, SessionState, TeamPermissionMode, TeamView, TeamWorkerSpec, TeamWorkerView } from "@/api";
import { api } from "@/api";
import { modeLabel, roleLabel, statusLabel, teamForSession, workerTitle } from "@/lib/team-ui";
import { cn } from "@/lib/utils";
import { useSettingsStrings } from "@/settings/use-settings-strings";
import { TeamMemberFields } from "@/components/teams/team-member-fields";
import { TeamCreateDialog } from "@/components/teams/team-create-dialog";
import { TeamSplitDialog } from "@/components/teams/team-split-dialog";

export interface TeamPanelProps {
  sessionId: string | null;
  session: SessionState | null;
  team: TeamView | null;
  providers: readonly ProviderRow[];
  templates: readonly SavedTeamView[];
  onOpenSession: (id: string) => void;
  onTeamChanged: () => void | Promise<void>;
}

const STATUS_DOT = {
  running: "bg-pen-blue",
  done: "bg-pen-green",
  error: "bg-pen-pink",
  idle: "bg-muted-foreground/40",
} as const;

export function TeamPanel({
  sessionId,
  session,
  team: teamInput,
  providers,
  templates,
  onOpenSession,
  onTeamChanged,
}: TeamPanelProps) {
  const { t } = useSettingsStrings();
  const team = teamInput ?? teamForSession(teamInput ? [teamInput] : [], sessionId);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ kind: "create" | "send" | "interrupt" | "edit"; worker?: TeamWorkerView } | null>(null);
  const [message, setMessage] = useState("");
  const [delivery, setDelivery] = useState<"queue" | "steer">("queue");
  const [editSpec, setEditSpec] = useState<TeamWorkerSpec>({ role: "developer", label: "" });
  const [queueSelection, setQueueSelection] = useState<Record<string, string[]>>({});
  const [queueEdit, setQueueEdit] = useState<{ worker: TeamWorkerView; item: { id: string; text: string } } | null>(null);
  const [queueText, setQueueText] = useState("");
  const [splitWorker, setSplitWorker] = useState<TeamWorkerView | null>(null);
  const leadId = team?.lead_session_id ?? (sessionId ?? null);

  const running = useMemo(() => team?.workers.filter((worker) => worker.status === "running").length ?? 0, [team]);

  const run = async (key: string, task: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(key);
    setFailure(null);
    try {
      await task();
      await onTeamChanged();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const openSend = (worker: TeamWorkerView, kind: "send" | "interrupt" = "send") => {
    setDialog({ kind, worker });
    setMessage("");
    setDelivery("queue");
    setFailure(null);
  };
  const openEdit = (worker: TeamWorkerView) => {
    setEditSpec({
      role: worker.role,
      label: worker.label,
      ...(worker.model ? { model: worker.model } : {}),
      ...(worker.provider_id ? { provider_id: worker.provider_id } : {}),
      ...(worker.effort ? { effort: worker.effort } : {}),
      ...(worker.mode ? { mode: worker.mode as TeamPermissionMode } : {}),
      ...(worker.role_prompt ? { role_prompt: worker.role_prompt } : {}),
    });
    setDialog({ kind: "edit", worker });
    setFailure(null);
  };

  const submitSend = async () => {
    if (!dialog?.worker || !leadId || !message.trim()) return;
    await run("send", async () => {
      if (dialog.kind === "interrupt") {
        await api.interruptTeamWorker(leadId, dialog.worker!.id, message.trim());
      } else {
        await api.sendTeamWorker(leadId, dialog.worker!.id, message.trim(), delivery);
      }
      setDialog(null);
      setMessage("");
    });
  };
  const submitQueueEdit = async () => {
    if (!queueEdit || !leadId || !queueText.trim()) return;
    await run("queue-edit", async () => {
      await api.controlTeamWorker(leadId, "queue_edit", {
        worker: queueEdit.worker.id,
        queue_id: queueEdit.item.id,
        message: queueText.trim(),
      });
      setQueueEdit(null);
    });
  };
  const toggleQueueSelection = (workerId: string, queueId: string) => {
    setQueueSelection((current) => {
      const list = current[workerId] ?? [];
      return { ...current, [workerId]: list.includes(queueId) ? list.filter((id) => id !== queueId) : [...list, queueId] };
    });
  };
  const submitEdit = async () => {
    if (!dialog?.worker || !leadId) return;
    await run("edit", async () => {
      await api.controlTeamWorker(leadId, "update", {
        worker: dialog.worker!.id,
        changes: {
          role: editSpec.role.trim(),
          label: editSpec.label.trim().toLowerCase(),
          // Empty strings mean "inherit/clear"; sending the keys explicitly lets the service drop
          // the old value instead of keeping it.
          model: editSpec.model ?? "",
          provider_id: editSpec.provider_id ?? "",
          effort: editSpec.effort ?? "",
          mode: editSpec.mode ?? "",
          role_prompt: editSpec.role_prompt ?? "",
        },
      });
      setDialog(null);
    });
  };

  if (!sessionId) {
    return <div className="p-4 text-caption text-tertiary" data-testid="team-panel-empty">{t("teamPanelEmptyHint")}</div>;
  }

  if (!team) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 p-6 text-center" data-testid="team-panel-none">
        <UsersRound className="size-10 text-foreground opacity-25" aria-hidden="true" />
        <p className="max-w-64 text-caption text-tertiary">{t("teamPanelEmpty")}</p>
        <Button
          size="sm"
          variant="outline"
          data-testid="team-panel-start"
          disabled={busy === "start" || session?.team?.role === "worker"}
          onClick={() => void run("start", async () => {
            if (!leadId) return;
            await api.startTeam(leadId);
            setDialog({ kind: "create" });
          })}
        >
          <UserPlus className="size-icon-xs" aria-hidden="true" />
          {t("teamStartButton")}
        </Button>
        {failure ? <p className="text-caption text-pen-pink" data-testid="team-panel-error">{failure}</p> : null}
        <p className="max-w-64 text-caption text-tertiary">{t("teamPanelEmptyHint")}</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 p-2" data-testid="team-panel">
      <div className="flex items-center justify-between gap-2 px-1" data-testid="team-panel-header">
        <div className="min-w-0 flex-1">
          <p className="truncate text-caption font-medium text-foreground">{t("teamPanelLead", { title: session?.title || t("newConversation") })}</p>
          <p className="text-caption text-tertiary">
            {t("teamPanelSummary", { count: team.workers.length, running })}
          </p>
        </div>
        <Button size="sm" variant="outline" className="shrink-0 whitespace-nowrap" data-testid="team-panel-add" disabled={Boolean(busy)}
          onClick={() => setDialog({ kind: "create" })}>
          <UserPlus className="size-icon-xs shrink-0" aria-hidden="true" />
          {t("teamAddMember")}
        </Button>
      </div>
      {failure ? (
        <p className="mx-1 flex items-center gap-1.5 rounded-md border border-pen-pink/30 px-2 py-1 text-caption text-pen-pink" data-testid="team-panel-error">
          <CircleAlert className="size-icon-xs shrink-0" aria-hidden="true" />
          {failure}
        </p>
      ) : null}
      {(team.pending_reports_count ?? 0) > 0 ? (
        <div
          className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background p-2.5 text-caption text-foreground"
          data-testid="team-pending-reports"
        >
          <span>{t("teamPendingConclusions", { count: team.pending_reports_count ?? 0 })}</span>
          <Button
            size="sm"
            variant="outline"
            className="shrink-0 whitespace-nowrap"
            data-testid="team-claim-reports"
            disabled={Boolean(busy)}
            onClick={() => void run("claim-reports", () => api.claimTeamReports(team.lead_session_id))}
          >
            {t("teamClaimConclusions")}
          </Button>
        </div>
      ) : null}
      {team.workers.length === 0 ? (
        <p className="px-1 py-4 text-caption text-tertiary" data-testid="team-panel-roster-empty">{t("teamRosterEmpty")}</p>
      ) : team.workers.map((worker) => {
        const current = worker.session_id === sessionId;
        const queue = worker.queued ?? [];
        const selected = queueSelection[worker.id] ?? [];
        const selectedIds = queue.filter((item) => selected.includes(item.id)).map((item) => item.id);
        return (
          <article
            key={worker.id}
            data-testid={`team-worker-${worker.id}`}
            data-status={worker.status}
            className={cn(
              "rounded-lg border border-border bg-background p-2.5",
              current && "border-foreground/30 bg-muted/30",
            )}
          >
            <div className="flex items-start gap-2">
              <span className={cn("mt-1.5 size-2 shrink-0 rounded-full", STATUS_DOT[worker.status])} aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <Tooltip content={workerTitle(worker.role, worker.label)} side="top">
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid={`team-worker-open-${worker.id}`}
                    onClick={() => onOpenSession(worker.session_id)}
                    className="block h-auto max-w-full truncate rounded-none px-0 py-0 text-left text-body font-medium text-foreground hover:bg-transparent hover:text-foreground hover:underline"
                  >
                    {roleLabel(worker.role, t)} <span className="font-mono text-caption text-muted-foreground">{worker.label}</span>
                  </Button>
                </Tooltip>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-tertiary">
                  <span>{statusLabel(worker.status, t)}</span>
                  {worker.queued_count > 0 ? <span>{t("teamQueueCount", { count: worker.queued_count })}</span> : null}
                  <span>{worker.model || t("teamModelInherited")}</span>
                  <span>{modeLabel(worker.mode, t)}</span>
                </div>
                <div className="mt-1 flex items-center gap-1.5 text-caption text-tertiary">
                  <FolderGit2 className="size-3 shrink-0" aria-hidden="true" />
                  <Tooltip content={worker.cwd} side="top" align="start">
                    <span className="min-w-0 truncate">
                      {worker.worktree ? `${t("teamWorktreeTag")} ${worker.worktree_branch || ""} · ` : ""}{worker.cwd}
                    </span>
                  </Tooltip>
                </div>
                {worker.last_report_at ? (
                  <div className="mt-0.5 flex items-center gap-1.5 text-caption text-tertiary">
                    <Clock3 className="size-3 shrink-0" aria-hidden="true" />
                    <span>{t("teamLastReport", { time: new Date(worker.last_report_at).toLocaleTimeString() })}</span>
                  </div>
                ) : null}
              </div>
            </div>
            {queue.length > 0 ? (
              <ul className="mt-2 space-y-1 border-t border-border/70 pt-1.5" data-testid={`team-queue-${worker.id}`}>
                {queue.map((item) => {
                  const chosen = selected.includes(item.id);
                  return (
                    <li key={item.id} className="flex flex-wrap items-center gap-1 text-caption text-muted-foreground">
                      <TooltipButton
                        label={t("teamQueueSelect")}
                        size="sm"
                        variant={chosen ? "secondary" : "ghost"}
                        aria-pressed={chosen}
                        data-testid={`team-queue-select-${item.id}`}
                        disabled={Boolean(busy)}
                        onClick={() => toggleQueueSelection(worker.id, item.id)}
                      >
                        {chosen
                          ? <CheckSquare className="size-icon-xs" aria-hidden="true" />
                          : <Square className="size-icon-xs" aria-hidden="true" />}
                      </TooltipButton>
                      <Tooltip content={item.text} side="top" align="start">
                        <span className="min-w-0 flex-1 truncate">{item.text}</span>
                      </Tooltip>
                      <TooltipButton
                        label={t("teamQueueEdit")}
                        size="sm"
                        variant="ghost"
                        data-testid={`team-queue-edit-${item.id}`}
                        disabled={Boolean(busy)}
                        onClick={() => { setQueueEdit({ worker, item }); setQueueText(item.text); setFailure(null); }}
                      >
                        <Pencil className="size-icon-xs" aria-hidden="true" />
                      </TooltipButton>
                      <TooltipButton label={t("teamQueueUp")} size="sm" variant="ghost"
                        data-testid={`team-queue-up-${item.id}`} disabled={Boolean(busy)}
                        onClick={() => void run(`q-up-${item.id}`, () => api.controlTeamWorker(team.lead_session_id, "queue_move", { worker: worker.id, queue_id: item.id, direction: "up" }))}>
                        <ArrowUp className="size-icon-xs" aria-hidden="true" />
                      </TooltipButton>
                      <TooltipButton label={t("teamQueueDown")} size="sm" variant="ghost"
                        data-testid={`team-queue-down-${item.id}`} disabled={Boolean(busy)}
                        onClick={() => void run(`q-down-${item.id}`, () => api.controlTeamWorker(team.lead_session_id, "queue_move", { worker: worker.id, queue_id: item.id, direction: "down" }))}>
                        <ArrowDown className="size-icon-xs" aria-hidden="true" />
                      </TooltipButton>
                      <TooltipButton label={t("teamQueueTop")} size="sm" variant="ghost"
                        data-testid={`team-queue-top-${item.id}`} disabled={Boolean(busy)}
                        onClick={() => void run(`q-top-${item.id}`, () => api.controlTeamWorker(team.lead_session_id, "queue_top", { worker: worker.id, queue_id: item.id }))}>
                        <ChevronsUp className="size-icon-xs" aria-hidden="true" />
                      </TooltipButton>
                      <Button
                        size="sm"
                        variant="ghost"
                        data-testid={`team-queue-promote-${item.id}`}
                        disabled={Boolean(busy)}
                        onClick={() => void run(`promote-${item.id}`, () => api.controlTeamWorker(team.lead_session_id, "queue_promote", { worker: worker.id, queue_id: item.id }))}
                      >
                        {t("teamQueuePromote")}
                      </Button>
                      <TooltipButton
                        label={t("teamQueueCancel")}
                        size="sm"
                        variant="ghost"
                        data-testid={`team-queue-cancel-${item.id}`}
                        disabled={Boolean(busy)}
                        onClick={() => void run(`cancel-${item.id}`, () => api.controlTeamWorker(team.lead_session_id, "queue_cancel", { worker: worker.id, queue_id: item.id }))}
                      >
                        <Trash2 className="size-icon-xs" aria-hidden="true" />
                      </TooltipButton>
                    </li>
                  );
                })}
                {selectedIds.length >= 2 ? (
                  <li className="flex items-center justify-between gap-2 pt-1">
                    <span className="text-caption text-tertiary">{t("teamQueueMergeHint")}</span>
                    <Button size="sm" variant="outline" data-testid={`team-queue-merge-${worker.id}`} disabled={Boolean(busy)}
                      onClick={() => void run(`q-merge-${worker.id}`, async () => {
                        await api.controlTeamWorker(team.lead_session_id, "queue_merge", { worker: worker.id, queue_ids: selectedIds });
                        setQueueSelection((state) => ({ ...state, [worker.id]: [] }));
                      })}>
                      {t("teamQueueMerge")}
                    </Button>
                  </li>
                ) : null}
              </ul>
            ) : null}
            <div className="mt-2 flex flex-wrap items-center gap-1">
              <Button size="sm" variant="ghost" data-testid={`team-worker-send-${worker.id}`} disabled={Boolean(busy)} onClick={() => openSend(worker, "send")}>
                <MessageSquareText className="size-icon-xs" aria-hidden="true" />
                {t("teamSendMessage")}
              </Button>
              {worker.status === "running" ? (
                <Button size="sm" variant="ghost" data-testid={`team-worker-interrupt-${worker.id}`} disabled={Boolean(busy)} onClick={() => openSend(worker, "interrupt")}>
                  {t("teamInterrupt")}
                </Button>
              ) : null}
              {worker.status === "running" ? (
                <Button size="sm" variant="ghost" data-testid={`team-worker-idle-${worker.id}`} disabled={Boolean(busy)}
                  onClick={() => void run(`idle-${worker.id}`, () => api.controlTeamWorker(team.lead_session_id, "idle", { worker: worker.id }))}>
                  <PauseCircle className="size-icon-xs" aria-hidden="true" />
                  {t("teamIdle")}
                </Button>
              ) : null}
              <Button size="sm" variant="ghost" data-testid={`team-worker-edit-${worker.id}`} disabled={Boolean(busy)} onClick={() => openEdit(worker)}>
                <Pencil className="size-icon-xs" aria-hidden="true" />
                {t("teamEdit")}
              </Button>
              <Button size="sm" variant="ghost" data-testid={`team-worker-split-${worker.id}`} disabled={Boolean(busy)} onClick={() => setSplitWorker(worker)}>
                {t("teamSplit")}
              </Button>
              {!worker.focused && team.workers.length > 1 ? (
                <Button size="sm" variant="ghost" data-testid={`team-worker-focus-${worker.id}`} disabled={Boolean(busy)}
                  onClick={() => void run(`focus-${worker.id}`, () => api.controlTeamWorker(team.lead_session_id, "focus", { worker: worker.id }))}>
                  {t("teamFocus")}
                </Button>
              ) : null}
              <Button size="sm" variant="ghost" data-testid={`team-worker-archive-${worker.id}`} disabled={Boolean(busy)}
                onClick={() => void run(`archive-${worker.id}`, () => api.controlTeamWorker(team.lead_session_id, "archive", { worker: worker.id }))}>
                <Archive className="size-icon-xs" aria-hidden="true" />
                {t("teamArchiveWorker")}
              </Button>
            </div>
            {current ? <p className="mt-1 text-caption text-tertiary">{t("teamPanelCurrentWorker")}</p> : null}
          </article>
        );
      })}
      <div className="flex items-center justify-between gap-2 px-1 pt-1">
        <Button
          size="sm"
          variant="ghost"
          data-testid="team-panel-end"
          disabled={Boolean(busy)}
          onClick={() => void run("end", () => api.controlTeamWorker(team.lead_session_id, "end"))}
        >
          {t("teamEndButton")}
        </Button>
        <Button size="sm" variant="ghost" data-testid="team-panel-refresh" disabled={Boolean(busy)} onClick={() => void onTeamChanged()}>
          {t("teamRefresh")}
        </Button>
      </div>
      <TeamCreateDialog
        open={dialog?.kind === "create"}
        onOpenChange={(next) => { if (!next) setDialog(null); }}
        sessionId={team.lead_session_id}
        team={team}
        templates={templates}
        providers={providers}
        onCreated={async () => { await onTeamChanged(); }}
      />
      <CenterMorphModal open={dialog?.kind === "send" || dialog?.kind === "interrupt"} onOpenChange={(next) => { if (!next) setDialog(null); }}>
        <CenterMorphModalContent
          ariaLabel={dialog?.kind === "interrupt" ? t("teamInterrupt") : t("teamSendMessage")}
          className="w-full max-w-lg border border-border bg-card p-0 shadow-elevation-high"
        >
          <div className="space-y-3 p-5" data-testid="team-message-dialog">
            <h2 className="font-serif text-title">
              {dialog?.kind === "interrupt" ? t("teamInterruptTitle", { name: dialog.worker?.label ?? "" }) : t("teamSendTitle", { name: dialog?.worker?.label ?? "" })}
            </h2>
            <Textarea
              data-testid="team-message-input"
              value={message}
              onChange={setMessage}
              placeholder={t("teamMessagePlaceholder")}
              className="[&_textarea]:min-h-28 [&_textarea]:text-body"
              autoFocus
            />
            {dialog?.kind !== "interrupt" ? (
              <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t("teamDelivery")}>
                <Button size="sm" variant={delivery === "queue" ? "secondary" : "ghost"} data-testid="team-delivery-queue" onClick={() => setDelivery("queue")}>
                  {t("teamDeliveryQueue")}
                </Button>
                <Button size="sm" variant={delivery === "steer" ? "secondary" : "ghost"} data-testid="team-delivery-steer" onClick={() => setDelivery("steer")}>
                  {t("teamDeliverySteer")}
                </Button>
              </div>
            ) : (
              <p className="text-caption text-tertiary">{t("teamInterruptHint")}</p>
            )}
            {failure ? <p className="text-caption text-pen-pink" data-testid="team-dialog-error">{failure}</p> : null}
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => setDialog(null)}>{t("teamCancel")}</Button>
              <Button size="sm" variant="outline" data-testid="team-message-submit" disabled={Boolean(busy) || !message.trim()} onClick={() => void submitSend()}>
                {dialog?.kind === "interrupt" ? t("teamInterruptSubmit") : t("teamSend")}
              </Button>
            </div>
          </div>
        </CenterMorphModalContent>
      </CenterMorphModal>
      <CenterMorphModal open={dialog?.kind === "edit"} onOpenChange={(next) => { if (!next) setDialog(null); }}>
        <CenterMorphModalContent
          ariaLabel={t("teamEdit")}
          className="w-full max-w-xl border border-border bg-card p-0 shadow-elevation-high"
        >
          <div className="space-y-3 p-5" data-testid="team-edit-dialog">
            <h2 className="font-serif text-title">{t("teamEditTitle", { name: dialog?.worker?.label ?? "" })}</h2>
            <TeamMemberFields
              value={editSpec}
              onChange={(spec) => setEditSpec(spec)}
              providers={providers}
              showInitialTask={false}
              showWorkspace={false}
              disabled={Boolean(busy)}
              testIdPrefix="team-edit"
            />
            {failure ? <p className="text-caption text-pen-pink" data-testid="team-dialog-error">{failure}</p> : null}
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => setDialog(null)}>{t("teamCancel")}</Button>
              <Button size="sm" variant="outline" data-testid="team-edit-submit" disabled={Boolean(busy)} onClick={() => void submitEdit()}>{t("teamSave")}</Button>
            </div>
          </div>
        </CenterMorphModalContent>
      </CenterMorphModal>
      <CenterMorphModal open={queueEdit !== null} onOpenChange={(next) => { if (!next) setQueueEdit(null); }}>
        <CenterMorphModalContent
          ariaLabel={t("teamQueueEditTitle")}
          className="w-full max-w-lg border border-border bg-card p-0 shadow-elevation-high"
        >
          <div className="space-y-3 p-5" data-testid="team-queue-edit-dialog">
            <h2 className="font-serif text-title">{t("teamQueueEditTitle")}</h2>
            <Textarea
              data-testid="team-queue-edit-input"
              value={queueText}
              onChange={setQueueText}
              className="[&_textarea]:min-h-24 [&_textarea]:text-body"
              autoFocus
            />
            {failure ? <p className="text-caption text-pen-pink" data-testid="team-dialog-error">{failure}</p> : null}
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => setQueueEdit(null)}>{t("teamCancel")}</Button>
              <Button size="sm" variant="outline" data-testid="team-queue-edit-submit" disabled={Boolean(busy) || !queueText.trim()} onClick={() => void submitQueueEdit()}>
                {t("teamQueueSave")}
              </Button>
            </div>
          </div>
        </CenterMorphModalContent>
      </CenterMorphModal>
      <TeamSplitDialog
        open={splitWorker !== null}
        onOpenChange={(next) => { if (!next) setSplitWorker(null); }}
        leadSessionId={team.lead_session_id}
        leadTitle={session?.team?.role === "worker" ? "" : (session?.title ?? "")}
        worker={splitWorker}
        onOpenSession={(id) => { setSplitWorker(null); onOpenSession(id); }}
      />
    </div>
  );
}
