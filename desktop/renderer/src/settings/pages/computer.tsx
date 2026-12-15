"use client";

/**
 * Computer control: whether the model may drive this computer's desktop at all. The switch is
 * the master one — off, the tool is not offered and a direct call is refused with the same
 * words. The permission mode still decides each batch on top of it.
 */

import { Switch } from "@/components/motion/switch";
import { Card, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

export function ComputerPage({ settings, change }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => void;
}) {
  const { t } = useSettingsStrings();
  return (
    <Card title={t("cardComputer")}>
      <div data-testid="computer-card">
        <Row label={t("computerEnabled")} hint={t("computerEnabledHint")}>
          <Switch
            checked={settings.computer_enabled !== false}
            ariaLabel={t("computerEnabled")}
            onCheckedChange={(on) => change("computer_enabled", on)}
          />
        </Row>
        <Row label={t("computerForegroundEnabled")} hint={t("computerForegroundEnabledHint")}>
          <Switch
            checked={settings.computer_foreground_enabled !== false}
            ariaLabel={t("computerForegroundEnabled")}
            disabled={settings.computer_enabled === false}
            onCheckedChange={(on) => change("computer_foreground_enabled", on)}
          />
        </Row>
        <p className="px-4 pb-3 text-caption text-tertiary">{t("computerPlatform")}</p>
      </div>
    </Card>
  );
}
