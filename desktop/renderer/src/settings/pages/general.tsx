"use client";

/** General, Appearance and Shortcuts: the pages whose settings are a handful of choices. */

import { useState } from "react";
import { Button } from "@/components/motion/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Switch } from "@/components/motion/switch";
import { LOCALES, LOCALE_NAMES } from "../../i18n";
import { bridge } from "../../TitleBar";
import { Card, Keys, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

export interface ChoicePageProps {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => void;
}

export function GeneralPage({ settings, change }: ChoicePageProps) {
  const { t } = useSettingsStrings();
  const [note, setNote] = useState("");
  return (
    <>
      <Card title={t("cardConversation")}>
        <Row label={t("progressUpdates")} hint={t("progressUpdatesHint")}>
          <Switch
            checked={settings.progress_updates === true}
            ariaLabel={t("progressUpdates")}
            onCheckedChange={(on) => change("progress_updates", on)}
          />
        </Row>
        <Row label={t("nextQuestion")} hint={t("nextQuestionHint")}>
          <Switch
            checked={settings.next_question === true}
            ariaLabel={t("nextQuestion")}
            onCheckedChange={(on) => change("next_question", on)}
          />
        </Row>
        {/* On unless it was turned off: a conversation that fills the context would otherwise fail
            on the provider's own wording, which this kernel does not depend on. */}
        <Row label={t("autoCompact")} hint={t("autoCompactHint")}>
          <Switch
            checked={settings.auto_compact !== false}
            ariaLabel={t("autoCompact")}
            onCheckedChange={(on) => change("auto_compact", on)}
          />
        </Row>
        {/* Off unless it was turned on: a thought is a line while the model is thinking, and the
            line stays only when the person asked to keep thoughts. */}
        <Row label={t("showThinking")} hint={t("showThinkingHint")}>
          <Switch
            checked={settings.show_thinking === true}
            ariaLabel={t("showThinking")}
            onCheckedChange={(on) => change("show_thinking", on)}
          />
        </Row>
        {/* What Enter does while a turn is running; Ctrl+Enter does the other. Steer unless the
            person chose to queue: a message read on the next call is the one that keeps a turn on
            the person's track. */}
        <Row label={t("runningSend")} hint={t("runningSendHint")}>
          <Select value={String(settings.send_while_running ?? "steer")} onValueChange={(value) => change("send_while_running", value)}>
            <SelectTrigger compact className="w-44" aria-label={t("runningSend")} data-testid="running-send-select"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="steer">{t("runningSendSteer")}</SelectItem>
              <SelectItem value="queue">{t("runningSendQueue")}</SelectItem>
            </SelectContent>
          </Select>
        </Row>
      </Card>
      <Card title={t("cardAttention")}>
        <Row label={t("notify")} hint={t("notifyHint")}>
          <Select value={String(settings.notify ?? "system")} onValueChange={(value) => change("notify", value)}>
            <SelectTrigger compact className="w-44" aria-label={t("notify")}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="system">{t("notifySystem")}</SelectItem>
              <SelectItem value="off">{t("notifyOff")}</SelectItem>
            </SelectContent>
          </Select>
        </Row>
      </Card>
      <Card title={t("cardLanguage")}>
        <Row label={t("language")} hint={t("languageHint")}>
          <Select value={String(settings.language ?? "system")} onValueChange={(value) => change("language", value)}>
            <SelectTrigger compact className="w-44" aria-label={t("language")} data-testid="language-select"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="system">{t("languageSystem")}</SelectItem>
              {LOCALES.map((code) => <SelectItem key={code} value={code}>{LOCALE_NAMES[code]}</SelectItem>)}
            </SelectContent>
          </Select>
        </Row>
      </Card>
      <Card title={t("cardUpdates")}>
        <Row label={t("checkUpdates")} hint={note || undefined}>
          <Button variant="secondary" size="sm" data-testid="check-updates" onClick={async () => {
            try {
              const answer = await bridge()?.checkUpdates?.();
              setNote(String((answer as { message?: string } | undefined)?.message ?? ""));
            } catch (failure) {
              // The check itself failed: the reason is shown, and the last note does not stay as
              // though it were this one's answer.
              setNote(failure instanceof Error ? failure.message : String(failure));
            }
          }}>{t("checkUpdates")}</Button>
        </Row>
      </Card>
    </>
  );
}

export function AppearancePage({ settings, change }: ChoicePageProps) {
  const { t } = useSettingsStrings();
  return (
    <Card title={t("cardTheme")}>
      <Row label={t("theme")} hint={t("themeHint")}>
        <Select value={String(settings.web_theme ?? "system")} onValueChange={(value) => change("web_theme", value)}>
          <SelectTrigger compact className="w-44" aria-label={t("theme")}><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="system">{t("themeSystem")}</SelectItem>
            <SelectItem value="light">{t("themeLight")}</SelectItem>
            <SelectItem value="dark">{t("themeDark")}</SelectItem>
          </SelectContent>
        </Select>
      </Row>
    </Card>
  );
}

/** What each shortcut does; the keys are the app's, shown as they are bound. */
export const SHORTCUTS: { label: string; keys: string; mac?: string }[] = [
  { label: "shortcutNew", keys: "Ctrl+N", mac: "⌘N" },
  { label: "shortcutSettings", keys: "Ctrl+,", mac: "⌘," },
  { label: "shortcutFolder", keys: "Ctrl+O", mac: "⌘O" },
  { label: "shortcutSearch", keys: "Ctrl+K", mac: "⌘K" },
  { label: "shortcutSidebar", keys: "Ctrl+B", mac: "⌘B" },
  { label: "shortcutPanels", keys: "Alt+1 … 9", mac: "⌥1 … 9" },
  { label: "shortcutSend", keys: "Enter" },
  { label: "shortcutNewLine", keys: "Shift+Enter" },
  { label: "shortcutQueue", keys: "Ctrl+Enter", mac: "⌘Enter" },
  { label: "shortcutClose", keys: "Esc" },
];

export function ShortcutsPage() {
  const { t } = useSettingsStrings();
  const mac = bridge()?.platform === "darwin";
  return (
    <Card title={t("cardShortcuts")}>
      {SHORTCUTS.map((row) => (
        <Row key={row.label} label={t(row.label)}>
          <Keys>{mac && row.mac ? row.mac : row.keys}</Keys>
        </Row>
      ))}
    </Card>
  );
}
