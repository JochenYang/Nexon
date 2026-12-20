"use client";

/**
 * One Worker's configuration rows, shared by the team creation dialog and the Team settings page:
 * role, label, provider/model, reasoning effort, permission mode, workspace (inherited, an explicit
 * folder, or a new managed worktree) and an optional first task.
 */

import { useEffect, useRef, useState } from "react";
import { Checkbox } from "@/components/motion/checkbox";
import { Input } from "@/components/motion/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Textarea } from "@/components/motion/textarea";
import type { ProviderRow, TeamPermissionMode, TeamWorkerSpec } from "@/api";
import { useSettingsStrings } from "@/settings/use-settings-strings";
import { TEAM_EFFORTS, TEAM_PERMISSION_MODES, TEAM_ROLES, defaultRolePrompt, roleLabel } from "@/lib/team-ui";
import { cn } from "@/lib/utils";

export interface TeamMemberFieldsProps {
  value: TeamWorkerSpec;
  onChange: (next: TeamWorkerSpec) => void;
  providers: readonly ProviderRow[];
  showInitialTask?: boolean;
  /** Hide the working-folder/worktree rows when editing an existing Worker in place. */
  showWorkspace?: boolean;
  /** Lets the form omit a field when the caller does not use it. */
  className?: string;
  disabled?: boolean;
  testIdPrefix?: string;
}

const FIELD_CLASS = { field: "h-8 rounded-lg bg-background", input: "text-body" } as const;

