"use client";

/**
 * Work mode: whether Nexon works with the person on office tasks (documents, slides, mail,
 * connected apps) or on code. The choice changes the home screen, the prompt emphasis and the
 * recommended skills; it never removes tools or changes permission settings.
 */

import { cn } from "@/lib/utils";
import { Card, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

export function WorkModePage({ settings, change }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => Promise<unknown> | void;
}) {
  const { t } = useSettingsStrings();
  const current = settings.work_mode === "office" ? "office" : "code";
  const options = [
    { id: "office", title: t("workModeOffice"), hint: t("workModeOfficeHint") },
    { id: "code", title: t("workModeCode"), hint: t("workModeCodeHint") },
  ] as const;

  return (
    <div className="flex flex-col gap-3">
      <Row label={t("workModeLabel")} hint={t("pageWorkModeLede")}>
        <span className="text-sm">{current === "office" ? t("workModeOffice") : t("workModeCode")}</span>
      </Row>
      <Card>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {options.map((option) => (
            <button
              key={option.id}
              type="button"
              onClick={() => void change("work_mode", option.id)}
              className={cn(
                "flex flex-col gap-1 rounded-lg border p-4 text-left transition-colors",
                current === option.id ? "border-primary bg-primary/5" : "border-border hover:bg-muted/50",
              )}
            >
              <span className="text-sm font-medium">{option.title}</span>
              <span className="text-xs text-muted-foreground">{option.hint}</span>
            </button>
          ))}
        </div>
      </Card>
    </div>
  );
}
