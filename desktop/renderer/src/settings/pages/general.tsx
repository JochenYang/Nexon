"use client";

/** General, Appearance and Shortcuts: the pages whose settings are a handful of choices. */

import { useEffect, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Check } from "lucide-react";
import { Button } from "@/components/motion/button";
import {
  Combobox, ComboboxContent, ComboboxGroup, ComboboxInput, ComboboxItem, ComboboxLabel, ComboboxList, ComboboxTrigger, ComboboxValue,
} from "@/components/motion/combobox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Switch } from "@/components/motion/switch";
import { cn } from "@/lib/utils";
import { customFontFamily } from "@/lib/fonts";
import { hideUpdateSurface, showUpdateSurface } from "@/lib/update-surface";
import { useFileOpener, type FileOpenerId } from "@/lib/file-opener";
import { LOCALES, LOCALE_NAMES, useI18n } from "../../i18n";
import { bridge, type UpdateState } from "../../TitleBar";
import { ActionButton, Card, Input, Keys, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

const RETRY_PRESETS = new Set([0, 1, 2, 3, 5, 8]);

export interface ChoicePageProps {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => Promise<unknown> | void;
}

export function GeneralPage({ settings, change }: ChoicePageProps) {
  const { t } = useSettingsStrings();
  const { t: appT } = useI18n();
  const [fileOpener, setFileOpener] = useFileOpener();
  const savedCustomApp = typeof settings.file_opener_custom_app === "string" ? settings.file_opener_custom_app : "";
  const customAppName = (() => {
    const base = savedCustomApp.split(/[\\/]+/).filter(Boolean).at(-1) ?? "";
    return base.replace(/\.(exe|app)$/i, "");
  })();
  const chooseCustomApp = async () => {
    const pick = bridge()?.pickApplication;
    if (!pick) return;
    const picked = await pick();
    if (!picked) return;
    const reason = await change("file_opener_custom_app", picked);
    if (!reason) setFileOpener("custom");
  };
  const resetCustomApp = async () => {
    const reason = await change("file_opener_custom_app", null);
    if (!reason) setFileOpener("system");
  };
  const savedBudget = typeof settings.token_budget === "number" ? settings.token_budget : null;
  const [budgetText, setBudgetText] = useState(() => (savedBudget !== null ? String(savedBudget) : ""));
  const [budgetError, setBudgetError] = useState(false);
  useEffect(() => {
    setBudgetText(savedBudget !== null ? String(savedBudget) : "");
    setBudgetError(false);
  }, [savedBudget]);
  const commitBudget = () => {
    const trimmed = budgetText.trim();
    if (trimmed === "") {
      setBudgetError(false);
      if (savedBudget !== null) void change("token_budget", null);
      return;
    }
    const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1_000_000_000) {
      setBudgetError(true);
      return;
    }
    setBudgetError(false);
    if (parsed !== savedBudget) void change("token_budget", parsed);
  };
  // The model that writes a compaction summary; empty follows the conversation's own model.
  const savedCompactModel = typeof settings.compact_model === "string" ? settings.compact_model : "";
  const [compactModelText, setCompactModelText] = useState(savedCompactModel);
  useEffect(() => { setCompactModelText(savedCompactModel); }, [savedCompactModel]);
  const commitCompactModel = () => {
    const trimmed = compactModelText.trim();
    if (trimmed === savedCompactModel) return;
    void change("compact_model", trimmed === "" ? null : trimmed);
  };
  const savedRetries = typeof settings.model_max_retries === "number" ? settings.model_max_retries : null;
  const [customRetriesMode, setCustomRetriesMode] = useState(
    () => savedRetries !== null && !RETRY_PRESETS.has(savedRetries),
  );
  const [customRetriesText, setCustomRetriesText] = useState(
    () => (savedRetries !== null ? String(savedRetries) : "3"),
  );
  useEffect(() => {
    if (savedRetries !== null && !RETRY_PRESETS.has(savedRetries)) {
      setCustomRetriesMode(true);
      setCustomRetriesText(String(savedRetries));
    }
  }, [savedRetries]);
  const isCustomRetries = customRetriesMode || (savedRetries !== null && !RETRY_PRESETS.has(savedRetries));
  const selectRetriesValue = isCustomRetries ? "custom" : savedRetries !== null ? String(savedRetries) : "auto";
  const parsedCustomRetries = /^\d+$/.test(customRetriesText.trim()) ? Number(customRetriesText.trim()) : NaN;
  const customRetriesBad = customRetriesText.trim() !== ""
    && (!Number.isInteger(parsedCustomRetries) || parsedCustomRetries < 0 || parsedCustomRetries > 999);
  const commitCustomRetries = () => {
    const trimmed = customRetriesText.trim();
    if (trimmed === "") {
      setCustomRetriesText(savedRetries !== null ? String(savedRetries) : "3");
      return;
    }
    if (!Number.isInteger(parsedCustomRetries) || parsedCustomRetries < 0 || parsedCustomRetries > 999) return;
    if (parsedCustomRetries !== savedRetries) void change("model_max_retries", parsedCustomRetries);
  };
  return (
    <>
      <Card title={t("cardConversation")}>
        <Row label={t("defaultMode")} hint={t("defaultModeHint")}>
          <Select
            value={typeof settings.default_mode === "string" ? settings.default_mode : "confirm"}
            onValueChange={(value) => change("default_mode", value)}
          >
            <SelectTrigger compact className="w-44" data-testid="default-mode" aria-label={t("defaultMode")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(["plan", "confirm", "autonomous", "full"] as const).map((mode) => (
                <SelectItem key={mode} value={mode} label={appT({ plan: "modePlan", confirm: "modeConfirm", autonomous: "modeAutonomous", full: "modeFull" }[mode])}>
                  {appT({ plan: "modePlan", confirm: "modeConfirm", autonomous: "modeAutonomous", full: "modeFull" }[mode])}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Row>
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
            onCheckedChange={(on) => {
              // Both helpers ask the model what comes next, so they never run together: turning
              // either on turns the other off, one save after the other so a refusal stops here.
              void (async () => {
                if (on && settings.prompt_prediction === true) await change("prompt_prediction", false);
                await change("next_question", on);
              })();
            }}
          />
        </Row>
        <Row label={t("promptPrediction")} hint={t("promptPredictionHint")}>
          <Switch
            checked={settings.prompt_prediction === true}
            ariaLabel={t("promptPrediction")}
            onCheckedChange={(on) => {
              void (async () => {
                if (on && settings.next_question === true) await change("next_question", false);
                await change("prompt_prediction", on);
              })();
            }}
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
        <Row label={t("autoCompactThreshold")} hint={t("autoCompactThresholdHint")}>
          <Select
            value={typeof settings.auto_compact_threshold === "number" ? String(settings.auto_compact_threshold) : "85"}
            disabled={settings.auto_compact === false}
            onValueChange={(value) => change("auto_compact_threshold", Number(value))}
          >
            <SelectTrigger compact className="w-44" aria-label={t("autoCompactThreshold")} data-testid="auto-compact-threshold-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="80">80%</SelectItem>
              <SelectItem value="85">{t("autoCompactThresholdDefault")}</SelectItem>
              <SelectItem value="90">90%</SelectItem>
              <SelectItem value="95">95%</SelectItem>
            </SelectContent>
          </Select>
        </Row>
        <Row label={t("compactModel")} hint={t("compactModelHint")}>
          <div className="flex items-center gap-2">
            <Input
              value={compactModelText}
              onChange={setCompactModelText}
              onBlur={commitCompactModel}
              onKeyDown={(event) => { if (event.key === "Enter") commitCompactModel(); }}
              className="w-72"
              aria-label={t("compactModel")}
              placeholder={t("compactModelFollow")}
              data-testid="compact-model-input"
            />
            {savedCompactModel !== "" ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="compact-model-reset"
                onClick={() => { setCompactModelText(""); void change("compact_model", null); }}
              >
                {t("settingResetDefault")}
              </Button>
            ) : null}
          </div>
        </Row>
        <Row label={t("tokenBudget")} hint={t("tokenBudgetHint")} error={budgetError ? t("tokenBudgetInvalid") : undefined}>
          <div className="flex items-center gap-2">
            <Input
              value={budgetText}
              onChange={(next) => { setBudgetText(next); if (budgetError) setBudgetError(false); }}
              onBlur={commitBudget}
              onKeyDown={(event) => {
                if (event.key === "Enter") commitBudget();
                else if (event.key === "Escape") {
                  setBudgetText(savedBudget !== null ? String(savedBudget) : "");
                  setBudgetError(false);
                }
              }}
              className="w-36"
              inputMode="numeric"
              aria-label={t("tokenBudget")}
              aria-invalid={budgetError || undefined}
              error={budgetError}
              placeholder={t("tokenBudgetUnlimited")}
              data-testid="token-budget-input"
            />
            {savedBudget !== null ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="token-budget-reset"
                onClick={() => { setBudgetText(""); setBudgetError(false); void change("token_budget", null); }}
              >
                {t("settingResetDefault")}
              </Button>
            ) : null}
          </div>
        </Row>
        <Row label={t("modelMaxRetries")} hint={t("modelMaxRetriesHint")} error={customRetriesBad ? t("settingValueInvalid") : undefined}>
          <div className="flex items-center gap-2">
            <Select
              value={selectRetriesValue}
              onValueChange={(value) => {
                if (value === "custom") {
                  setCustomRetriesMode(true);
                  setCustomRetriesText(savedRetries !== null ? String(savedRetries) : "3");
                  return;
                }
                setCustomRetriesMode(false);
                void change("model_max_retries", value === "auto" ? null : Number(value));
              }}
            >
              <SelectTrigger compact className="w-52" aria-label={t("modelMaxRetries")} data-testid="model-max-retries-select">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">{t("modelMaxRetriesAuto")}</SelectItem>
                <SelectItem value="0">{t("modelMaxRetriesNone")}</SelectItem>
                <SelectItem value="1">{t("modelMaxRetriesCount", { count: 1 })}</SelectItem>
                <SelectItem value="2">{t("modelMaxRetriesCount", { count: 2 })}</SelectItem>
                <SelectItem value="3">{t("modelMaxRetriesCount", { count: 3 })}</SelectItem>
                <SelectItem value="5">{t("modelMaxRetriesCount", { count: 5 })}</SelectItem>
                <SelectItem value="8">{t("modelMaxRetriesCount", { count: 8 })}</SelectItem>
                <SelectItem value="custom">{t("modelMaxRetriesCustom")}</SelectItem>
              </SelectContent>
            </Select>
            {isCustomRetries ? (
              <Input
                value={customRetriesText}
                onChange={setCustomRetriesText}
                onBlur={commitCustomRetries}
                onKeyDown={(event) => {
                  if (event.key === "Enter") commitCustomRetries();
                  else if (event.key === "Escape") {
                    event.stopPropagation();
                    setCustomRetriesText(savedRetries !== null ? String(savedRetries) : "3");
                  }
                }}
                inputMode="numeric"
                placeholder="0–999"
                error={customRetriesBad}
                aria-label={t("modelMaxRetriesCustom")}
                data-testid="model-max-retries-custom"
                className="w-20"
                classNames={{ input: "text-center font-mono text-caption" }}
              />
            ) : null}
          </div>
        </Row>
        <Row label={t("modelRetryBudget")} hint={t("modelRetryBudgetHint")}>
          <Select
            value={typeof settings.model_retry_budget_s === "number" ? String(settings.model_retry_budget_s) : "auto"}
            onValueChange={(value) => change("model_retry_budget_s", value === "auto" ? null : Number(value))}
          >
            <SelectTrigger compact className="w-44" aria-label={t("modelRetryBudget")} data-testid="model-retry-budget-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">{t("modelRetryBudgetAuto")}</SelectItem>
              <SelectItem value="60">{t("modelRetryBudgetMinutes", { minutes: 1 })}</SelectItem>
              <SelectItem value="300">{t("modelRetryBudgetMinutes", { minutes: 5 })}</SelectItem>
              <SelectItem value="900">{t("modelRetryBudgetMinutes", { minutes: 15 })}</SelectItem>
              <SelectItem value="1800">{t("modelRetryBudgetMinutes", { minutes: 30 })}</SelectItem>
              <SelectItem value="3600">{t("modelRetryBudgetMinutes", { minutes: 60 })}</SelectItem>
              <SelectItem value="0">{t("modelRetryBudgetUnlimited")}</SelectItem>
            </SelectContent>
          </Select>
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
      <Card title={t("cardFiles")}>
        <Row label={t("fileOpener")} hint={t("fileOpenerHint")}>
          <Select
            value={fileOpener}
            onValueChange={(value) => {
              if (value === "custom") { void chooseCustomApp(); return; }
              setFileOpener(value as FileOpenerId);
            }}
          >
            <SelectTrigger compact className="w-48" aria-label={t("fileOpener")} data-testid="file-opener-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="system">{t("fileOpenerSystem")}</SelectItem>
              <SelectItem value="explorer">{t("fileOpenerExplorer")}</SelectItem>
              <SelectItem value="code">VS Code</SelectItem>
              <SelectItem value="cursor">Cursor</SelectItem>
              <SelectItem value="windsurf">Windsurf</SelectItem>
              <SelectItem value="zed">Zed</SelectItem>
              <SelectItem value="custom">{t("fileOpenerCustom")}</SelectItem>
            </SelectContent>
          </Select>
        </Row>
        {fileOpener === "custom" ? (
          <Row label={t("fileOpenerCustomApp")} hint={customAppName || t("fileOpenerCustomNone")}>
            <div className="flex items-center gap-1.5">
              <Button type="button" size="sm" variant="outline" data-testid="file-opener-custom-pick" onClick={() => { void chooseCustomApp(); }}>
                {t("fileOpenerCustomChange")}
              </Button>
              <Button type="button" size="sm" variant="ghost" data-testid="file-opener-custom-reset" onClick={() => { void resetCustomApp(); }}>
                {t("fileOpenerCustomReset")}
              </Button>
            </div>
          </Row>
        ) : null}
      </Card>
      {bridge() ? (
        <Card title={t("cardWindow")}>
          <Row label={t("closeAction")} hint={t("closeActionHint")}>
            <Select
              value={settings.close_action === "minimize" || settings.close_action === "quit" ? settings.close_action : "ask"}
              onValueChange={(value) => change("close_action", value)}
            >
              <SelectTrigger compact className="w-44" aria-label={t("closeAction")} data-testid="close-action-select">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="ask">{t("closeActionAsk")}</SelectItem>
                <SelectItem value="minimize">{t("closeActionMinimize")}</SelectItem>
                <SelectItem value="quit">{t("closeActionQuit")}</SelectItem>
              </SelectContent>
            </Select>
          </Row>
        </Card>
      ) : null}
    </>
  );
}

/** Update channel, source, automatic-check status and the manual update check, on their own page. */
export function UpdatesPage({ settings, change }: ChoicePageProps) {
  const { t } = useSettingsStrings();
  const { locale } = useI18n();
  const [state, setState] = useState<UpdateState | null>(null);

  useEffect(() => {
    let alive = true;
    const shell = bridge();
    // This page shows the same ready state and its own install button as the top toast does.
    showUpdateSurface();
    shell?.getUpdateState?.().then((next) => { if (alive) setState(next); }).catch(() => {});
    const off = shell?.onUpdateState?.((next) => { if (alive) setState(next); });
    return () => {
      alive = false;
      hideUpdateSurface();
      off?.();
    };
  }, []);

  const sourceLabel = state?.source === "mirror"
    ? t("updateSourceMirror")
    : state?.source === "github"
      ? t("updateSourceGithub")
      : state?.source === "custom"
        ? t("updateSourceCustom")
        : "—";
  const checkedLabel = state?.checkedAt
    ? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(state.checkedAt))
    : t("updateNeverChecked");
  const status = state?.status;
  const statusText = status === "checking"
    ? t("updateChecking")
    : status === "current"
      ? t("updateCurrent")
      : status === "available"
        ? t("updateAvailable", { version: String(state?.version ?? "") })
        : status === "downloading"
          ? t("updateDownloading", { version: String(state?.version ?? ""), percent: state?.percent ?? 0 })
          : status === "downloaded"
            ? t("updateDownloadedReady", { version: String(state?.version ?? "") })
            : status === "error" || status === "dev"
              ? String(state?.message || t("updateError"))
              : t("updateIdle");
  const busy = status === "checking" || status === "downloading";

  return (
    <Card title={t("cardUpdates")}>
      <Row label={t("updateCurrentVersion")}>
        <span data-testid="update-current-version" className="text-body text-foreground">
          {state?.currentVersion ? `v${state.currentVersion}` : "—"}
        </span>
      </Row>
      <Row label={t("updateChannel")} hint={t("updateChannelHint")}>
        <Select value={String(settings.update_channel ?? "stable")} onValueChange={(value) => change("update_channel", value)}>
          <SelectTrigger compact className="w-44" aria-label={t("updateChannel")} data-testid="update-channel"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="stable">{t("updateChannelStable")}</SelectItem>
            <SelectItem value="beta">{t("updateChannelBeta")}</SelectItem>
          </SelectContent>
        </Select>
      </Row>
      <Row label={t("updateSource")}>
        <span data-testid="update-source" className="text-body text-foreground">{sourceLabel}</span>
      </Row>
      <Row label={t("updateStatus")} hint={status === "error" || status === "downloading" ? undefined : statusText}>
        <div className="flex items-center gap-2">
          {status === "downloaded" ? (
            <ActionButton
              variant="primary"
              size="sm"
              data-testid="install-update"
              loadingText={t("updateDownloading", { version: String(state?.version ?? ""), percent: state?.percent ?? 0 })}
              onAction={async () => {
                const shell = bridge();
                if (!shell?.installUpdate) return false;
                await shell.installUpdate();
                return true;
              }}
            >
              {t("updateInstallNow")}
            </ActionButton>
          ) : null}
          <ActionButton variant="secondary" size="sm" data-testid="check-updates" disabled={busy} loadingText={t("updateChecking")} onAction={async () => {
            if (status !== "downloaded") {
              setState((current) => ({ ...(current ?? {}), status: "checking", message: null }));
            }
            try {
              const answer = await bridge()?.checkUpdates?.();
              if (answer) setState(answer);
              return answer ? answer.status !== "error" : false;
            } catch (failure) {
              // The check itself failed: the reason is shown, and the last state does not stay as
              // though it were this one's answer.
              setState((current) => ({ ...(current ?? {}), status: "error", message: failure instanceof Error ? failure.message : String(failure) }));
              return false;
            }
          }}>{t("checkUpdates")}</ActionButton>
        </div>
      </Row>
      {status === "downloading" ? (
        <div className="space-y-1.5 px-4 py-3" data-testid="update-progress">
          <div className="flex items-center justify-between text-caption tabular-nums text-muted-foreground">
            <span>{statusText}</span>
            <span>{Math.max(0, Math.min(100, state?.percent ?? 0))}%</span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-sidebar">
            <div
              className="h-full rounded-full bg-pen-blue transition-[width] duration-150"
              style={{ width: `${Math.max(2, Math.min(100, state?.percent ?? 0))}%` }}
            />
          </div>
        </div>
      ) : null}
      {status === "error" ? (
        <p className="px-4 py-2.5 text-caption text-pen-pink" data-testid="update-error">
          {statusText}
        </p>
      ) : null}
      <Row label={t("updateLastChecked")}>
        <span data-testid="update-last-checked" className="text-body text-foreground">{checkedLabel}</span>
      </Row>
    </Card>
  );
}

