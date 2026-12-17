"use client";

/**
 * The template picker shown after `/team `: the first row always lets the Lead assemble the team
 * automatically, then the person's own saved templates and the built-in presets that are enabled.
 * It floats above the composer like the slash panel and keeps keyboard focus in the prompt.
 */

import { UsersRound } from "lucide-react";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { Button } from "@/components/motion/button";
import type { SavedTeamView } from "@/api";
import { roleLabel, templateDescription, templateName } from "@/lib/team-ui";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { useSettingsStrings } from "@/settings/use-settings-strings";

export interface TeamTemplatePanelProps {
  userTemplates: readonly SavedTeamView[];
  builtinTemplates: readonly SavedTeamView[];
  active: number;
  onPick: (template: SavedTeamView | null) => void;
}

const ROW = "h-auto w-full items-start justify-start gap-2 rounded-lg px-2 py-1.5 text-left font-normal";

export function TeamTemplatePanel({ userTemplates, builtinTemplates, active, onPick }: TeamTemplatePanelProps) {
  const { t } = useSettingsStrings();
  const { t: uiT } = useI18n();
  const memberSummary = (template: SavedTeamView) => template.members
    .map((member) => `${roleLabel(member.role, t)}·${member.label}`)
    .join(" / ");
  const row = (template: SavedTeamView | null, index: number, builtin = false) => {
    const label = template ? templateName(template, t) : t("teamTemplatePickerAuto");
    const description = template ? templateDescription(template, t) : t("teamTemplatePickerAutoHint");
    return (
      <li key={template ? `${builtin ? "builtin" : "user"}:${template.id}` : "auto"}>
        <Button
          variant="ghost"
          data-testid={`team-template-picker-${template ? (template.command || template.id) : "auto"}`}
          data-active={index === active || undefined}
          onClick={() => onPick(template)}
          className={cn(ROW, index === active && "bg-muted")}
        >
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-1.5 text-caption font-medium text-foreground">
              <UsersRound className="size-icon-s shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="truncate">{label}</span>
              {template?.command ? (
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-caption text-tertiary">/{template.command}</span>
              ) : null}
              {builtin ? <span className="shrink-0 text-caption text-tertiary">{uiT("slashBuiltin")}</span> : null}
            </span>
            {description ? <span className="truncate text-caption text-tertiary">{description}</span> : null}
            {template ? <span className="truncate text-caption text-tertiary">{memberSummary(template)}</span> : null}
          </span>
        </Button>
      </li>
    );
  };
  let index = 0;
  const autoRow = row(null, index++);
  const userRows = userTemplates.map((template) => row(template, index++));
  const builtinRows = builtinTemplates.map((template) => row(template, index++, true));
  return (
    <AgentDisclosure open bleed className="mb-2 rounded-2xl border border-border bg-card shadow-elevation-high">
      <div className="p-2" data-testid="team-template-panel">
        <div className="flex items-center gap-2 px-2 py-1 text-caption text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{t("teamTemplatePickerTitle")}</span>
          <span className="shrink-0 text-tertiary">{t("teamTemplatePickerHint")}</span>
        </div>
        <ul>
          {autoRow}
          {userTemplates.length > 0 ? (
            <li className="px-2 pb-0.5 pt-1.5 text-caption text-tertiary" data-testid="team-template-picker-user-heading">
              {t("teamTemplatePickerMine")}
            </li>
          ) : null}
          {userRows}
          {builtinTemplates.length > 0 ? (
            <li className="px-2 pb-0.5 pt-1.5 text-caption text-tertiary" data-testid="team-template-picker-builtin-heading">
              {t("teamTemplatePickerBuiltin")}
            </li>
          ) : null}
          {builtinRows}
        </ul>
        {userTemplates.length === 0 && builtinTemplates.length === 0 ? (
          <p className="px-2 pb-1 pt-1 text-caption text-tertiary">{t("teamTemplatePickerEmpty")}</p>
        ) : null}
      </div>
    </AgentDisclosure>
  );
}
