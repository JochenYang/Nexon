"use client";

/** Notifications: desktop notices for finished replies and background tasks, and their sound. */

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Switch } from "@/components/motion/switch";
import { Card, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

export interface NotificationsPageProps {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => Promise<unknown> | void;
}

export function NotificationsPage({ settings, change }: NotificationsPageProps) {
  const { t } = useSettingsStrings();
  return (
    <Card title={t("cardAttention")}>
      <Row label={t("notify")} hint={t("notifyHint")}>
        <Select value={String(settings.notify ?? "system")} onValueChange={(value) => change("notify", value)}>
          <SelectTrigger compact className="w-44" aria-label={t("notify")} data-testid="notify-select"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="system">{t("notifySystem")}</SelectItem>
            <SelectItem value="off">{t("notifyOff")}</SelectItem>
          </SelectContent>
        </Select>
      </Row>
      <Row label={t("notifyTasks")} hint={t("notifyTasksHint")}>
        <Switch
          checked={settings.notify_tasks !== false}
          ariaLabel={t("notifyTasks")}
          onCheckedChange={(on) => change("notify_tasks", on)}
        />
      </Row>
      <Row label={t("notifySound")} hint={t("notifySoundHint")}>
        <Switch
          checked={settings.notify_sound !== false}
          ariaLabel={t("notifySound")}
          onCheckedChange={(on) => change("notify_sound", on)}
        />
      </Row>
    </Card>
  );
}