/** Developer options, shown on the Advanced page under Data and advanced. */
export function DeveloperCard({ settings, change }: ChoicePageProps) {
  const { t } = useSettingsStrings();
  return (
    <Card title={t("cardDeveloper")}>
      <Row label={t("developerMode")} hint={t("developerModeHint")}>
        <Switch
          checked={settings.developer_mode === true}
          ariaLabel={t("developerMode")}
          onCheckedChange={(on) => change("developer_mode", on)}
        />
      </Row>
      <Row label={t("openDevtools")} hint={t("openDevtoolsHint")}>
        <Button
          variant="secondary"
          size="sm"
          data-testid="open-devtools"
          disabled={settings.developer_mode !== true}
          onClick={() => void bridge()?.pageCommand?.("devtools")}
        >
          {t("openDevtools")}
        </Button>
      </Row>
    </Card>
  );
}

/** The built-in palettes, each shown as a light half and a dark half in its swatch. */
const PALETTES: {
  id: string;
  label: "paletteWarm" | "paletteFrost" | "paletteMoss" | "paletteDusk";
  light: { bg: string; side: string; accent: string };
  dark: { bg: string; side: string; accent: string };
}[] = [
  { id: "warm", label: "paletteWarm", light: { bg: "#fbfaf5", side: "#f6f3ea", accent: "#ffe24a" }, dark: { bg: "#16181c", side: "#191c21", accent: "#ffe24a" } },
  { id: "frost", label: "paletteFrost", light: { bg: "#f7f9fc", side: "#eef3fa", accent: "#9fd4ff" }, dark: { bg: "#0f151d", side: "#111923", accent: "#9fd4ff" } },
  { id: "moss", label: "paletteMoss", light: { bg: "#f4f8f3", side: "#e9f2e8", accent: "#c8e6a3" }, dark: { bg: "#101711", side: "#121b13", accent: "#c8e6a3" } },
  { id: "dusk", label: "paletteDusk", light: { bg: "#faf7fb", side: "#f3ecf6", accent: "#e7c6f2" }, dark: { bg: "#15111c", side: "#181320", accent: "#e7c6f2" } },
];

