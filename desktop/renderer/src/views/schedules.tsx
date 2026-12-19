"use client";

/**
 * Scheduled tasks as a page of the main area. The sidebar's entry opens it over the thread, so the
 * conversation underneath keeps its place and comes back exactly as it was.
 */

import { X } from "lucide-react";
import { TooltipButton } from "@/components/tooltip-button";
import type { ProjectGroup } from "../api";
import { useI18n } from "../i18n";
import { SchedulesPage } from "../settings/pages/schedules";
import { useSettingsStrings } from "../settings/use-settings-strings";

export function SchedulesView({
  projects = [],
  onClose,
}: {
  projects?: ProjectGroup[];
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { t: st } = useSettingsStrings();
  return (
    <div className="mx-auto w-full max-w-4xl px-6 py-6" data-testid="schedules-view">
      <header className="mb-4 flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="font-serif text-title">{st("pageSchedules")}</h2>
          <p className="text-caption text-muted-foreground">{st("pageSchedulesLede")}</p>
        </div>
        <TooltipButton label={t("close")} variant="ghost" size="icon" data-testid="schedules-close" onClick={onClose}>
          <X className="size-icon-s" aria-hidden="true" />
        </TooltipButton>
      </header>
      <SchedulesPage projects={projects} />
    </div>
  );
}
