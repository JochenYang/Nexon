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
import { Cpu, ScanSearch, SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/motion/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Switch } from "@/components/motion/switch";
import { cn } from "@/lib/utils";
import { api, type ProviderRow, type SessionState } from "../../api";
import { Card, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";
import { ProvidersCard } from "./providers";

export const EFFORTS = ["", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const EFFORT_LABELS: Record<(typeof EFFORTS)[number], string> = {
  "": "effortNone",
  minimal: "effortMinimal",
  low: "effortLow",
  medium: "effortMedium",
  high: "effortHigh",
  xhigh: "effortXhigh",
  max: "effortMax",
};
/** The levels that exist on some models only; choosing one says so under the list. */
const NOT_EVERYWHERE = new Set<string>(["xhigh", "max"]);

type ModelsTab = "default" | "providers" | "review";

export function ModelsPage({ settings, change, session }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown, quiet?: boolean) => Promise<string | null>;
  session: SessionState | null;
}) {
  const { t } = useSettingsStrings();
  const effort = String(settings.reasoning_effort ?? "");
  const [tab, setTab] = useState<ModelsTab>("default");
  const reviewOn = String(settings.review_mode ?? "off") !== "off";

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
      <div role="tablist" aria-label={t("pageModels")} className="flex flex-col gap-3 sm:flex-row">
        <TabCard
          selected={tab === "default"}
          testId="models-tab-default"
          icon={<SlidersHorizontal className="size-icon-s" aria-hidden="true" />}
          title={t("modelsTabDefault")}
          hint={t("modelsTabDefaultHint")}
          onClick={() => setTab("default")}
        />
        <TabCard
          selected={tab === "providers"}
          testId="models-tab-providers"
          icon={<Cpu className="size-icon-s" aria-hidden="true" />}
          title={t("modelsTabProviders")}
          hint={t("modelsTabProvidersHint")}
          onClick={() => setTab("providers")}
        />
        <TabCard
          selected={tab === "review"}
          testId="models-tab-review"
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
        aria-labelledby="models-tab-default"
        data-testid="models-panel-default"
        className={cn("min-h-0 min-w-0 flex-1 flex-col gap-4", tab === "default" ? "flex" : "hidden")}
      >
        <Card title={t("cardNewConversations")}>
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
      </div>
      <div
        role="tabpanel"
        aria-labelledby="models-tab-providers"
        data-testid="models-panel-providers"
        className={cn("min-h-0 min-w-0 flex-1 flex-col gap-4", tab === "providers" ? "flex" : "hidden")}
      >
        <ProvidersCard settings={settings} change={change} />
      </div>
      <div
        role="tabpanel"
        aria-labelledby="models-tab-review"
        data-testid="models-panel-review"
        className={cn("min-h-0 min-w-0 flex-1 flex-col", tab === "review" ? "flex" : "hidden")}
      >
        <ReviewCard settings={settings} change={change} />
      </div>
    </div>
  );
}

/** One of the two cards that switch the model pane: a title, a line on what it covers, and the active state. */
function TabCard({ selected, testId, icon, title, hint, badge, badgeOn, onClick }: {
  selected: boolean;
  testId: string;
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
      data-testid={testId}
      pressScale={0.99}
      onClick={onClick}
      className={cn(
        "h-auto min-w-0 flex-1 justify-start gap-3 rounded-lg px-4 py-3 text-left",
        selected
          ? "border-foreground/45 bg-secondary hover:border-foreground/45 hover:bg-secondary"
          : "bg-background hover:bg-hover",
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
function ReviewCard({ settings, change }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown, quiet?: boolean) => Promise<string | null>;
}) {
  const { t } = useSettingsStrings();
  const [providers, setProviders] = useState<ProviderRow[]>([]);
  useEffect(() => {
    const load = () => {
      void api.providers().then((data) => setProviders(data.providers)).catch(() => setProviders([]));
    };
    load();
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, []);
  const mode = String(settings.review_mode ?? "off");
  const on = mode !== "off";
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
  const steps = typeof savedSteps === "number" && Number.isInteger(savedSteps) && savedSteps >= 1 && savedSteps <= 1000
    ? savedSteps
    : 10;
  const stepOptions = [...new Set([5, 10, 15, 20, 30, steps])].sort((a, b) => a - b);
  return (
    <Card title={t("cardReview")}>
      <div data-testid="review-card">
        <Row label={t("reviewEnabled")} hint={t("reviewEnabledHint")}>
          <Switch
            checked={on}
            ariaLabel={t("reviewEnabled")}
            onCheckedChange={(next) => void change("review_mode", next ? (mode === "auto" ? "auto" : "on_demand") : "off")}
          />
        </Row>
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
              <Select value={model} onValueChange={(value) => void change("review_model", value || null)}>
                <SelectTrigger compact className="w-52" aria-label={t("reviewModel")} data-testid="review-model"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="">{t("reviewModelUnset")}</SelectItem>
                  {models.map((id) => (
                    <SelectItem key={id} value={id}>{id}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Row>
            <Row label={t("reviewMode")} hint={t("reviewModeHint")}>
              <Select value={mode === "auto" ? "auto" : "on_demand"} onValueChange={(value) => void change("review_mode", value)}>
                <SelectTrigger compact className="w-44" aria-label={t("reviewMode")} data-testid="review-mode"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="on_demand">{t("reviewModeOnDemand")}</SelectItem>
                  <SelectItem value="auto">{t("reviewModeAuto")}</SelectItem>
                </SelectContent>
              </Select>
            </Row>
            {mode === "auto" ? (
              <Row label={t("reviewEvery")} hint={t("reviewEveryHint")}>
                <Select value={String(steps)} onValueChange={(value) => void change("review_every_steps", value === "10" ? null : Number(value))}>
                  <SelectTrigger compact className="w-44" aria-label={t("reviewEvery")} data-testid="review-every"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {stepOptions.map((count) => (
                      <SelectItem key={count} value={String(count)}>{count}</SelectItem>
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
            ) : null}
            <p className="px-4 pb-3 text-caption text-tertiary" data-testid="review-note">{t("reviewNote")}</p>
          </>
        ) : null}
      </div>
    </Card>
  );
}