/** One picker for a font setting: built-in choices first, then the families installed on this machine. */
function FontCombobox({ value, onChange, label, placeholder, options, systemFonts, testId }: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  /** Shown when the saved value names nothing offered. */
  placeholder: string;
  options: { value: string; label: string }[];
  systemFonts: string[];
  testId: string;
}) {
  const { t } = useSettingsStrings();
  // A saved family that is no longer installed stays listed, so the choice is visible and can be changed.
  const current = customFontFamily(value);
  const families = current && !systemFonts.includes(current) ? [current, ...systemFonts] : systemFonts;
  return (
    <div data-testid={testId} className="w-56">
      <Combobox value={value} onValueChange={onChange} className="w-full">
        <ComboboxTrigger className="h-8 min-w-0 rounded-lg px-2 text-body">
          <ComboboxValue placeholder={placeholder} />
        </ComboboxTrigger>
        <ComboboxContent side="bottom" align="end" className="w-64">
          <div className="p-2 pb-0">
            <ComboboxInput
              aria-label={label}
              placeholder={t("fontSearch")}
              className="h-8 text-body"
              wrapperClassName="min-w-0 rounded-lg border border-border bg-background px-2"
            />
          </div>
          <ComboboxList ariaLabel={label}>
            <ComboboxGroup>
              <ComboboxLabel>{t("codeFontBuiltIn")}</ComboboxLabel>
              {options.map((row) => (
                <ComboboxItem key={row.value} value={row.value} textValue={row.label}>{row.label}</ComboboxItem>
              ))}
            </ComboboxGroup>
            {families.length > 0 ? (
              <ComboboxGroup>
                <ComboboxLabel>{t("codeFontInstalled")}</ComboboxLabel>
                {families.map((family) => (
                  <ComboboxItem key={family} value={`font:${family}`} textValue={family}>{family}</ComboboxItem>
                ))}
              </ComboboxGroup>
            ) : null}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
    </div>
  );
}

