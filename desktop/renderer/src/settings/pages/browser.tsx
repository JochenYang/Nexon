"use client";

/**
 * Browser control: whether the model may drive the built-in browser at all. The switch is the
 * master one — off, the tool is not offered and a direct call is refused with the same words.
 * The permission mode still decides each action on top of it, and the browser only exists in
 * the desktop app. Clearing is here, not in the panel: it is a settings decision about the
 * built-in browser's own stored state, asked for in a place that is not the browsing surface.
 */

import { useState } from "react";
import { Button } from "@/components/motion/button";
import { Switch } from "@/components/motion/switch";
import { Card, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

interface BrowserBridge {
  clearBrowserData?: () => Promise<{ ok: boolean; reason?: string }>;
}

function bridge(): BrowserBridge | null {
  if (typeof window === "undefined") return null;
  const found = (window as { nexonDesktop?: BrowserBridge }).nexonDesktop;
  return found && typeof found === "object" ? found : null;
}

export function BrowserPage({ settings, change }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => void;
}) {
  const { t } = useSettingsStrings();
  const [armed, setArmed] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const clear = () => {
    if (!armed) {
      setArmed(true);
      return;
    }
    setArmed(false);
    void bridge()?.clearBrowserData?.()
      .then((answer) => {
        setNote(answer?.ok ? t("browserClearDone") : t("browserClearFailed", { reason: answer?.reason ?? "" }));
      })
      .catch((error: unknown) => {
        setNote(t("browserClearFailed", { reason: error instanceof Error ? error.message : String(error) }));
      });
  };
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
        <Row label={t("browserClearData")} hint={t("browserClearDataHint")}>
          <Button
            size="sm"
            variant="outline"
            data-testid="browser-clear-data"
            onClick={clear}
            className={armed ? "bg-destructive text-destructive-foreground hover:bg-destructive/90" : undefined}
          >
            {armed ? t("browserClearConfirm") : t("browserClearData")}
          </Button>
        </Row>
        {note ? <p className="px-4 pb-3 text-caption text-tertiary" data-testid="browser-clear-note">{note}</p> : null}
      </div>
    </Card>
  );
}
