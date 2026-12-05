"use client";

/**
 * Usage help: what the app does in a few lines, and the keys for it. The shortcut rows are the same
 * list the settings page shows, so the two never drift.
 */

import { useI18n } from "../i18n";
import { SHORTCUTS } from "../settings/pages/general";
import { useSettingsStrings } from "../settings/use-settings-strings";
import { bridge } from "../TitleBar";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";

const BASICS = ["helpNewChat", "helpModes", "helpPanels", "helpPlan", "helpSettings"] as const;

export function HelpModal({ open, onOpenChange }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const { t: st } = useSettingsStrings();
  const mac = bridge()?.platform === "darwin";

  return (
    <CenterMorphModal open={open} onOpenChange={onOpenChange}>
      <CenterMorphModalContent
        ariaLabel={t("usageHelp")}
        className="w-full max-w-lg border border-border bg-card p-0 shadow-elevation-high"
      >
        <div className="max-h-[32rem] overflow-y-auto p-6">
          <h2 className="font-serif text-title">{t("usageHelp")}</h2>

          <h3 className="mt-4 text-caption font-medium text-muted-foreground">{t("helpBasics")}</h3>
          <ul className="mt-2 space-y-1.5">
            {BASICS.map((key) => (
              <li key={key} className="flex gap-2 text-body text-muted-foreground">
                <span aria-hidden="true" className="text-tertiary">·</span>
                <span>{t(key)}</span>
              </li>
            ))}
          </ul>

          <h3 className="mt-5 text-caption font-medium text-muted-foreground">{t("helpShortcuts")}</h3>
          <dl className="mt-2 divide-y divide-border">
            {SHORTCUTS.map((row) => (
              <div key={row.label} className="flex items-center justify-between gap-4 py-1.5">
                <dt className="text-body text-foreground">{st(row.label)}</dt>
                <dd className="rounded border border-border bg-muted px-2 py-0.5 font-mono text-caption text-muted-foreground">
                  {mac && row.mac ? row.mac : row.keys}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}
