import assert from "node:assert/strict";
import { test } from "node:test";
import { DICTIONARIES, LOCALES, resolveLocale } from "../desktop/renderer/src/i18n";

const NAMESPACES = ["app", "promptInput", "toolApproval", "toolResult", "codeBlock", "message", "aiSidebar"] as const;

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