export function AppearancePage({ settings, change }: ChoicePageProps) {
  const { t } = useSettingsStrings();
  const [fonts, setFonts] = useState<string[]>([]);
  useEffect(() => {
    let alive = true;
    void bridge()?.listFonts?.()
      .then((rows) => {
        if (alive && Array.isArray(rows)) setFonts(rows.filter((row): row is string => typeof row === "string" && row.length > 0));
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, []);
  const palette = typeof settings.theme_preset === "string" && PALETTES.some((row) => row.id === settings.theme_preset)
    ? String(settings.theme_preset)
    : "warm";
  return (
    <>
      <Card title={t("cardTheme")}>
        <Row label={t("theme")} hint={t("themeHint")}>
          <Select instantCommit value={String(settings.web_theme ?? "system")} onValueChange={(value) => change("web_theme", value)}>
            <SelectTrigger compact className="w-44" aria-label={t("theme")}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="system">{t("themeSystem")}</SelectItem>
              <SelectItem value="light">{t("themeLight")}</SelectItem>
              <SelectItem value="dark">{t("themeDark")}</SelectItem>
            </SelectContent>
          </Select>
        </Row>
        <Row label={t("fontSize")} hint={t("fontSizeHint")}>
          <Select value={String(settings.font_scale ?? "default")} onValueChange={(value) => change("font_scale", value)}>
            <SelectTrigger compact className="w-44" aria-label={t("fontSize")} data-testid="font-scale-select"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="small">{t("fontSizeSmall")}</SelectItem>
              <SelectItem value="default">{t("fontSizeDefault")}</SelectItem>
              <SelectItem value="large">{t("fontSizeLarge")}</SelectItem>
            </SelectContent>
          </Select>
        </Row>
      </Card>

      <Card title={t("cardPalette")}>
        <div className="grid grid-cols-2 gap-2 p-4 sm:grid-cols-4" role="group" aria-label={t("cardPalette")}>
          {PALETTES.map((row) => {
            const selected = palette === row.id;
            return (
              <Button
                key={row.id}
                variant="outline"
                size="sm"
                // A palette card is large and clicked once: a gentle 1.5% press that settles in
                // 80 ms reads as feedback, while the shared spring made the click feel late.
                pressScale={0.985}
                transition={{ duration: 0.08 }}
                data-testid={`palette-${row.id}`}
                aria-pressed={selected}
                className={cn("h-auto w-full flex-col items-stretch gap-2 rounded-lg px-2 py-2 font-normal", selected && "border-foreground")}
                onClick={() => change("theme_preset", row.id)}
              >
                <span className="flex h-10 flex-col overflow-hidden rounded-md border border-border" aria-hidden="true">
                  <span className="flex h-1/2">
                    <span className="flex-1" style={{ background: row.light.bg }} />
                    <span className="w-4" style={{ background: row.light.side }} />
                    <span className="w-3" style={{ background: row.light.accent }} />
                  </span>
                  <span className="flex h-1/2">
                    <span className="flex-1" style={{ background: row.dark.bg }} />
                    <span className="w-4" style={{ background: row.dark.side }} />
                    <span className="w-3" style={{ background: row.dark.accent }} />
                  </span>
                </span>
                <span className="flex items-center justify-between gap-1 text-caption">
                  <span className="truncate">{t(row.label)}</span>
                  {selected ? <Check className="size-icon-xs shrink-0" aria-hidden="true" /> : null}
                </span>
              </Button>
            );
          })}
        </div>
        <p className="px-4 pb-3 text-caption text-tertiary">{t("paletteHint")}</p>
      </Card>

      <Card title={t("cardConversationLayout")}>
        <Row label={t("messageWidth")} hint={t("messageWidthHint")}>
          <Select value={String(settings.message_width ?? "standard")} onValueChange={(value) => change("message_width", value)}>
            <SelectTrigger compact className="w-44" aria-label={t("messageWidth")} data-testid="message-width-select"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="narrow">{t("messageWidthNarrow")}</SelectItem>
              <SelectItem value="standard">{t("messageWidthStandard")}</SelectItem>
              <SelectItem value="wide">{t("messageWidthWide")}</SelectItem>
            </SelectContent>
          </Select>
        </Row>
        <Row label={t("messageLineHeight")} hint={t("messageLineHeightHint")}>
          <Select value={String(settings.message_line_height ?? "default")} onValueChange={(value) => change("message_line_height", value)}>
            <SelectTrigger compact className="w-44" aria-label={t("messageLineHeight")} data-testid="message-line-height-select"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="compact">{t("messageLineHeightCompact")}</SelectItem>
              <SelectItem value="default">{t("messageLineHeightDefault")}</SelectItem>
              <SelectItem value="relaxed">{t("messageLineHeightRelaxed")}</SelectItem>
            </SelectContent>
          </Select>
        </Row>
      </Card>

      <Card title={t("cardCode")}>
        <Row label={t("codeFont")} hint={t("codeFontHint")}>
          <FontCombobox
            value={String(settings.code_font ?? "system")}
            onChange={(value) => change("code_font", value)}
            label={t("codeFont")}
            placeholder={t("codeFontSystem")}
            options={[
              { value: "system", label: t("codeFontSystem") },
              { value: "cascadia", label: t("codeFontCascadia") },
              { value: "jetbrains", label: t("codeFontJetBrains") },
            ]}
            systemFonts={fonts}
            testId="code-font-select"
          />
        </Row>
        <Row label={t("codeFontSize")} hint={t("codeFontSizeHint")}>
          <Select value={String(settings.code_font_size ?? "default")} onValueChange={(value) => change("code_font_size", value)}>
            <SelectTrigger compact className="w-44" aria-label={t("codeFontSize")} data-testid="code-font-size-select"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="small">{t("fontSizeSmall")}</SelectItem>
              <SelectItem value="default">{t("fontSizeDefault")}</SelectItem>
              <SelectItem value="large">{t("fontSizeLarge")}</SelectItem>
            </SelectContent>
          </Select>
        </Row>
        <Row label={t("terminalFont")} hint={t("terminalFontHint")}>
          <FontCombobox
            value={String(settings.terminal_font ?? "jetbrains")}
            onChange={(value) => change("terminal_font", value)}
            label={t("terminalFont")}
            placeholder={t("codeFontJetBrains")}
            options={[
              { value: "jetbrains", label: t("codeFontJetBrains") },
              { value: "cascadia", label: t("codeFontCascadia") },
              { value: "system", label: t("codeFontSystem") },
              { value: "code", label: t("terminalFontCode") },
            ]}
            systemFonts={fonts}
            testId="terminal-font-select"
          />
        </Row>
      </Card>

      <Card title={t("cardMotionLayout")}>
        <Row label={t("reduceMotion")} hint={t("reduceMotionHint")}>
          <Select value={String(settings.reduce_motion ?? "system")} onValueChange={(value) => change("reduce_motion", value)}>
            <SelectTrigger compact className="w-48" aria-label={t("reduceMotion")} data-testid="reduce-motion-select"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="system">{t("themeSystem")}</SelectItem>
              <SelectItem value="always">{t("reduceMotionAlways")}</SelectItem>
            </SelectContent>
          </Select>
        </Row>
        <Row label={t("density")} hint={t("densityHint")}>
          <Select value={String(settings.density ?? "comfortable")} onValueChange={(value) => change("density", value)}>
            <SelectTrigger compact className="w-44" aria-label={t("density")} data-testid="density-select"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="compact">{t("densityCompact")}</SelectItem>
              <SelectItem value="comfortable">{t("densityComfortable")}</SelectItem>
              <SelectItem value="spacious">{t("densitySpacious")}</SelectItem>
            </SelectContent>
          </Select>
        </Row>
      </Card>
    </>
  );
}

/** What each shortcut does; the keys are the app's defaults, shown as they are bound. */
export const SHORTCUTS: { action: string; label: string; keys: string; mac?: string }[] = [
  { action: "new", label: "shortcutNew", keys: "Ctrl+N", mac: "⌘N" },
  { action: "settings", label: "shortcutSettings", keys: "Ctrl+,", mac: "⌘," },
  { action: "folder", label: "shortcutFolder", keys: "Ctrl+O", mac: "⌘O" },
  { action: "find", label: "shortcutSearch", keys: "Ctrl+K", mac: "⌘K" },
  { action: "sidebar", label: "shortcutSidebar", keys: "Ctrl+B", mac: "⌘B" },
  { action: "panel", label: "shortcutPanelToggle", keys: "Ctrl+Shift+B", mac: "⌘⇧B" },
];
const KEY_DEFAULTS = Object.fromEntries(SHORTCUTS.map((row) => [row.action,
  `CmdOrCtrl+${row.keys.slice("Ctrl+".length)}`])) as Record<string, string>;
const FIXED_SHORTCUTS = [
  { label: "shortcutPanels", keys: "Alt+1 … 9", mac: "⌥1 … 9" },
  { label: "shortcutBrowser", keys: "Alt+0", mac: "⌥0" },
  { label: "shortcutSend", keys: "Enter" },
  { label: "shortcutNewLine", keys: "Shift+Enter" },
  { label: "shortcutQueue", keys: "Ctrl+Enter", mac: "⌘Enter" },
  { label: "shortcutClose", keys: "Esc" },
];

/** How a saved accelerator reads on this machine. */
function acceleratorText(value: string, mac: boolean): string {
  return mac
    ? value.replace(/CmdOrCtrl|CommandOrControl/g, "⌘").replace(/Alt|Option/g, "⌥").replace(/Shift/g, "⇧").replace(/\+/g, "")
    : value.replace(/CmdOrCtrl|CommandOrControl/g, "Ctrl");
}

/** The accelerator a key press means, or null for a bare key or a modifier alone. */
function acceleratorFrom(event: ReactKeyboardEvent, mac: boolean): string | null {
  if (["Control", "Meta", "Alt", "Shift"].includes(event.key)) return null;
  const modifiers: string[] = [];
  if (event.ctrlKey || event.metaKey) modifiers.push(mac ? "Command" : "Ctrl");
  if (event.altKey) modifiers.push(mac ? "Option" : "Alt");
  if (event.shiftKey) modifiers.push("Shift");
  if (modifiers.length === 0) return null;
  const named: Record<string, string> = {
    " ": "Space", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
    Escape: "Esc", Enter: "Enter", Backspace: "Backspace", Delete: "Delete", Tab: "Tab",
    ",": ",", ".": ".", "/": "/", ";": ";", "'": "'", "[": "[", "]": "]", "\\": "\\", "-": "-", "=": "=", "`": "`",
  };
  const key = named[event.key] ?? (event.key.length === 1 ? event.key.toUpperCase() : event.key);
  return [...modifiers, key].join("+");
}

export function ShortcutsPage({ settings, change }: ChoicePageProps) {
  const { t } = useSettingsStrings();
  const mac = bridge()?.platform === "darwin";
  const saved = (settings.keybindings && typeof settings.keybindings === "object")
    ? settings.keybindings as Record<string, unknown>
    : {};
  const value = (action: string) => typeof saved[action] === "string" && saved[action] ? String(saved[action]) : KEY_DEFAULTS[action];
  /** The action whose next key press is being recorded, and why the last one was refused. */
  const [listening, setListening] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);

  const assign = (event: ReactKeyboardEvent) => {
    if (!listening) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      setListening(null);
      return;
    }
    const next = acceleratorFrom(event, mac);
    if (!next) return;
    const normalize = (accel: string) => accel.replace(/CmdOrCtrl|CommandOrControl/g, mac ? "Command" : "Ctrl");
    const taken = SHORTCUTS.find((row) => row.action !== listening && normalize(value(row.action)) === next);
    if (taken) {
      setRefusal(t("shortcutConflict", { name: t(taken.label) }));
      setListening(null);
      return;
    }
    const target = listening;
    setRefusal(null);
    setListening(null);
    void Promise.resolve(change("keybindings", { ...saved, [target]: next }))
      .then(() => bridge()?.rebuildMenu?.());
  };

  return (
    <Card title={t("cardShortcuts")}>
      {SHORTCUTS.map((row) => (
        <Row key={row.action} label={t(row.label)} hint={listening === row.action ? t("shortcutPress") : undefined}>
          <Button
            size="sm"
            variant="outline"
            data-testid={`shortcut-${row.action}`}
            aria-label={`${t(row.label)}: ${t("shortcutChange")}`}
            onKeyDown={(event) => {
              if (listening === row.action) assign(event);
              else if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setListening(row.action); setRefusal(null); }
            }}
            onClick={() => { setListening(row.action); setRefusal(null); }}
            className={`h-7 rounded-md px-2 text-caption tabular-nums ${
              listening === row.action ? "border-foreground text-foreground" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {listening === row.action ? t("shortcutPress") : acceleratorText(value(row.action), mac)}
          </Button>
        </Row>
      ))}
      {refusal ? <p className="px-3 pb-2 text-caption text-pen-pink" role="alert">{refusal}</p> : null}
      <div className="flex justify-end px-3 py-2">
        <ActionButton variant="ghost" size="sm" data-testid="shortcuts-reset"
          onAction={async () => {
            setRefusal(null);
            await Promise.resolve(change("keybindings", {}));
            await bridge()?.rebuildMenu?.();
            return true;
          }}>
          {t("shortcutReset")}
        </ActionButton>
      </div>
      {FIXED_SHORTCUTS.map((row) => (
        <Row key={row.label} label={t(row.label)}>
          <Keys>{mac && row.mac ? row.mac : row.keys}</Keys>
        </Row>
      ))}
    </Card>
  );
}
