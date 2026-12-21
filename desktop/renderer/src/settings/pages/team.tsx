"use client";

/**
 * Team settings: defaults for new Teams (Worker limits and default permission mode) and saved
 * team templates (named lists of Worker configurations). The usage instructions open in their
 * own dialog from a dedicated button, so the page itself stays a list of settings.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/motion/button";
import { Loader } from "@/components/motion/loader";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Switch } from "@/components/motion/switch";
import { api, type ProviderRow, type SavedTeamView, type TeamDefaultWorkerMode, type TeamSettings, type TeamWorkerSpec } from "@/api";
import { TeamMemberFields } from "@/components/teams/team-member-fields";
import { defaultRolePrompt, TEAM_DEFAULT_MODES, templateDescription, templateName } from "@/lib/team-ui";
import { handleTabListKeyDown } from "@/lib/tabs-keyboard";
import { ActionButton, Card, ConfirmButton, Empty, Field, Input, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

const DEFAULT_SETTINGS: TeamSettings = {
  worker_soft_limit: 5,
  worker_hard_limit: 8,
  default_worker_mode: "inherit",
  worker_idle_release_minutes: 30,
  enabled_builtin_templates: [],
};

function uniqueLabel(base: string, used: readonly string[]): string {
  const clean = base.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "worker";
  const taken = new Set(used.map((label) => label.toLowerCase()));
  if (!taken.has(clean)) return clean;
  for (let n = 2; n < 1000; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${clean.slice(0, 32 - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return clean;
}

function blankMember(): TeamWorkerSpec {
  const prompt = defaultRolePrompt("developer");
  return { role: "developer", label: "developer", ...(prompt ? { role_prompt: prompt } : {}) };
}

function uniqueTemplateName(base: string, existing: readonly SavedTeamView[]): string {
  const taken = new Set(existing.map((row) => row.name.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${base.slice(0, 70)} (${n})`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return base;
}

const USAGE_SECTIONS = ["teamUsageWhat", "teamUsageCreate", "teamUsageDispatch", "teamUsageReport", "teamUsageWorkspace", "teamUsageSlash"] as const;

export function TeamPage() {
  const { t } = useSettingsStrings();
  const [settings, setSettings] = useState<TeamSettings>(DEFAULT_SETTINGS);
  const [templates, setTemplates] = useState<SavedTeamView[]>([]);
  const [builtinTemplates, setBuiltinTemplates] = useState<SavedTeamView[]>([]);
  const [providers, setProviders] = useState<ProviderRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [usageOpen, setUsageOpen] = useState(false);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsSaved, setSettingsSaved] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [builtinBusy, setBuiltinBusy] = useState(false);
  const [templateTab, setTemplateTab] = useState<"mine" | "builtin">("mine");
  const [editing, setEditing] = useState<SavedTeamView | null | undefined>(undefined);
  const [editorName, setEditorName] = useState("");
  const [editorCommand, setEditorCommand] = useState("");
  const [editorDescription, setEditorDescription] = useState("");
  const [editorMembers, setEditorMembers] = useState<TeamWorkerSpec[]>([]);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [editorBusy, setEditorBusy] = useState(false);
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [templatesNotice, setTemplatesNotice] = useState<string | null>(null);
  const [armedId, setArmedId] = useState<string | null>(null);
  const [templatesBusy, setTemplatesBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const importInput = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let alive = true;
    void api.teams().then((data) => {
      if (!alive) return;
      setSettings(data.settings ?? DEFAULT_SETTINGS);
      setTemplates(data.templates ?? []);
      setBuiltinTemplates(data.builtin_templates ?? []);
      setLoadError(data.error ?? null);
    }).catch((error: unknown) => { if (alive) setLoadError(error instanceof Error ? error.message : String(error)); })
      .finally(() => { if (alive) setLoaded(true); });
    void api.providers().then((data) => { if (alive) setProviders(data.providers); }).catch(() => { /* model choices stay manual */ });
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    if (!settingsSaved) return;
    const timer = window.setTimeout(() => setSettingsSaved(false), 4000);
    return () => window.clearTimeout(timer);
  }, [settingsSaved]);
  useEffect(() => {
    if (!templatesNotice) return;
    const timer = window.setTimeout(() => setTemplatesNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [templatesNotice]);

  const memberLabels = useMemo(() => editorMembers.map((member) => member.label), [editorMembers]);

  const saveSettings = async (): Promise<boolean> => {
    setSettingsBusy(true);
    setSettingsError(null);
    setSettingsSaved(false);
    try {
      const result = await api.saveTeamSettings({
        worker_soft_limit: Math.floor(Number(settings.worker_soft_limit)),
        worker_hard_limit: Math.floor(Number(settings.worker_hard_limit)),
        default_worker_mode: settings.default_worker_mode,
        worker_idle_release_minutes: Math.floor(Number(settings.worker_idle_release_minutes)),
        enabled_builtin_templates: settings.enabled_builtin_templates,
      });
      setSettings(result.settings);
      setSettingsSaved(true);
      return true;
    } catch (error) {
      setSettingsError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setSettingsBusy(false);
    }
  };

  const toggleBuiltinTemplate = async (template: SavedTeamView, enabled: boolean) => {
    setBuiltinBusy(true);
    setSettingsError(null);
    setSettingsSaved(false);
    const nextEnabled = enabled
      ? [...settings.enabled_builtin_templates.filter((id) => id !== template.id), template.id]
      : settings.enabled_builtin_templates.filter((id) => id !== template.id);
    try {
      const result = await api.saveTeamSettings({ ...settings, enabled_builtin_templates: nextEnabled });
      setSettings(result.settings);
      setBuiltinTemplates((current) => current.map((row) => (row.id === template.id ? { ...row, enabled } : row)));
      setSettingsSaved(true);
    } catch (error) {
      setSettingsError(error instanceof Error ? error.message : String(error));
    } finally {
      setBuiltinBusy(false);
    }
  };

  const persist = async (next: SavedTeamView[], message: string) => {
    setTemplatesBusy(true);
    setTemplatesError(null);
    setTemplatesNotice(null);
    try {
      const result = await api.saveTeamTemplates(next.map((row) => ({
        ...(row.id ? { id: row.id } : {}), name: row.name,
        ...(row.revision > 0 ? { revision: row.revision } : {}),
        command: row.command ?? "",
        description: row.description ?? "",
        members: row.members,
      })));
      setTemplates(result.templates);
      setTemplatesNotice(message);
      return true;
    } catch (error) {
      const failure = error as Error & { templates?: SavedTeamView[] };
      setTemplatesError(failure.message);
      if (Array.isArray(failure.templates)) setTemplates(failure.templates);
      return false;
    } finally {
      setTemplatesBusy(false);
    }
  };
  const exportTemplates = async (): Promise<boolean> => {
    setTemplatesError(null);
    setTemplatesNotice(null);
    try {
      const data = await api.exportTeamTemplates();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "nexon-team-templates.json";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      return true;
    } catch (error) {
      setTemplatesError(error instanceof Error ? error.message : String(error));
      return false;
    }
  };
  const importTemplates = async (file: File): Promise<boolean> => {
    setTemplatesError(null);
    setTemplatesNotice(null);
    try {
      let parsed: unknown;
      try { parsed = JSON.parse(await file.text()); } catch { parsed = null; }
      const rows = parsed && typeof parsed === "object" && Array.isArray((parsed as { templates?: unknown }).templates)
        ? (parsed as { templates: Array<{ name: string; members: TeamWorkerSpec[] }> }).templates
        : null;
      if (!rows) {
        setTemplatesError(t("teamTemplateImportError"));
        return false;
      }
      setTemplatesBusy(true);
      const result = await api.importTeamTemplates(rows);
      setTemplates(result.templates);
      setTemplatesNotice(t("teamTemplateImported", { count: result.imported }));
      return true;
    } catch (error) {
      setTemplatesError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setTemplatesBusy(false);
    }
  };

  const openNew = () => {
    setEditing(null);
    setEditorName("");
    setEditorCommand("");
    setEditorDescription("");
    setEditorMembers([blankMember()]);
    setEditorError(null);
    setTemplatesNotice(null);
  };
  const openEdit = (template: SavedTeamView) => {
    setEditing(template);
    setEditorName(template.name);
    setEditorCommand(template.command ?? "");
    setEditorDescription(template.description ?? "");
    setEditorMembers(template.members.map((member) => ({ ...member })));
    setEditorError(null);
    setTemplatesNotice(null);
  };
  const openCopyBuiltin = (template: SavedTeamView) => {
    setEditing(null);
    setEditorName(uniqueTemplateName(templateName(template, t), templates));
    setEditorCommand("");
    setEditorDescription(templateDescription(template, t));
    setEditorMembers(template.members.map((member) => ({ ...member })));
    setEditorError(null);
    setTemplatesNotice(null);
  };
  const closeEditor = () => {
    setEditing(undefined);
    setEditorName("");
    setEditorCommand("");
    setEditorDescription("");
    setEditorMembers([]);
    setEditorError(null);
  };
  const editorIsOpen = editing !== undefined;
  const addEditorMember = () => {
    setEditorMembers((current) => [...current, { ...blankMember(), label: uniqueLabel("worker", [...memberLabels, "worker"]) }]);
  };
  const saveEditor = async (): Promise<boolean> => {
    const name = editorName.trim();
    if (!name) {
      setEditorError(t("teamTemplateNameRequired"));
      return false;
    }
    if (templates.some((row) => row.id !== editing?.id && row.name.toLowerCase() === name.toLowerCase())) {
      setEditorError(t("teamTemplateNameDuplicate"));
      return false;
    }
    const command = editorCommand.trim().toLowerCase();
    if (command) {
      if (!/^[a-z0-9_-]{1,24}$/.test(command)) {
        setEditorError(t("teamTemplateCommandInvalid"));
        return false;
      }
      if (templates.some((row) => row.id !== editing?.id && row.command?.toLowerCase() === command)
        || builtinTemplates.some((row) => row.command?.toLowerCase() === command)) {
        setEditorError(t("teamTemplateCommandDuplicate"));
        return false;
      }
    }
    const description = editorDescription.trim();
    if (editorMembers.length === 0) {
      setEditorError(t("teamTemplateMembersRequired"));
      return false;
    }
    const labels = new Set<string>();
    for (const member of editorMembers) {
      if (!member.role.trim()) {
        setEditorError(t("teamErrorRoleRequired"));
        return false;
      }
      if (!/^[a-z0-9_-]{1,32}$/i.test(member.label.trim())) {
        setEditorError(t("teamErrorLabelInvalid"));
        return false;
      }
      const key = member.label.trim().toLowerCase();
      if (labels.has(key)) {
        setEditorError(t("teamTemplateLabelDuplicate", { label: member.label }));
        return false;
      }
      labels.add(key);
    }
    const members: TeamWorkerSpec[] = editorMembers.map((member) => {
      const clean: TeamWorkerSpec = {
        role: member.role.trim(),
        label: member.label.trim().toLowerCase(),
        ...(member.model ? { model: member.model.trim() } : {}),
        ...(member.provider_id ? { provider_id: member.provider_id } : {}),
        ...(member.effort ? { effort: member.effort } : {}),
        ...(member.mode ? { mode: member.mode } : {}),
        ...(member.working_dir ? { working_dir: member.working_dir.trim() } : {}),
        ...(member.worktree ? { worktree: true } : {}),
        ...(member.source_branch ? { source_branch: member.source_branch.trim() } : {}),
        ...(member.initial_task ? { initial_task: member.initial_task.trim() } : {}),
        ...(member.role_prompt ? { role_prompt: member.role_prompt.trim() } : {}),
      };
      return clean;
    });
    const next: SavedTeamView[] = editing
      ? templates.map((row) => (row.id === editing.id ? {
          ...row, name, ...(command ? { command } : { command: undefined }), ...(description ? { description } : { description: undefined }), members,
        } : row))
      : [...templates, {
          id: "", name, revision: 0, ...(command ? { command } : {}), ...(description ? { description } : {}), members,
        }]; // id "" marks a new template to the save mapper
    setEditorBusy(true);
    const ok = await persist(next, t("teamTemplateSaved"));
    setEditorBusy(false);
    if (ok) closeEditor();
    return ok;
  };

  return (
    <div className="flex flex-col gap-4" data-testid="team-settings-page">
      <Card
        title={t("cardTeamUsage")}
        actions={(
          <Button size="sm" variant="outline" data-testid="team-usage-button" onClick={() => setUsageOpen(true)}>
            {t("teamUsageButton")}
          </Button>
        )}
      >
        <Row label={t("teamUsageRow")} hint={t("teamUsageRowHint")} />
      </Card>

      <Card
        title={t("cardTeamDefaults")}
        actions={(
          <ActionButton size="sm" variant="outline" data-testid="team-settings-save" disabled={!loaded || settingsBusy} onAction={saveSettings}>
            {t("teamSave")}
          </ActionButton>
        )}
      >
        {loadError ? <p className="px-4 py-2 text-caption text-pen-pink" data-testid="team-settings-load-error">{loadError}</p> : null}
        <Row label={t("teamDefaultMode")} hint={t("teamDefaultModeHint")}>
          <Select value={settings.default_worker_mode} onValueChange={(value) => {
            setSettings((current) => ({ ...current, default_worker_mode: value as TeamDefaultWorkerMode }));
            setSettingsSaved(false);
          }}>
            <SelectTrigger compact className="w-40" aria-label={t("teamDefaultMode")} data-testid="team-default-mode">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {TEAM_DEFAULT_MODES.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {mode === "inherit" ? t("teamModeInherit") : mode === "plan" ? t("teamModePlan")
                    : mode === "confirm" ? t("teamModeConfirm") : mode === "autonomous" ? t("teamModeAutonomous") : t("teamModeFull")}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Row>
        <Row label={t("teamSoftLimit")} hint={t("teamSoftLimitHint")}>
          <Input
            type="number"
            min={1}
            max={16}
            value={String(settings.worker_soft_limit)}
            onChange={(value) => {
              setSettings((current) => ({ ...current, worker_soft_limit: Number(value) }));
              setSettingsSaved(false);
            }}
            className="w-24"
            data-testid="team-soft-limit"
          />
        </Row>
        <Row label={t("teamHardLimit")} hint={t("teamHardLimitHint")}>
          <Input
            type="number"
            min={1}
            max={32}
            value={String(settings.worker_hard_limit)}
            onChange={(value) => {
              setSettings((current) => ({ ...current, worker_hard_limit: Number(value) }));
              setSettingsSaved(false);
            }}
            className="w-24"
            data-testid="team-hard-limit"
          />
        </Row>
        <Row label={t("teamIdleRelease")} hint={t("teamIdleReleaseHint")}>
          <Input
            type="number"
            min={0}
            max={1440}
            value={String(settings.worker_idle_release_minutes)}
            onChange={(value) => {
              setSettings((current) => ({ ...current, worker_idle_release_minutes: Number(value) }));
              setSettingsSaved(false);
            }}
            className="w-24"
            data-testid="team-idle-release"
          />
        </Row>
        {settingsError ? <p className="px-4 py-2 text-caption text-pen-pink" data-testid="team-settings-error">{settingsError}</p> : null}
        {settingsSaved ? <p className="px-4 py-2 text-caption text-pen-green" data-testid="team-settings-saved">{t("teamSettingsSaved")}</p> : null}
      </Card>

      <div role="tablist" aria-label={t("cardTeamTemplates")} className="flex items-center gap-1" onKeyDown={handleTabListKeyDown}>
        <Button
          size="sm"
          variant={templateTab === "mine" ? "secondary" : "ghost"}
          role="tab"
          aria-selected={templateTab === "mine"}
          tabIndex={templateTab === "mine" ? 0 : -1}
          data-testid="team-templates-tab-mine"
          onClick={() => setTemplateTab("mine")}
        >
          {t("teamTemplatePickerMine")}
        </Button>
        <Button
          size="sm"
          variant={templateTab === "builtin" ? "secondary" : "ghost"}
          role="tab"
          aria-selected={templateTab === "builtin"}
          tabIndex={templateTab === "builtin" ? 0 : -1}
          data-testid="team-templates-tab-builtin"
          onClick={() => setTemplateTab("builtin")}
        >
          {t("teamTemplatePickerBuiltin")}
        </Button>
      </div>

      {templateTab === "builtin" ? (
      <Card title={t("cardTeamBuiltinTemplates")}>
        {builtinTemplates.length === 0 ? <Empty>{t("teamTemplatePickerEmpty")}</Empty> : builtinTemplates.map((template) => (
          <Row
            key={template.id}
            label={(
              <span className="flex flex-wrap items-center gap-2">
                <span data-testid={`team-builtin-name-${template.id}`}>{templateName(template, t)}</span>
                {template.command ? <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-caption text-tertiary">/{template.command}</span> : null}
              </span>
            )}
            hint={`${templateDescription(template, t)} · ${t("teamTemplateSummary", { count: template.members.length, roles: template.members.map((member) => member.role).join(", ") })}`}
          >
            <div className="flex shrink-0 items-center gap-2">
              <span data-testid={`team-builtin-toggle-${template.id}`}>
                <Switch
                  checked={template.enabled === true}
                  onCheckedChange={(checked) => void toggleBuiltinTemplate(template, checked)}
                  disabled={!loaded || builtinBusy}
                  ariaLabel={t("teamBuiltinEnabled")}
                />
              </span>
              <Button size="sm" variant="ghost" data-testid={`team-builtin-copy-${template.id}`} disabled={builtinBusy} onClick={() => openCopyBuiltin(template)}>
                {t("teamBuiltinCopy")}
              </Button>
            </div>
          </Row>
        ))}
      </Card>
      ) : null}

      {templateTab === "mine" ? (
      <Card
        title={t("cardTeamTemplates")}
        actions={(
          <div className="flex items-center gap-1">
            <ActionButton size="sm" variant="ghost" data-testid="team-template-export" disabled={templatesBusy || templates.length === 0} onAction={exportTemplates}>
              {t("teamTemplateExport")}
            </ActionButton>
            <Button size="sm" variant="ghost" data-testid="team-template-import" disabled={templatesBusy || importing} aria-busy={importing} onClick={() => importInput.current?.click()}>
              <span className="inline-flex items-center gap-1.5">
                {importing ? <Loader variant="spinner" size={14} label={t("teamTemplateImport")} /> : null}
                {t("teamTemplateImport")}
              </span>
            </Button>
            <input
              ref={importInput}
              type="file"
              accept="application/json,.json"
              className="hidden"
              data-testid="team-template-import-file"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (!file) return;
                setImporting(true);
                void importTemplates(file).finally(() => setImporting(false));
              }}
            />
            <Button size="sm" variant="outline" data-testid="team-template-add" disabled={templatesBusy} onClick={openNew}>
              <Plus className="size-icon-xs" aria-hidden="true" />
              {t("teamTemplateAdd")}
            </Button>
          </div>
        )}
      >
        {templatesError ? <p className="px-4 py-2 text-caption text-pen-pink" data-testid="team-templates-error">{templatesError}</p> : null}
        {templatesNotice ? <p className="px-4 py-2 text-caption text-pen-green" data-testid="team-templates-saved">{templatesNotice}</p> : null}
        {templates.length === 0 ? <Empty>{t("teamTemplatesEmpty")}</Empty> : templates.map((template) => (
          <Row
            key={template.id}
            label={(
              <span className="flex flex-wrap items-center gap-2">
                <span data-testid={`team-template-name-${template.id}`}>{template.name}</span>
                {template.command ? <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-caption text-tertiary">/{template.command}</span> : null}
              </span>
            )}
            hint={[
              t("teamTemplateSummary", { count: template.members.length, roles: template.members.map((member) => member.role).join(", ") }),
              template.command
                ? t("teamTemplateUsageCommand", { command: template.command })
                : t("teamTemplateUsageQuoted", { name: template.name }),
            ].join(" · ")}
          >
            <div className="flex items-center gap-1">
              <Button size="sm" variant="ghost" data-testid={`team-template-edit-${template.id}`} disabled={templatesBusy} onClick={() => openEdit(template)}>
                {t("teamEdit")}
              </Button>
              <ConfirmButton
                armed={armedId === template.id}
                label={t("teamTemplateDelete")}
                confirmLabel={t("teamConfirmDelete")}
                disabled={templatesBusy}
                testId={`team-template-delete-${template.id}`}
                confirmTestId={`team-template-delete-confirm-${template.id}`}
                onArm={() => setArmedId(template.id)}
                onDisarm={() => setArmedId(null)}
                onConfirm={() => {
                  setArmedId(null);
                  return persist(templates.filter((row) => row.id !== template.id), t("teamTemplateDeleted"));
                }}
              />
            </div>
          </Row>
        ))}
      </Card>
      ) : null}

      <CenterMorphModal open={usageOpen} onOpenChange={setUsageOpen}>
        <CenterMorphModalContent
          ariaLabel={t("teamUsageTitle")}
          className="w-full max-w-lg border border-border bg-card p-0 shadow-elevation-high"
        >
          <div className="flex max-h-[36rem] flex-col" data-testid="team-usage-dialog">
            <div className="shrink-0 border-b border-border px-6 py-4 pr-14">
              <h2 className="font-serif text-title">{t("teamUsageTitle")}</h2>
            </div>
            <div className="scrollbar-visible min-h-0 flex-1 space-y-3 overflow-y-auto px-6 py-4">
              {USAGE_SECTIONS.map((key) => (
                <p key={key} className="text-body leading-relaxed text-muted-foreground">{t(key)}</p>
              ))}
            </div>
          </div>
        </CenterMorphModalContent>
      </CenterMorphModal>

      <CenterMorphModal open={editorIsOpen} onOpenChange={(open) => { if (!open && !editorBusy) closeEditor(); }}>
        <CenterMorphModalContent
          ariaLabel={editing ? t("teamTemplateEditTitle") : t("teamTemplateNewTitle")}
          className="w-full max-w-2xl border border-border bg-card p-0 shadow-elevation-high"
        >
          <div className="flex max-h-[78vh] flex-col" data-testid="team-template-editor">
            <div className="border-b border-border px-5 py-3">
              <h2 className="font-serif text-title">{editing ? t("teamTemplateEditTitle") : t("teamTemplateNewTitle")}</h2>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
              <Field label={t("teamTemplateName")}>
                <Input
                  value={editorName}
                  onChange={(value) => { setEditorName(value); setEditorError(null); }}
                  placeholder={t("teamTemplateNamePlaceholder")}
                  data-testid="team-template-name"
                  disabled={editorBusy}
                />
              </Field>
              <Field label={t("teamTemplateCommand")} hint={t("teamTemplateCommandHint")}>
                <Input
                  value={editorCommand}
                  onChange={(value) => { setEditorCommand(value); setEditorError(null); }}
                  placeholder={t("teamTemplateCommandPlaceholder")}
                  data-testid="team-template-command"
                  disabled={editorBusy}
                />
              </Field>
              <Field label={t("teamTemplateDescription")}>
                <Input
                  value={editorDescription}
                  onChange={(value) => { setEditorDescription(value); setEditorError(null); }}
                  placeholder={t("teamTemplateDescriptionPlaceholder")}
                  data-testid="team-template-description"
                  disabled={editorBusy}
                />
              </Field>
              {editorMembers.map((member, index) => (
                <section key={index} className="rounded-lg border border-border bg-background/60 p-3" data-testid={`team-template-member-${index}`}>
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-caption font-medium text-muted-foreground">{t("teamMemberNumber", { n: index + 1 })}</span>
                    {editorMembers.length > 1 ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={editorBusy}
                        onClick={() => setEditorMembers((current) => current.filter((_, at) => at !== index))}
                      >
                        <Trash2 className="size-icon-xs" aria-hidden="true" />
                        {t("teamRemoveMember")}
                      </Button>
                    ) : null}
                  </div>
                  <TeamMemberFields
                    value={member}
                    onChange={(next) => {
                      setEditorMembers((current) => current.map((row, at) => (at === index ? next : row)));
                      setEditorError(null);
                    }}
                    providers={providers}
                    disabled={editorBusy}
                    testIdPrefix={`team-template-member-${index}`}
                  />
                </section>
              ))}
              <Button size="sm" variant="outline" data-testid="team-template-member-add" disabled={editorBusy || editorMembers.length >= settings.worker_hard_limit} onClick={addEditorMember}>
                <Plus className="size-icon-xs" aria-hidden="true" />
                {t("teamAddMember")}
              </Button>
              {editorError ? <p className="text-caption text-pen-pink" data-testid="team-template-editor-error">{editorError}</p> : null}
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
              <Button size="sm" variant="ghost" disabled={editorBusy} onClick={closeEditor}>{t("teamCancel")}</Button>
              <ActionButton size="sm" variant="outline" data-testid="team-template-save" disabled={editorBusy} onAction={saveEditor}>
                {t("teamTemplateSave")}
              </ActionButton>
            </div>
          </div>
        </CenterMorphModalContent>
      </CenterMorphModal>
    </div>
  );
}
