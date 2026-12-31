"use client";

/**
 * Models: the providers a conversation can reach and the separate reviewer model. The page opens
 * on two horizontal cards — providers and reviewer — and the selected card decides which pane
 * shows below; the two are different kinds of model choice and reading them one above the other
 * buried the second. Providers hold their own connection (where they are, which format they speak,
 * their key) and the model a conversation starts with. The reasoning effort a new conversation
 * starts with is not a provider's, so it sits under the provider list.
 */

import { useEffect, useState } from "react";
import { Input } from "../shared";
import { Cpu, ScanSearch, SlidersHorizontal } from "lucide-react";
import { Alert, AlertAction, AlertContent, AlertTitle, AlertIcon } from "@/components/motion/alert";
import { Button } from "@/components/motion/button";
import {
  Combobox, ComboboxContent, ComboboxInput, ComboboxItem, ComboboxList, ComboboxTrigger, ComboboxValue,
} from "@/components/motion/combobox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Switch } from "@/components/motion/switch";
import { cn } from "@/lib/utils";
import { api, type ProviderRow, type SessionState } from "../../api";
import { Card, Row } from "../shared";
import { megabytesText, parseMegabytes } from "../byte-units";
import { handleTabListKeyDown } from "@/lib/tabs-keyboard";
import { useSettingsStrings } from "../use-settings-strings";
import { ProvidersCard } from "./providers";

export const EFFORTS = ["", "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const EFFORT_LABELS: Record<(typeof EFFORTS)[number], string> = {
  "": "effortNone",
  off: "effortOff",
  minimal: "effortMinimal",
  low: "effortLow",
  medium: "effortMedium",
  high: "effortHigh",
  xhigh: "effortXhigh",
  max: "effortMax",
};
/** The levels that exist on some models only; choosing one says so under the list. */
const NOT_EVERYWHERE = new Set<string>(["xhigh", "max"]);
/** The reviewer's levels: the same ladder without `minimal`, and an empty value for the model's own default. */
const REVIEW_EFFORTS = ["", "off", "low", "medium", "high", "xhigh", "max"] as const;
/** The reviewer's wait limit in seconds when none is saved, and the choices offered around it. */
const REVIEW_TIMEOUT_DEFAULT = 120;

type ModelsTab = "default" | "providers" | "review";

