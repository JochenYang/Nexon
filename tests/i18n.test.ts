import assert from "node:assert/strict";
import { test } from "node:test";
import { DICTIONARIES, LOCALES, LOCALE_NAMES, resolveLocale } from "../desktop/renderer/src/i18n";
import { SETTINGS_STRINGS } from "../desktop/renderer/src/settings/strings";

const NAMESPACES = ["app", "promptInput", "toolApproval", "toolResult", "codeBlock", "message", "aiSidebar", "codeReview"] as const;

test("i18n: every language carries the same keys as English", () => {
  const english = DICTIONARIES.en;
  for (const locale of LOCALES) {
    const dictionary = DICTIONARIES[locale];
    for (const namespace of NAMESPACES) {
      const expected = Object.keys(english[namespace]).sort();
      const actual = Object.keys(dictionary[namespace]).sort();
      assert.deepEqual(actual, expected, `${locale}.${namespace} keys differ`);
      for (const key of expected) {
        assert.ok(String(dictionary[namespace][key]).trim(), `${locale}.${namespace}.${key} is empty`);
      }
    }
  }
});

test("i18n: the system setting follows the browser language", () => {
  assert.equal(resolveLocale(undefined, "zh-CN"), "zh-CN");
  assert.equal(resolveLocale("system", "zh-TW"), "zh-CN");
  assert.equal(resolveLocale(undefined, "ja-JP"), "ja");
  assert.equal(resolveLocale(undefined, "ko"), "ko");
  assert.equal(resolveLocale(undefined, "fr-FR"), "fr");
  assert.equal(resolveLocale(undefined, "es-419"), "es");
  assert.equal(resolveLocale(undefined, "de-DE"), "en");
});

test("i18n: an explicit language wins and an unknown one falls back", () => {
  assert.equal(resolveLocale("ja", "zh-CN"), "ja");
  assert.equal(resolveLocale("pt-BR", "zh-CN"), "en");
  assert.equal(resolveLocale("zh-TW", "en"), "zh-CN");   // the same language family, when the exact tag is absent
});

test("i18n: a language is offered by its own name, never by its tag", () => {
  for (const locale of LOCALES) {
    const name = LOCALE_NAMES[locale];
    assert.ok(typeof name === "string" && name.trim().length > 0, `${locale} has no name`);
    assert.notEqual(name, locale, `${locale} would be shown as its tag`);
  }
});

test("i18n: the empty-provider hint names the real settings path in every language", () => {
  for (const locale of LOCALES) {
    const hint = String(DICTIONARIES[locale].app.pickerNoProviders ?? "");
    const table = SETTINGS_STRINGS[locale];
    assert.ok(hint.length > 0, `${locale} has no pickerNoProviders`);
    assert.ok(hint.includes(table.pageModels), `${locale} hint should name the models & providers page`);
    assert.ok(hint.includes(table.modelsTabProviders), `${locale} hint should name the model providers tab`);
  }
});
