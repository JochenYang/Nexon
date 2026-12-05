import { useCallback } from "react";
import { useI18n } from "../i18n";
import { settingsT } from "./strings";

/** The shape the settings window translates through; `key` is any key of `strings.ts`. */
export type SettingsTranslate = (
  key: string,
  values?: Record<string, string | number>,
) => string;

/**
 * The settings strings in the language the app is showing. The app owns the
 * language (`I18nProvider`); the window only reads it, so a language switch
 * repaints it with no extra wiring.
 */
export function useSettingsStrings(): { t: SettingsTranslate } {
  const { locale } = useI18n();
  const t = useCallback<SettingsTranslate>(
    (key, values) => settingsT(locale, key, values),
    [locale],
  );
  return { t };
}
