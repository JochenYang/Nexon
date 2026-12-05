import { useCallback } from "react";
import { useI18n } from "../i18n";
import { panelT } from "./strings";

/** The shape the panels translate through; `key` is any key of `strings.ts`. */
export type PanelTranslate = (
  key: string,
  values?: Record<string, string | number>,
) => string;

/**
 * The panel strings in the language the app is showing. The app owns the
 * language (`I18nProvider`); the panels only read it, so a language switch
 * repaints the panels with no extra wiring.
 */
export function usePanelStrings(): { t: PanelTranslate } {
  const { locale } = useI18n();
  const t = useCallback<PanelTranslate>(
    (key, values) => panelT(locale, key, values),
    [locale],
  );
  return { t };
}
