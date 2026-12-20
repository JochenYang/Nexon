"use client";

/**
 * Personalization: the global AGENTS.md under Nexon's home. Every conversation lists the file for
 * the model, so this is the one place to write instructions that apply in every folder.
 */

import { useEffect, useState } from "react";
import { Alert, AlertContent, AlertDescription, AlertIcon, AlertTitle } from "@/components/motion/alert";
import { Textarea } from "@/components/motion/textarea";
import { api, type PersonalizationState } from "../../api";
import { ActionButton, Card, Value } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

export function PersonalizationPage() {
  const { t } = useSettingsStrings();
  const [data, setData] = useState<PersonalizationState | null>(null);
  const [text, setText] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void api.personalization()
      .then((state) => {
        if (!alive) return;
        setData(state);
        setText(state.instructions);
        setFailure(null);
      })
      .catch((error: unknown) => {
        if (alive) setFailure(error instanceof Error ? error.message : String(error));
      })
      .finally(() => { if (alive) setLoaded(true); });
    return () => { alive = false; };
  }, []);
  const save = async (): Promise<boolean> => {
    setBusy(true);
    setSaved(false);
    setFailure(null);
    try {
      const next = await api.savePersonalization(text);
      setData(next);
      setText(next.instructions);
      setSaved(true);
      return true;
    } catch (error: unknown) {
      setFailure(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card
      title={t("cardPersonalization")}
      actions={(
        <ActionButton
          size="sm"
          variant="outline"
          data-testid="personalization-save"
          disabled={busy || !loaded || Boolean(data && (data.truncated || data.problem))}
          onAction={save}
        >
          {t("personalizationSave")}
        </ActionButton>
      )}
    >
      <div className="space-y-3 p-4">
        <p className="text-caption text-tertiary">{t("personalizationHint")}</p>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-caption text-tertiary">{t("personalizationPath")}</span>
          <Value>{data?.path ?? ""}</Value>
        </div>
        <Textarea
          data-testid="personalization-instructions"
          aria-label={t("cardPersonalization")}
          className="[&_textarea]:min-h-[60vh] [&_textarea]:resize-none"
          value={text}
          onChange={(next) => { setText(next); setSaved(false); }}
        />
        {data && !data.exists ? (
          <p data-testid="personalization-empty" className="text-caption text-tertiary">{t("personalizationEmpty")}</p>
        ) : null}
        {data && (data.truncated || data.problem) ? (
          <Alert data-testid="personalization-blocked" variant="destructive">
            <AlertIcon />
            <AlertContent>
              <AlertTitle>{t("cardPersonalization")}</AlertTitle>
              <AlertDescription>{t("personalizationBlocked")}</AlertDescription>
            </AlertContent>
          </Alert>
        ) : null}
        {saved ? (
          <p data-testid="personalization-saved" className="text-caption text-pen-green">{t("personalizationSaved")}</p>
        ) : null}
        {failure ? (
          <Alert data-testid="personalization-failure" variant="destructive">
            <AlertIcon />
            <AlertContent>
              <AlertTitle>{t("personalizationSaveFailed")}</AlertTitle>
              <AlertDescription>{failure}</AlertDescription>
            </AlertContent>
          </Alert>
        ) : null}
        <p className="text-caption text-tertiary">{t("personalizationNote")}</p>
      </div>
    </Card>
  );
}
