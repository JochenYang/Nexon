"use client";

/**
 * Creating Workers for an Agent Team: one or more member cards. The dialog appends a saved team
 * template or the quick role presets as editable cards, then starts the team if needed and posts
 * the batch in one request.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/motion/button";
import { Tooltip } from "@/components/motion/tooltip";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";
import type { ProviderRow, SavedTeamView, TeamDefaultWorkerMode, TeamView, TeamWorkerSpec } from "@/api";
import { api } from "@/api";
import { defaultRolePrompt, defaultWorkerLabel, TEAM_DEFAULT_MODES, templateDescription, templateName } from "@/lib/team-ui";
import { useSettingsStrings } from "@/settings/use-settings-strings";
import { TeamMemberFields } from "./team-member-fields";

const PRESETS: Array<{ id: string; roles: string[] }> = [
  { id: "developmentReview", roles: ["developer", "reviewer"] },
  { id: "developmentTest", roles: ["developer", "tester"] },
  { id: "delivery", roles: ["developer", "tester", "reviewer"] },
];
const MAX_DRAFTS = 8;

interface Draft {
  id: string;
  spec: TeamWorkerSpec;
}

let draftCounter = 0;
const newDraftId = () => `draft-${Date.now().toString(36)}-${draftCounter++}`;

function blankSpec(role = "developer", existing: readonly string[] = []): TeamWorkerSpec {
  const prompt = defaultRolePrompt(role);
  return { role, label: defaultWorkerLabel(role, existing), ...(prompt ? { role_prompt: prompt } : {}) };
}

export interface TeamCreateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string | null;
  team: TeamView | null;
  templates: readonly SavedTeamView[];
  providers: readonly ProviderRow[];
  onCreated?: (team: TeamView) => void | Promise<void>;
}

export function TeamCreateDialog({
  open,
  onOpenChange,
  sessionId,
  team,
  templates,
  providers,
  onCreated,
}: TeamCreateDialogProps) {
  const { t } = useSettingsStrings();
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [defaultMode, setDefaultMode] = useState<TeamDefaultWorkerMode>("inherit");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [limits, setLimits] = useState({ soft: 5, hard: MAX_DRAFTS });
  const wasOpen = useRef(false);

  useEffect(() => {
    if (open && !wasOpen.current) {
      setDrafts([{ id: newDraftId(), spec: blankSpec("developer") }]);
      setFailure(null);
      setNotice(null);
      setBusy(false);
      void api.teams().then((payload) => {
        setLimits({ soft: payload.settings.worker_soft_limit, hard: payload.settings.worker_hard_limit });
      }).catch(() => { /* defaults stay */ });
    }
    wasOpen.current = open;
  }, [open]);

  const existingLabels = useMemo(() => [
    ...(team?.workers.map((worker) => worker.label) ?? []),
    ...drafts.map((draft) => draft.spec.label),
  ], [team, drafts]);

  const updateDraft = (id: string, spec: TeamWorkerSpec) => {
    setDrafts((current) => current.map((draft) => (draft.id === id ? { ...draft, spec } : draft)));
    setNotice(null);
  };
  const addBlank = () => {
    if (drafts.length >= limits.hard) return;
    const spec = blankSpec("developer", existingLabels);
    setDrafts((current) => [...current, { id: newDraftId(), spec }]);
    setNotice(null);
  };
  const removeDraft = (id: string) => {
    setDrafts((current) => (current.length <= 1 ? current : current.filter((draft) => draft.id !== id)));
  };
  const appendRoles = (roles: readonly string[]) => {
    setDrafts((current) => {
      const next = [...current];
      const labels = [...(team?.workers.map((worker) => worker.label) ?? []), ...next.map((draft) => draft.spec.label)];
      for (const role of roles) {
        if (next.length >= limits.hard) break;
        const label = defaultWorkerLabel(role, labels);
        labels.push(label);
        const prompt = defaultRolePrompt(role);
        next.push({ id: newDraftId(), spec: { role, label, ...(prompt ? { role_prompt: prompt } : {}) } });
      }
      return next;
    });
    setNotice(null);
  };
  const appendTemplate = (template: SavedTeamView) => {
    setDrafts((current) => {
      const next = [...current];
      const labels = [...(team?.workers.map((worker) => worker.label) ?? []), ...next.map((draft) => draft.spec.label)];
      for (const member of template.members) {
        if (next.length >= limits.hard) break;
        const label = defaultWorkerLabel(member.label || member.role, labels);
        labels.push(label);
        // A saved template's full access never takes effect implicitly: it starts as confirm and
        // the person can pick full explicitly on the card.
        next.push({ id: newDraftId(), spec: { ...member, ...(member.mode === "full" ? { mode: "confirm" as const } : {}), label } });
      }
      return next;
    });
    setNotice(null);
  };

  const submit = async () => {
    if (!sessionId || drafts.length === 0 || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      let active = team;
      if (!active) {
        try {
          active = (await api.startTeam(sessionId, defaultMode)).team;
        } catch (startError) {
          // The caller may have just started the team a moment ago, before its refreshed list
          // reached this dialog: one active team per Lead is the rule, so reuse it.
          const latest = await api.teams().catch(() => null);
          const existing = latest?.teams.find((row) => row.status === "active" && row.lead_session_id === sessionId) ?? null;
          if (!existing) throw startError;
          active = existing;
        }
      }
      const workers = drafts.map((draft) => {
        const spec = { ...draft.spec };
        if (!spec.role.trim()) throw new Error(t("teamErrorRoleRequired"));
        if (!/^[a-z0-9_-]{1,32}$/i.test(spec.label.trim())) throw new Error(t("teamErrorLabelInvalid"));
        return {
          ...spec,
          role: spec.role.trim(),
          label: spec.label.trim().toLowerCase(),
        };
      });
      const result = await api.createTeamWorkers(sessionId, workers);
      const okRows = result.results.filter((row) => row.ok);
      const failed = result.results.filter((row) => !row.ok);
      if (failed.length > 0) {
        setFailure(failed.map((row) => `${row.label}: ${row.error ?? t("teamErrorWorkerFailed")}`).join(" · "));
        setDrafts(failed.map((row, index) => ({
          id: newDraftId(),
          spec: { ...(workers.find((spec) => spec.label === row.label) ?? blankSpec(row.role)), label: row.label || `worker-${index + 1}` },
        })));
        setNotice(t("teamCreatedPartial", { ok: okRows.length, failed: failed.length }));
        await onCreated?.(result.team);
        return;
      }
      await onCreated?.(result.team);
      onOpenChange(false);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <CenterMorphModal open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <CenterMorphModalContent
        ariaLabel={t("teamCreateTitle")}
        className="w-full max-w-2xl border border-border bg-card p-0 shadow-elevation-high"
      >
        <div className="flex max-h-[78vh] flex-col" data-testid="team-create-dialog">
          <div className="border-b border-border px-5 py-3">
            <h2 className="font-serif text-title">{t("teamCreateTitle")}</h2>
            <p className="mt-1 text-caption text-tertiary">{t("teamCreateHint")}</p>
          </div>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            {!team ? (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2">
                <span className="text-caption text-muted-foreground">{t("teamDefaultMode")}</span>
                <div className="flex flex-wrap gap-1">
                  {TEAM_DEFAULT_MODES.map((mode) => (
                    <Button
                      key={mode}
                      size="sm"
                      variant={defaultMode === mode ? "secondary" : "ghost"}
                      data-testid={`team-default-mode-${mode}`}
                      onClick={() => setDefaultMode(mode)}
                    >
                      {mode === "inherit" ? t("teamModeInherit") : mode === "plan" ? t("teamModePlan")
                        : mode === "confirm" ? t("teamModeConfirm") : mode === "autonomous" ? t("teamModeAutonomous") : t("teamModeFull")}
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-caption text-tertiary">{t("teamQuickPresets")}</span>
              {PRESETS.map((preset) => (
                <Button
                  key={preset.id}
                  size="sm"
                  variant="outline"
                  data-testid={`team-preset-${preset.id}`}
                  disabled={busy || drafts.length >= limits.hard}
                  onClick={() => appendRoles(preset.roles)}
                >
                  {t(preset.id === "developmentReview" ? "teamPresetDevReview" : preset.id === "developmentTest" ? "teamPresetDevTest" : "teamPresetDelivery")}
                </Button>
              ))}
              {templates.map((template) => (
                <Tooltip key={template.id} content={templateDescription(template, t) || null} side="top">
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid={`team-template-${template.id}`}
                    disabled={busy || drafts.length >= limits.hard}
                    onClick={() => appendTemplate(template)}
                  >
                    {t("teamFromTemplate", { name: templateName(template, t) })}
                  </Button>
                </Tooltip>
              ))}
            </div>
            {drafts.map((draft, index) => (
              <section key={draft.id} className="rounded-lg border border-border bg-background/60 p-3" data-testid={`team-draft-${index}`}>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="text-caption font-medium text-muted-foreground">{t("teamMemberNumber", { n: index + 1 })}</span>
                  {drafts.length > 1 ? (
                    <Button size="sm" variant="ghost" data-testid={`team-draft-remove-${index}`} disabled={busy} onClick={() => removeDraft(draft.id)}>
                      <Trash2 className="size-icon-xs" aria-hidden="true" />
                      {t("teamRemoveMember")}
                    </Button>
                  ) : null}
                </div>
                <TeamMemberFields
                  value={draft.spec}
                  onChange={(spec) => updateDraft(draft.id, spec)}
                  providers={providers}
                  disabled={busy}
                  testIdPrefix={`team-draft-${index}`}
                />
              </section>
            ))}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button size="sm" variant="outline" data-testid="team-add-member" disabled={busy || drafts.length >= limits.hard} onClick={addBlank}>
                <Plus className="size-icon-xs" aria-hidden="true" />
                {t("teamAddMember")}
              </Button>
              <span className="text-caption text-tertiary">
                {t("teamLimitHint", { soft: team?.workers.length ?? 0, hard: limits.hard })}
              </span>
            </div>
            {failure ? <p data-testid="team-create-error" className="text-caption text-pen-pink">{failure}</p> : null}
            {notice ? <p data-testid="team-create-notice" className="text-caption text-pen-orange">{notice}</p> : null}
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>{t("teamCancel")}</Button>
            <Button size="sm" variant="outline" data-testid="team-create-submit" disabled={busy || drafts.length === 0} onClick={() => void submit()}>
              {busy ? t("teamCreating") : t("teamCreateSubmit")}
            </Button>
          </div>
        </div>
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}

export { TeamMemberFields };
