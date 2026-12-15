"use client";

/**
 * Models: the providers a conversation can reach. A provider holds its own connection (where it is,
 * which format it speaks, its key) and the model a conversation starts with, so the page is the
 * list of providers and nothing above it. What is not a provider's — the reasoning effort a new
 * conversation starts with — sits under the list.
 */

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { api, type SessionState } from "../../api";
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

export function ModelsPage({ settings, change, session }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => void;
  session: SessionState | null;
}) {
  const { t } = useSettingsStrings();
  const effort = String(settings.reasoning_effort ?? "");

  return (
    <>
      <ProvidersCard settings={settings} change={change} />
      <Card title={t("cardNewConversations")}>
        <Row label={t("effortLabel")} hint={t("effortHint")}>
          <Select
            value={effort}
            onValueChange={(value) => {
              // The default for new conversations, and the open one follows while it is showing.
              change("reasoning_effort", value || null);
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
    </>
  );
}
