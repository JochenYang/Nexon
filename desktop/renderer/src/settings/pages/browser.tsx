"use client";

/**
 * Browser control: whether the model may drive the built-in browser at all. The switch is the
 * master one — off, the tool is not offered and a direct call is refused with the same words.
 * The permission mode still decides each action on top of it, and the browser only exists in
 * the desktop app. Clearing is here, not in the panel: it is a settings decision about the
 * built-in browser's own stored state, asked for in a place that is not the browsing surface.
 */

import { useEffect, useState } from "react";
import { Button } from "@/components/motion/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Switch } from "@/components/motion/switch";
import type { BrowserExtensionInstallResult, BrowserExtensionStatus } from "../../TitleBar";
import { Card, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

interface BrowserBridge {
  clearBrowserData?: () => Promise<{ ok: boolean; reason?: string }>;
  clipboardWriteText?: (text: string) => Promise<void>;
  browserExtensionStatus?: () => Promise<BrowserExtensionStatus | null>;
  browserExtensionInstall?: (browser: "chrome" | "edge") => Promise<BrowserExtensionInstallResult>;
  browserExtensionUninstall?: (browser: "chrome" | "edge") => Promise<{ ok: boolean; note?: string }>;
  browserExtensionOpenPage?: (browser: "chrome" | "edge") => Promise<{ ok: boolean; note?: string }>;
  browserExtensionOpenFolder?: (browser: "chrome" | "edge") => Promise<{ ok: boolean; note?: string }>;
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
  const [extension, setExtension] = useState<BrowserExtensionStatus | null>(null);
  const [extensionNote, setExtensionNote] = useState<string | null>(null);
  const [installedPath, setInstalledPath] = useState<Record<string, string>>({});
  useEffect(() => {
    let alive = true;
    const read = () => {
      void bridge()?.browserExtensionStatus?.()
        .then((data) => { if (alive && data) setExtension(data); })
        .catch(() => undefined);
    };
    read();
    const timer = window.setInterval(read, 2000);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);
  const backend = settings.browser_backend === "chrome" || settings.browser_backend === "edge" || settings.browser_backend === "auto"
    ? String(settings.browser_backend)
    : "builtin";
  const runExtension = async (action: () => Promise<{ ok: boolean; note?: string } | undefined>, browser?: "chrome" | "edge") => {
    setExtensionNote(null);
    try {
      const answer = await action();
      if (!answer?.ok) {
        setExtensionNote(t("extensionActionFailed", { reason: answer?.note ?? "" }));
        return;
      }
      if (browser && "path" in (answer as BrowserExtensionInstallResult) && (answer as BrowserExtensionInstallResult).path) {
        const result = answer as BrowserExtensionInstallResult;
        setInstalledPath((current) => ({ ...current, [browser]: String(result.path) }));
        setExtensionNote(t("extensionCopiedReady"));
      }
      const data = await bridge()?.browserExtensionStatus?.();
      if (data) setExtension(data);
    } catch (error) {
      setExtensionNote(t("extensionActionFailed", { reason: error instanceof Error ? error.message : String(error) }));
    }
  };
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
    <>
    <Card title={t("cardBrowser")}>
      <div data-testid="browser-card">
        <Row label={t("browserEnabled")} hint={t("browserEnabledHint")}>
          <Switch
            checked={settings.browser_enabled !== false}
            ariaLabel={t("browserEnabled")}
            onCheckedChange={(on) => change("browser_enabled", on)}
          />
        </Row>
        <Row label={t("browserBackend")} hint={t("browserBackendHint")}>
          <Select value={backend} onValueChange={(value) => change("browser_backend", value === "builtin" ? null : value)}>
            <SelectTrigger compact className="w-48" aria-label={t("browserBackend")} data-testid="browser-backend-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="builtin">{t("browserBackendBuiltin")}</SelectItem>
              <SelectItem value="auto">{t("browserBackendAuto")}</SelectItem>
              <SelectItem value="chrome">{t("browserBackendChrome")}</SelectItem>
              <SelectItem value="edge">{t("browserBackendEdge")}</SelectItem>
            </SelectContent>
          </Select>
        </Row>
        <Row label={t("browserClearData")} hint={t("browserClearDataHint")}>
          <Button
            size="sm"
            variant={armed ? "primary" : "outline"}
            data-testid="browser-clear-data"
            onClick={clear}
          >
            {armed ? t("browserClearConfirm") : t("browserClearData")}
          </Button>
        </Row>
        {note ? <p className="px-4 pb-3 text-caption text-tertiary" data-testid="browser-clear-note">{note}</p> : null}
      </div>
    </Card>
    <Card title={t("extensionTitle")}>
      <div data-testid="extension-card">
        {(["chrome", "edge"] as const).map((id) => {
          const row = extension?.browsers.find((item) => item.id === id);
          const path = installedPath[id] || row?.extensionPath || "";
          const browserLabel = id === "chrome" ? t("extensionChrome") : t("extensionEdge");
          const statusText = !row?.installed
            ? t("extensionBrowserMissing")
            : row.connected
              ? t("extensionConnected")
              : row.extensionInstalled
                ? t("extensionInstalledWaiting")
                : t("extensionNotInstalled");
          return (
            <div key={id} data-testid={`extension-row-${id}`} className="border-b border-border last:border-b-0 px-4 py-3">
              <div className="flex flex-wrap items-center gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-body text-foreground">{browserLabel}</p>
                  <p className="text-caption text-tertiary" data-testid={`extension-status-${id}`}>
                    {statusText}{row?.connected && row.version ? ` · v${row.version}` : ""}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {row?.installed && !row.extensionInstalled ? (
                    <Button
                      size="sm"
                      variant="primary"
                      data-testid={`extension-install-${id}`}
                      onClick={() => void runExtension(async () => bridge()?.browserExtensionInstall?.(id) ?? { ok: false, note: "desktop bridge unavailable" }, id)}
                    >
                      {t("extensionInstall")}
                    </Button>
                  ) : null}
                  {row?.extensionInstalled ? (
                    <>
                      <Button size="sm" variant="outline" data-testid={`extension-open-page-${id}`} onClick={() => void runExtension(async () => bridge()?.browserExtensionOpenPage?.(id) ?? { ok: false })}>
                        {t("extensionOpenPage")}
                      </Button>
                      <Button size="sm" variant="outline" data-testid={`extension-open-folder-${id}`} onClick={() => void runExtension(async () => bridge()?.browserExtensionOpenFolder?.(id) ?? { ok: false })}>
                        {t("extensionOpenFolder")}
                      </Button>
                      <Button size="sm" variant="outline" data-testid={`extension-copy-${id}`} onClick={() => { void bridge()?.clipboardWriteText?.(path); setExtensionNote(t("extensionCopied")); }}>
                        {t("extensionCopyPath")}
                      </Button>
                      <Button size="sm" variant="outline" data-testid={`extension-recheck-${id}`} onClick={() => void bridge()?.browserExtensionStatus?.().then((data) => { if (data) setExtension(data); })}>
                        {t("extensionRecheck")}
                      </Button>
                      <Button size="sm" variant="ghost" data-testid={`extension-uninstall-${id}`} onClick={() => void runExtension(async () => bridge()?.browserExtensionUninstall?.(id) ?? { ok: false }, id)}>
                        {t("extensionUninstall")}
                      </Button>
                    </>
                  ) : null}
                </div>
              </div>
              {row?.installed && row.extensionInstalled && !row.connected ? (
                <div className="mt-2 space-y-1 text-caption text-tertiary" data-testid={`extension-guide-${id}`}>
                  <p>{t("extensionGuide")}</p>
                  <p className="break-all font-mono text-caption text-foreground">{path}</p>
                </div>
              ) : null}
            </div>
          );
        })}
        <p className="px-4 py-3 text-caption text-tertiary">{t("extensionHint")}</p>
        {extensionNote ? <p className="px-4 pb-3 text-caption text-tertiary" data-testid="extension-note">{extensionNote}</p> : null}
      </div>
    </Card>
    </>
  );
}