export function TeamMemberFields({
  value,
  onChange,
  providers,
  showInitialTask = true,
  showWorkspace = true,
  className,
  disabled = false,
  testIdPrefix = "team-field",
}: TeamMemberFieldsProps) {
  const { t } = useSettingsStrings();
  const change = (patch: Partial<TeamWorkerSpec>) => onChange({ ...value, ...patch });
  const isBuiltinRole = (role: string) => (TEAM_ROLES as readonly string[]).includes(role);
  const [customMode, setCustomMode] = useState(() => value.role !== "" && !isBuiltinRole(value.role));
  /** True after the person picks "custom", so typing a role name that matches a preset keeps the custom field. */
  const customLocked = useRef(value.role !== "" && !isBuiltinRole(value.role));
  useEffect(() => {
    // A template or an edited Worker loaded into the form decides the role kind; an empty role
    // keeps the custom field the person just opened.
    if (value.role !== "" && !customLocked.current) setCustomMode(!isBuiltinRole(value.role));
  }, [value.role]);
  const providerValue = value.provider_id ?? "";
  const effortValue = value.effort ?? "";
  const modeValue = value.mode ?? "";
  const modelSource = providerValue
    ? providers.find((row) => row.id === providerValue)
    : providers.find((row) => row.pinned) ?? providers[0];
  const providerModels = modelSource?.models
    ?.filter((model) => model.enabled !== false)
    .map((model) => model.id) ?? [];
  const modelOptions = value.model && !providerModels.includes(value.model)
    ? [value.model, ...providerModels]
    : providerModels;

  return (
    <div className={cn("grid grid-cols-1 gap-3 sm:grid-cols-2", className)} data-testid={`${testIdPrefix}-form`}>
      <label className="flex min-w-0 flex-col gap-1">
        <span className="text-caption text-tertiary">{t("teamFieldRole")}</span>
        <Select
          value={customMode ? "custom" : value.role}
          onValueChange={(next) => {
            if (next === "custom") {
              setCustomMode(true);
              customLocked.current = true;
              change({ role: isBuiltinRole(value.role) ? "" : value.role });
              return;
            }
            customLocked.current = false;
            setCustomMode(false);
            const priorDefault = defaultRolePrompt(value.role);
            const nextDefault = defaultRolePrompt(next);
            const keepPrompt = value.role_prompt && value.role_prompt !== priorDefault ? value.role_prompt : nextDefault;
            change({
              role: next,
              ...(value.label.trim() === "" || isBuiltinRole(value.label) ? { label: next } : {}),
              role_prompt: keepPrompt || undefined,
            });
          }}
        >
          <SelectTrigger compact className="w-full" aria-label={t("teamFieldRole")} data-testid={`${testIdPrefix}-role`}>
            <SelectValue placeholder={t("teamFieldRole")} />
          </SelectTrigger>
          <SelectContent>
            {TEAM_ROLES.map((role) => (
              <SelectItem key={role} value={role}>{roleLabel(role, t)}</SelectItem>
            ))}
            <SelectItem value="custom">{t("teamRoleCustom")}</SelectItem>
          </SelectContent>
        </Select>
      </label>
      {customMode ? (
        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-caption text-tertiary">{t("teamFieldCustomRole")}</span>
          <Input
            value={value.role}
            onChange={(next) => { customLocked.current = true; change({ role: next }); }}
            placeholder={t("teamFieldCustomRolePlaceholder")}
            disabled={disabled}
            data-testid={`${testIdPrefix}-custom-role`}
            classNames={FIELD_CLASS}
          />
        </label>
      ) : null}
      <label className="flex min-w-0 flex-col gap-1">
        <span className="text-caption text-tertiary">{t("teamFieldLabel")}</span>
        <Input
          value={value.label}
          onChange={(next) => change({ label: next })}
          placeholder={t("teamFieldLabelPlaceholder")}
          disabled={disabled}
          data-testid={`${testIdPrefix}-label`}
          classNames={FIELD_CLASS}
        />
      </label>
      <label className="flex min-w-0 flex-col gap-1">
        <span className="text-caption text-tertiary">{t("teamFieldProvider")}</span>
        <Select value={providerValue} onValueChange={(next) => change({ provider_id: next || undefined })}>
          <SelectTrigger compact className="w-full" aria-label={t("teamFieldProvider")} data-testid={`${testIdPrefix}-provider`}>
            <SelectValue placeholder={t("teamFieldProviderInherit")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="">{t("teamFieldProviderInherit")}</SelectItem>
            {providers.map((provider) => (
              <SelectItem key={provider.id} value={provider.id}>{provider.name || provider.id}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className="flex min-w-0 flex-col gap-1">
        <span className="text-caption text-tertiary">{t("teamFieldModel")}</span>
        <Select value={value.model ?? ""} onValueChange={(next) => change({ model: next || undefined })}>
          <SelectTrigger compact className="w-full" aria-label={t("teamFieldModel")} data-testid={`${testIdPrefix}-model`}>
            <SelectValue placeholder={t("teamFieldModelPlaceholder")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="">{t("teamFieldModelPlaceholder")}</SelectItem>
            {modelOptions.map((model) => <SelectItem key={model} value={model}>{model}</SelectItem>)}
          </SelectContent>
        </Select>
      </label>
      <label className="flex min-w-0 flex-col gap-1">
        <span className="text-caption text-tertiary">{t("teamFieldEffort")}</span>
        <Select value={effortValue} onValueChange={(next) => change({ effort: next || undefined })}>
          <SelectTrigger compact className="w-full" aria-label={t("teamFieldEffort")} data-testid={`${testIdPrefix}-effort`}>
            <SelectValue placeholder={t("teamEffortDefault")} />
          </SelectTrigger>
          <SelectContent>
            {TEAM_EFFORTS.map((effort) => (
              <SelectItem key={effort || "default"} value={effort}>
                {effort === "" ? t("teamEffortDefault") : effort === "off" ? t("effortOff") : effort === "minimal" ? t("effortMinimal")
                  : effort === "low" ? t("effortLow") : effort === "medium" ? t("effortMedium")
                    : effort === "high" ? t("effortHigh") : effort === "xhigh" ? t("effortXhigh") : t("effortMax")}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className="flex min-w-0 flex-col gap-1">
        <span className="text-caption text-tertiary">{t("teamFieldMode")}</span>
        <Select value={modeValue} onValueChange={(next) => change({ mode: (next || undefined) as TeamPermissionMode | undefined })}>
          <SelectTrigger compact className="w-full" aria-label={t("teamFieldMode")} data-testid={`${testIdPrefix}-mode`}>
            <SelectValue placeholder={t("teamModeInherit")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="">{t("teamModeInherit")}</SelectItem>
            {TEAM_PERMISSION_MODES.map((mode) => (
              <SelectItem key={mode} value={mode}>
                {mode === "plan" ? t("teamModePlan") : mode === "confirm" ? t("teamModeConfirm")
                  : mode === "autonomous" ? t("teamModeAutonomous") : t("teamModeFull")}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <span className="text-caption text-tertiary">{t("teamFieldModeHint")}</span>
      </label>
      {showWorkspace ? (
        <>
          <label className="flex min-w-0 flex-col gap-1">
            <span className="text-caption text-tertiary">{t("teamFieldWorkdir")}</span>
            <Input
              value={value.working_dir ?? ""}
              onChange={(next) => change({ working_dir: next.trim() || undefined })}
              placeholder={t("teamFieldWorkdirPlaceholder")}
              disabled={disabled || value.worktree === true}
              data-testid={`${testIdPrefix}-workdir`}
              classNames={FIELD_CLASS}
            />
          </label>
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-caption text-tertiary">{t("teamFieldWorkspace")}</span>
            <div className="flex flex-wrap items-center gap-3">
              <Checkbox
                checked={value.worktree === true}
                onCheckedChange={(checked) => change({ worktree: checked, ...(checked ? { working_dir: undefined } : {}) })}
                disabled={disabled}
                label={t("teamFieldWorktree")}
              />
              {value.worktree === true ? (
                <Input
                  value={value.source_branch ?? ""}
                  onChange={(next) => change({ source_branch: next.trim() || undefined })}
                  placeholder={t("teamFieldSourceBranchPlaceholder")}
                  disabled={disabled}
                  className="w-40"
                  data-testid={`${testIdPrefix}-source-branch`}
                  classNames={FIELD_CLASS}
                />
              ) : null}
            </div>
            <span className="text-caption text-tertiary">{value.worktree === true ? t("teamFieldWorktreeHint") : t("teamFieldWorkdirHint")}</span>
          </div>
        </>
      ) : null}
      {showInitialTask ? (
        <label className="flex min-w-0 flex-col gap-1 sm:col-span-2">
          <span className="text-caption text-tertiary">{t("teamFieldInitialTask")}</span>
          <Textarea
            value={value.initial_task ?? ""}
            onChange={(next) => change({ initial_task: next.trim() || undefined })}
            placeholder={t("teamFieldInitialTaskPlaceholder")}
            disabled={disabled}
            data-testid={`${testIdPrefix}-initial-task`}
            className="[&_textarea]:min-h-16 [&_textarea]:text-body"
          />
        </label>
      ) : null}
      <label className="flex min-w-0 flex-col gap-1 sm:col-span-2">
        <span className="text-caption text-tertiary">{t("teamFieldRolePrompt")}</span>
        <Textarea
          value={value.role_prompt ?? ""}
          onChange={(next) => change({ role_prompt: next || undefined })}
          placeholder={t("teamFieldRolePromptPlaceholder")}
          disabled={disabled}
          data-testid={`${testIdPrefix}-role-prompt`}
          className="[&_textarea]:min-h-20 [&_textarea]:text-body"
        />
        <span className="text-caption text-tertiary">{t("teamFieldRolePromptHint")}</span>
      </label>
    </div>
  );
}
