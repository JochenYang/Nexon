"use client";

/**
 * Work mode: whether Nexon works with the person on office tasks (documents, slides, mail,
 * connected apps) or on code. The choice changes the home screen, the prompt emphasis and the
 * recommended skills; it never removes tools or changes permission settings. The page also holds
 * the way back to the full-screen first-run guide.
 */

import { Check } from "lucide-react";
import { Button } from "@/components/motion/button";
import { cn } from "@/lib/utils";
import { Card } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

export function WorkModePage({ settings, change, onReplayOnboarding }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => Promise<unknown> | void;
  /** Closes settings and reopens the full-screen onboarding. */
  onReplayOnboarding?: () => void;
}) {
  const { t } = useSettingsStrings();
  const current = settings.work_mode === "office" ? "office" : "code";
  const options = [
    { id: "office", title: t("workModeOffice"), hint: t("workModeOfficeHint") },
    { id: "code", title: t("workModeCode"), hint: t("workModeCodeHint") },
  ] as const;

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {options.map((option) => {
          const active = current === option.id;
          return (
            <Card key={option.id} className={cn("flex flex-col", active && "border-foreground")}>
              <div className="flex flex-1 flex-col gap-2 p-5">
                <div className="flex items-center gap-2">
                  <h3 className="text-[17px] font-semibold text-foreground">{option.title}</h3>
                  {active ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-pen-green/10 px-2 py-0.5 text-[11px] font-medium text-pen-green">
                      <Check className="size-3" aria-hidden="true" />
                      {t("workModeCurrent")}
                    </span>
                  ) : null}
                </div>
                <p className="mb-2 text-[13px] leading-relaxed text-muted-foreground">{option.hint}</p>
                <div className="mt-auto">
                  {active ? (
                    <Button size="sm" variant="primary" disabled>{t("workModeUse")}</Button>
                  ) : (
                    <Button size="sm" variant="outline" onClick={() => void change("work_mode", option.id)}>
                      {t("workModeSwitchTo", {
                        mode: option.id === "office" ? t("workModeOffice") : t("workModeCode"),
                      })}
                    </Button>
                  )}
                </div>
              </div>
            </Card>
          );
        })}
      </div>
      <Card>
        <div className="flex items-center justify-between gap-4 p-5">
          <div className="min-w-0">
            <h3 className="mb-1 text-[15px] font-semibold text-foreground">{t("workModeGuideTitle")}</h3>
            <p className="text-[12.5px] text-muted-foreground">{t("workModeGuideDesc")}</p>
          </div>
          <Button
            size="sm"
            variant="primary"
            data-testid="work-mode-replay-guide"
            disabled={!onReplayOnboarding}
            onClick={() => onReplayOnboarding?.()}
          >
            {t("workModeGuideOpen")}
          </Button>
        </div>
      </Card>
    </div>
  );
}
