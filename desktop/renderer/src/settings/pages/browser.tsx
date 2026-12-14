"use client";

/**
 * Browser control: whether the model may drive the built-in browser at all. The switch is the
 * master one — off, the tool is not offered and a direct call is refused with the same words.
 * The permission mode still decides each action on top of it, and the browser only exists in
 * the desktop app.
 */

import { Switch } from "@/components/motion/switch";
import { Card, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

export function BrowserPage({ settings, change }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => void;
}) {
  const { t } = useSettingsStrings();
  return (
    <Card title={t("cardBrowser")}>
      <div data-testid="browser-card">
        <Row label={t("browserEnabled")} hint={t("browserEnabledHint")}>
          <Switch
            checked={settings.browser_enabled !== false}
            ariaLabel={t("browserEnabled")}
            onCheckedChange={(on) => change("browser_enabled", on)}
          />
        </Row>
      </div>
    </Card>
  );
}