export function ModelsPage({ settings, change, session, tabRequest }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown, quiet?: boolean) => Promise<string | null>;
  session: SessionState | null;
  /** A search result or deep link asking for one of this page's tabs. */
  tabRequest?: { tab: string; nonce: number };
}) {
  const { t } = useSettingsStrings();
  const effort = String(settings.reasoning_effort ?? "");
  const [tab, setTab] = useState<ModelsTab>("default");
  const reviewOn = String(settings.review_mode ?? "off") !== "off" || settings.proactive_advisor === true;
  const [providers, setProviders] = useState<ProviderRow[]>([]);
  const [fallbackProvider, setFallbackProvider] = useState("");
  const [providersError, setProvidersError] = useState(false);
  const [providersReload, setProvidersReload] = useState(0);
  useEffect(() => {
    const requested = tabRequest?.tab;
    if (requested === "default" || requested === "providers" || requested === "review") setTab(requested);
  }, [tabRequest?.tab, tabRequest?.nonce]);
  useEffect(() => {
    if (tab !== "default") return;
    let alive = true;
    void api.providers()
      .then((data) => {
        if (!alive) return;
        setProviders(data.providers.filter((row) => row.enabled !== false));
        setFallbackProvider(data.default);
        setProvidersError(false);
      })
      .catch(() => {
        if (!alive) return;
        setProviders([]);
        setProvidersError(true);
      });
    return () => { alive = false; };
  }, [tab, providersReload]);
  const savedProvider = String(settings.provider ?? "") || fallbackProvider;
  const provider = providers.find((row) => row.id === savedProvider) ?? providers[0];
  const savedModel = String(settings.model ?? "");
  // New conversations start on the profile's own default model when it names one; `settings.model`
  // is the fallback, matching how the service resolves a new conversation.
  const model = provider?.defaultModel
    || savedModel
    || provider?.models?.find((row) => row.enabled !== false)?.id
    || "";
  const modelIds = (provider?.models ?? [])
    .filter((row) => row.enabled !== false)
    .map((row) => row.id);
  if (model && !modelIds.includes(model)) modelIds.unshift(model);

  const applyDefaultModel = async (providerId: string, modelId: string) => {
    try {
      const data = await api.setDefaultModel(providerId, modelId || null);
      // The list this page reads carries each profile's default; keep it in step with the save.
      setProviders((current) => current.map((row) => (row.id === providerId ? { ...row, defaultModel: data.provider.defaultModel } : row)));
    } catch {
      // The saved setting below still carries the choice; a provider that was removed meanwhile
      // simply keeps no default of its own.
    }
    await Promise.all([
      change("provider", providerId),
      change("model", modelId || null),
    ]);
    // The default model is for new conversations only: an open conversation keeps the model it
    // was switched to, and switching a conversation never writes this default back.
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div role="tablist" aria-label={t("pageModels")} className="flex flex-col gap-3 sm:flex-row" onKeyDown={handleTabListKeyDown}>
        <TabCard
          selected={tab === "default"}
          testId="models-tab-default"
          panelId="models-panel-default"
          tabIndex={tab === "default" ? 0 : -1}
          icon={<SlidersHorizontal className="size-icon-s" aria-hidden="true" />}
          title={t("modelsTabDefault")}
          hint={t("modelsTabDefaultHint")}
          onClick={() => setTab("default")}
        />
        <TabCard
          selected={tab === "providers"}
          testId="models-tab-providers"
          panelId="models-panel-providers"
          tabIndex={tab === "providers" ? 0 : -1}
          icon={<Cpu className="size-icon-s" aria-hidden="true" />}
          title={t("modelsTabProviders")}
          hint={t("modelsTabProvidersHint")}
          onClick={() => setTab("providers")}
        />
        <TabCard
          selected={tab === "review"}
          testId="models-tab-review"
          panelId="models-panel-review"
          tabIndex={tab === "review" ? 0 : -1}
          icon={<ScanSearch className="size-icon-s" aria-hidden="true" />}
          title={t("modelsTabReview")}
          hint={t("modelsTabReviewHint")}
          badge={reviewOn ? t("reviewOn") : t("reviewOff")}
          badgeOn={reviewOn}
          onClick={() => setTab("review")}
        />
      </div>
      {/* The panes stay mounted while another tab is selected, so an open provider editor keeps
          what was typed when the person looks at another model setting and comes back. */}
      <div
        role="tabpanel"
        id="models-panel-default"
        aria-labelledby="models-tab-default"
        data-testid="models-panel-default"
        className={cn("min-w-0 flex-col gap-4", tab === "default" ? "flex" : "hidden")}
      >
        {providersError ? (
          <Alert variant="destructive" data-testid="providers-load-failed">
            <AlertIcon />
            <AlertContent>
              <AlertTitle>{t("providersLoadFailed")}</AlertTitle>
            </AlertContent>
            <AlertAction>
              <Button size="sm" variant="outline" data-testid="providers-load-retry" onClick={() => setProvidersReload((value) => value + 1)}>
                {t("settingsRetry")}
              </Button>
            </AlertAction>
          </Alert>
        ) : null}
        <Card title={t("cardNewConversations")}>
          <Row label={t("defaultProvider")} hint={t("defaultProviderHint")}>
            <Select
              value={provider?.id ?? ""}
              disabled={providers.length === 0}
              onValueChange={(providerId) => {
                const next = providers.find((row) => row.id === providerId);
                const nextModel = next?.defaultModel
                  || next?.models?.find((row) => row.enabled !== false)?.id
                  || "";
                void applyDefaultModel(providerId, nextModel);
              }}
            >
              <SelectTrigger compact className="w-56" aria-label={t("defaultProvider")} data-testid="default-provider-select"><SelectValue /></SelectTrigger>
              <SelectContent>
                {providers.map((row) => (
                  <SelectItem key={row.id} value={row.id}>{row.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Row>
          <Row label={t("defaultModel")} hint={t("defaultModelHint")}>
            <ModelCombobox
              value={model}
              options={modelIds}
              label={t("defaultModel")}
              placeholder={t("defaultModel")}
              testId="default-model-select"
              onChange={(modelId) => {
                if (!provider) return;
                void applyDefaultModel(provider.id, modelId);
              }}
            />
          </Row>
          <Row label={t("effortLabel")} hint={t("effortHint")}>
            <Select
              value={effort}
              onValueChange={(value) => {
                // The default for new conversations, and the open one follows while it is showing.
                void change("reasoning_effort", value || null);
                if (session) void api.config(session.id, "reasoning_effort", value);
              }}
            >
              <SelectTrigger compact className="w-44" aria-label={t("effortLabel")} data-testid="effort-select"><SelectValue /></SelectTrigger>
              <SelectContent>
                {EFFORTS.map((value) => (
                  <SelectItem key={value || "none"} value={value}>{t(EFFORT_LABELS[value])}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Row>
          {NOT_EVERYWHERE.has(effort) ? (
            <p data-testid="effort-unsupported-hint" className="px-4 py-2.5 text-caption text-pen-orange">{t("effortUnsupportedHint")}</p>
          ) : null}
        </Card>
        <MediaLimitsCard settings={settings} change={change} />
      </div>
      <div
        role="tabpanel"
        id="models-panel-providers"
        aria-labelledby="models-tab-providers"
        data-testid="models-panel-providers"
        className={cn("min-w-0 flex-col gap-4", tab === "providers" ? "flex" : "hidden")}
      >
        <ProvidersCard settings={settings} change={change} />
      </div>
      <div
        role="tabpanel"
        id="models-panel-review"
        aria-labelledby="models-tab-review"
        data-testid="models-panel-review"
        className={cn("min-w-0 flex-col", tab === "review" ? "flex" : "hidden")}
      >
        <ReviewCard settings={settings} change={change} session={session} />
      </div>
    </div>
  );
}

/**
 * Attachments and media: how large one inline image may be, how many images one request carries,
 * and the serialized request-body budget. Byte limits are stored in bytes and shown in MB, read
 * back as the effective value, so an unset default always has a concrete number to show here.
 */
function MediaLimitsCard({ settings, change }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown, quiet?: boolean) => Promise<string | null>;
}) {
  const { t } = useSettingsStrings();
  return (
    <Card title={t("cardAttachments")}>
      <MediaLimitRow
        settings={settings}
        change={change}
        fieldKey="media_max_image_bytes"
        label={t("mediaImageMaxBytes")}
        hint={t("mediaImageMaxBytesHint")}
        testId="media-image-max-bytes"
        unit="MB"
      />
      <MediaLimitRow
        settings={settings}
        change={change}
        fieldKey="media_max_images_per_request"
        label={t("mediaImagesPerRequest")}
        hint={t("mediaImagesPerRequestHint")}
        testId="media-images-per-request"
      />
      <MediaLimitRow
        settings={settings}
        change={change}
        fieldKey="media_max_request_body_bytes"
        label={t("mediaRequestBodyBytes")}
        hint={t("mediaRequestBodyBytesHint")}
        testId="media-request-body-bytes"
        unit="MB"
      />
    </Card>
  );
}

function MediaLimitRow({ settings, change, fieldKey, label, hint, testId, unit }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown, quiet?: boolean) => Promise<string | null>;
  fieldKey: string;
  label: string;
  hint: string;
  testId: string;
  unit?: "MB";
}) {
  const { t } = useSettingsStrings();
  const raw = settings[fieldKey];
  const saved = typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : 0;
  const display = (value: number) => (value > 0 ? (unit === "MB" ? megabytesText(value) : String(value)) : "");
  const [text, setText] = useState(display(saved));
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    setText(saved > 0 ? (unit === "MB" ? megabytesText(saved) : String(saved)) : "");
    setInvalid(false);
  }, [saved, unit]);
  const commit = () => {
    const trimmed = text.trim();
    if (trimmed === "") {
      setInvalid(false);
      if (saved > 0) void change(fieldKey, null);
      return;
    }
    const parsed = unit === "MB"
      ? parseMegabytes(trimmed)
      : (/^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (parsed !== saved) void change(fieldKey, parsed);
  };
  return (
    <Row label={label} hint={hint} error={invalid ? t("settingValueInvalid") : undefined}>
      {unit === "MB" ? (
        <div className="flex items-center gap-2">
          <Input
            value={text}
            onChange={(next) => { setText(next); if (invalid) setInvalid(false); }}
            onBlur={commit}
            onKeyDown={(event) => { if (event.key === "Enter") commit(); }}
            className="w-32"
            inputMode="decimal"
            aria-label={label}
            aria-invalid={invalid || undefined}
            error={invalid}
            data-testid={testId}
          />
          <span className="w-6 text-caption text-tertiary">MB</span>
          {saved > 0 ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid={`${testId}-reset`}
              onClick={() => { setText(""); setInvalid(false); void change(fieldKey, null); }}
            >
              {t("settingResetDefault")}
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <Input
            value={text}
            onChange={(next) => { setText(next); if (invalid) setInvalid(false); }}
            onBlur={commit}
            onKeyDown={(event) => { if (event.key === "Enter") commit(); }}
            className="w-40"
            inputMode="numeric"
            aria-label={label}
            aria-invalid={invalid || undefined}
            error={invalid}
            data-testid={testId}
          />
          {saved > 0 ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid={`${testId}-reset`}
              onClick={() => { setText(""); setInvalid(false); void change(fieldKey, null); }}
            >
              {t("settingResetDefault")}
            </Button>
          ) : null}
        </div>
      )}
    </Row>
  );
}

/** A searchable model picker: a provider can list many models, so a long select is not enough. */
function ModelCombobox({ value, options, onChange, label, placeholder, testId }: {
  value: string;
  options: string[];
  onChange: (value: string) => void;
  label: string;
  placeholder: string;
  testId: string;
}) {
  const { t } = useSettingsStrings();
  return (
    <div data-testid={testId} className="w-56">
      <Combobox value={value} onValueChange={onChange} className="w-full">
        <ComboboxTrigger className="h-8 min-w-0 rounded-lg px-2 text-body" aria-label={label}>
          <ComboboxValue placeholder={placeholder} />
        </ComboboxTrigger>
        <ComboboxContent side="bottom" align="end" className="w-64">
          <div className="p-2 pb-0">
            <ComboboxInput
              aria-label={label}
              placeholder={t("modelsSearchPlaceholder")}
              className="h-8 text-body"
              wrapperClassName="min-w-0 rounded-lg border border-border bg-background px-2"
            />
          </div>
          <ComboboxList ariaLabel={label}>
            {options.map((id) => (
              <ComboboxItem key={id} value={id} textValue={id}>{id}</ComboboxItem>
            ))}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
    </div>
  );
}

/** One of the two cards that switch the model pane: a title, a line on what it covers, and the active state. */
function TabCard({ selected, testId, panelId, tabIndex, icon, title, hint, badge, badgeOn, onClick }: {
  selected: boolean;
  testId: string;
  panelId: string;
  tabIndex: number;
  icon: React.ReactNode;
  title: string;
  hint: string;
  badge?: string;
  badgeOn?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      role="tab"
      id={testId}
      aria-selected={selected}
      aria-controls={panelId}
      tabIndex={tabIndex}
      data-testid={testId}
      pressScale={0.99}
      onClick={onClick}
      className={cn(
        "h-auto min-w-0 flex-1 justify-start gap-3 rounded-lg px-4 py-3 text-left",
        selected
          ? "border-foreground/45 bg-secondary hover:border-foreground/45 hover:bg-secondary"
          : "bg-background transition-colors hover:border-border-hover",
      )}
    >
      <span className={cn(
        "grid size-8 shrink-0 place-items-center rounded-md",
        selected ? "bg-background text-foreground" : "bg-muted text-muted-foreground",
      )}>
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate text-body font-medium text-foreground">{title}</span>
          {badge ? (
            <span
              className={cn(
                "shrink-0 rounded-full px-1.5 py-0.5 text-caption",
                badgeOn ? "bg-pen-green/10 text-pen-green" : "bg-muted text-tertiary",
              )}
              data-testid={`${testId}-badge`}
            >
              {badge}
            </span>
          ) : null}
        </span>
        <span className="block text-caption font-normal text-tertiary">{hint}</span>
      </span>
    </Button>
  );
}

/**
 * Review: a separate model reads the conversation and flags what is wrong. Off, the working model
 * is not offered the review tool and none of this is read; on, the reviewer is another provider's
 * model — never the working model checking itself.
 */
function ReviewCard({ settings, change, session }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown, quiet?: boolean) => Promise<string | null>;
  session: SessionState | null;
}) {
  const { t } = useSettingsStrings();
  const [providers, setProviders] = useState<ProviderRow[]>([]);
  const [providersError, setProvidersError] = useState(false);
  const [providersReload, setProvidersReload] = useState(0);
  useEffect(() => {
    const load = () => {
      void api.providers()
        .then((data) => { setProviders(data.providers); setProvidersError(false); })
        .catch(() => { setProviders([]); setProvidersError(true); });
    };
    load();
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [providersReload]);
  const mode = String(settings.review_mode ?? "off");
  const proactiveOn = settings.proactive_advisor === true;
  const legacyAuto = !proactiveOn && mode === "auto";
  type ReviewStrategy = "off" | "on_demand" | "advisor";
  // Legacy `review_mode: "auto"` maps to advisor mode in the simplified UI so users pick between
  // two mutually exclusive options: model-requested review or silent proactive advisor checks.
  const strategy: ReviewStrategy = proactiveOn || legacyAuto
    ? "advisor"
    : mode === "on_demand"
      ? "on_demand"
      : "off";
  const on = strategy !== "off";
  const applyStrategy = (next: ReviewStrategy) => {
    void (async () => {
      if (next === "off") {
        const prevProactive = settings.proactive_advisor === true;
        if (await change("proactive_advisor", false)) return;
        if (await change("review_mode", "off")) {
          if (prevProactive) await change("proactive_advisor", true, true);
        }
      } else if (next === "on_demand") {
        const prevProactive = settings.proactive_advisor === true;
        if (await change("proactive_advisor", false)) return;
        if (await change("review_mode", "on_demand")) {
          if (prevProactive) await change("proactive_advisor", true, true);
        }
      } else {
        const prevProactive = settings.proactive_advisor === true;
        if (await change("proactive_advisor", true)) return;
        if (await change("review_mode", "off")) {
          if (!prevProactive) await change("proactive_advisor", false, true);
        }
      }
    })();
  };
  const offered = providers.filter((row) => row.enabled !== false);
  const providerId = String(settings.review_provider ?? "");
  const model = String(settings.review_model ?? "");
  const fallbackProvider = (offered.find((row) => row.pinned === true) ?? offered[0])?.id ?? "";
  const activeProvider = providerId || fallbackProvider;
  const listedModels = (providers.find((row) => row.id === activeProvider)?.models ?? [])
    .filter((row) => row.enabled !== false)
    .map((row) => row.id);
  const models = model !== "" && !listedModels.includes(model) ? [model, ...listedModels] : listedModels;
  const providerRows = providerId !== "" && !offered.some((row) => row.id === providerId)
    ? [...offered, { id: providerId, name: providerId }]
    : offered;
  const savedSteps = settings.review_every_steps;
  // Older services do not distinguish milestones from a disabled interval.
  const milestones = "review_final_wait_s" in settings;
  const steps = milestones && savedSteps == null ? "auto" : savedSteps === 0 ? 0
    : typeof savedSteps === "number" && Number.isInteger(savedSteps) && savedSteps >= 1 && savedSteps <= 1000
      ? savedSteps
      : 0;
  const stepOptions = [...new Set([0, 5, 10, 15, 20, 30, ...(typeof steps === "number" ? [steps] : [])])].sort((a, b) => a - b);
  const finalWait = typeof settings.review_final_wait_s === "number" ? settings.review_final_wait_s : REVIEW_TIMEOUT_DEFAULT;
  // The reviewer's effort: nothing saved is the default level, a saved empty value the model's own
  // default, and anything else is the level itself.
  const savedEffort = settings.review_effort;
  const effort = typeof savedEffort === "string" && (REVIEW_EFFORTS as readonly string[]).includes(savedEffort)
    ? savedEffort
    : "low";
  const savedTimeout = settings.review_timeout_s;
  const timeout = typeof savedTimeout === "number" && Number.isInteger(savedTimeout) && savedTimeout >= 10 && savedTimeout <= 300
    ? savedTimeout
    : REVIEW_TIMEOUT_DEFAULT;
  const timeoutOptions = [...new Set([15, 30, 45, 60, 90, 120, timeout])].sort((a, b) => a - b);
  // The reviewer's own tuning is the service's to keep, apart from the working model's effort. The
  // rows show only when the service names these settings in what it sends: one that does not know
  // them refuses to save them, and a control that can only fail is worse than none.
  const tunable = ["review_effort", "review_images", "review_timeout_s"].every((key) => key in settings);
  const activeSessionProvider = session?.provider_id || fallbackProvider;
  const activeSessionModel = session?.model || String(settings.model ?? "");
  const normalizeBase = (url: string): string => url.trim().replace(/\/+$/, "").toLowerCase();
  const reviewerBase = providers.find((row) => row.id === activeProvider)?.apiBase ?? "";
  const workingBase = providers.find((row) => row.id === activeSessionProvider)?.apiBase ?? "";
  const sameEndpoint = reviewerBase && workingBase
    ? normalizeBase(reviewerBase) === normalizeBase(workingBase)
    : activeProvider === activeSessionProvider;
  const matchesWorkingModel = model !== "" && sameEndpoint && model === activeSessionModel;
  return (
    <Card title={t("cardReview")}>
      <div data-testid="review-card">
        {providersError ? (
          <Alert variant="destructive" data-testid="review-providers-load-failed">
            <AlertIcon />
            <AlertContent>
              <AlertTitle>{t("providersLoadFailed")}</AlertTitle>
            </AlertContent>
            <AlertAction>
              <Button size="sm" variant="outline" onClick={() => setProvidersReload((value) => value + 1)}>
                {t("settingsRetry")}
              </Button>
            </AlertAction>
          </Alert>
        ) : null}
        <Row label={t("reviewStrategy")} hint={t("reviewStrategyHint")}>
          <Select
            value={legacyAuto ? "legacy_auto" : strategy}
            onValueChange={(value) => {
              if (value === "off" || value === "on_demand" || value === "advisor") {
                applyStrategy(value);
              }
            }}
          >
            <SelectTrigger compact className="w-64" aria-label={t("reviewStrategy")} data-testid="review-strategy">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {legacyAuto ? (
                <SelectItem value="legacy_auto" disabled>{t("reviewModeAuto")}</SelectItem>
              ) : null}
              <SelectItem value="off">{t("reviewStrategyOff")}</SelectItem>
              <SelectItem value="on_demand">{t("reviewStrategyOnDemand")}</SelectItem>
              <SelectItem value="advisor">{t("reviewStrategyAdvisor")}</SelectItem>
            </SelectContent>
          </Select>
        </Row>
        {on ? (
          legacyAuto ? (
            <div
              className="flex items-center justify-between gap-3 border-t border-border/60 bg-sidebar/40 px-4 py-2 text-caption text-muted-foreground"
              data-testid="review-status-banner"
            >
              <span>{t("reviewLegacyAutoBanner")}</span>
              <Button size="sm" variant="outline" onClick={() => applyStrategy("advisor")} data-testid="review-upgrade-advisor">
                {t("reviewLegacyAutoUpgrade")}
              </Button>
            </div>
          ) : (
            <p className="border-t border-border/60 bg-sidebar/40 px-4 py-2 text-caption text-muted-foreground" data-testid="review-status-banner">
              {strategy === "advisor"
                ? t("reviewStatusActiveAdvisor")
                : t("reviewStatusActiveOnDemand")}
            </p>
          )
        ) : null}
        {on ? (
          <>
            <Row label={t("reviewProvider")} hint={t("reviewProviderHint")}>
              <Select value={providerId} onValueChange={(value) => {
                const nextModels = (providers.find((row) => row.id === (value || fallbackProvider))?.models ?? [])
                  .filter((row) => row.enabled !== false)
                  .map((row) => row.id);
                const dropModel = model !== "" && !nextModels.includes(model);
                void (async () => {
                  await change("review_provider", value || null);
                  if (dropModel) await change("review_model", null);
                })();
              }}>
                <SelectTrigger compact className="w-44" aria-label={t("reviewProvider")} data-testid="review-provider"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="">{t("subagentDefault")}</SelectItem>
                  {providerRows.map((row) => (
                    <SelectItem key={row.id} value={row.id}>{row.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Row>
            <Row label={t("reviewModel")} hint={t("reviewModelHint")}>
              <ModelCombobox
                value={model}
                options={models}
                label={t("reviewModel")}
                placeholder={t("reviewModelUnset")}
                testId="review-model"
                onChange={(value) => void change("review_model", value || null)}
              />
            </Row>
            {strategy === "advisor" ? (
              <Row label={t("reviewEvery")} hint={t("reviewEveryHint")}>
                <Select value={String(steps)} onValueChange={(value) => void change("review_every_steps", value === "auto" ? null : Number(value))}>
                  <SelectTrigger compact className="w-44" aria-label={t("reviewEvery")} data-testid="review-every"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {milestones ? <SelectItem value="auto">{t("reviewMilestones")}</SelectItem> : null}
                    {stepOptions.map((count) => (
                      <SelectItem key={count} value={String(count)}>
                        {count === 0 ? t("reviewEveryOff") : count}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Row>
            ) : null}
            {tunable ? (
              <>
                <Row label={t("reviewEffort")} hint={t("reviewEffortHint")}>
                  <Select value={effort} onValueChange={(value) => void change("review_effort", value === "low" ? null : value)}>
                    <SelectTrigger compact className="w-44" aria-label={t("reviewEffort")} data-testid="review-effort"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {REVIEW_EFFORTS.map((level) => (
                        <SelectItem key={level || "default"} value={level}>
                          {level === "" ? t("reviewEffortDefault") : t(EFFORT_LABELS[level])}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Row>
                <Row label={t("reviewImages")} hint={t("reviewImagesHint")}>
                  <Switch
                    checked={settings.review_images === true}
                    ariaLabel={t("reviewImages")}
                    onCheckedChange={(next) => void change("review_images", next)}
                  />
                </Row>
                <Row label={t("reviewTimeout")} hint={t("reviewTimeoutHint")}>
                  <Select value={String(timeout)} onValueChange={(value) => void change("review_timeout_s", Number(value) === REVIEW_TIMEOUT_DEFAULT ? null : Number(value))}>
                    <SelectTrigger compact className="w-44" aria-label={t("reviewTimeout")} data-testid="review-timeout"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {timeoutOptions.map((seconds) => (
                        <SelectItem key={seconds} value={String(seconds)}>{t("reviewTimeoutSeconds", { count: seconds })}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Row>
              </>
            ) : null}
            {milestones && strategy === "advisor" ? (
              <Row label={t("reviewFinalWait")} hint={t("reviewFinalWaitHint")}>
                <Select value={String(finalWait)} onValueChange={value => void change("review_final_wait_s", Number(value) === REVIEW_TIMEOUT_DEFAULT ? null : Number(value))}>
                  <SelectTrigger compact className="w-44" aria-label={t("reviewFinalWait")} data-testid="review-final-wait"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {[...new Set([5, 10, 15, 30, 45, 60, 90, 120, finalWait])].sort((a, b) => a - b).map(seconds => (
                      <SelectItem key={seconds} value={String(seconds)}>{t("reviewTimeoutSeconds", { count: seconds })}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Row>
            ) : null}
            <Row label={t("reviewAutoApprove")} hint={t("reviewAutoApproveHint")}>
              <Switch
                checked={settings.auto_review_approvals === true}
                ariaLabel={t("reviewAutoApprove")}
                onCheckedChange={(next) => void change("auto_review_approvals", next)}
              />
            </Row>
            {model === "" ? (
              <p className="px-4 pb-2.5 text-caption text-pen-orange" data-testid="review-model-needed">{t("reviewModelNeeded")}</p>
            ) : matchesWorkingModel ? (
              <p className="px-4 pb-2.5 text-caption text-pen-orange" data-testid="review-self-match">{t("reviewSelfMatchWarning")}</p>
            ) : null}
            <p className="px-4 pb-3 text-caption text-tertiary" data-testid="review-note">{t("reviewNote")}</p>
          </>
        ) : null}
      </div>
    </Card>
  );
}
