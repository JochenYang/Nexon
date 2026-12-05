import assert from "node:assert/strict";
import { test } from "node:test";
import { SETTINGS_LOCALES, SETTINGS_STRINGS, settingsT } from "../desktop/renderer/src/settings/strings";

/** The `{name}` placeholders of one template, as a sorted list. */
function placeholders(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
}

test("the settings window ships the six languages the app ships", () => {
  assert.deepEqual([...SETTINGS_LOCALES], ["en", "zh-CN", "ja", "ko", "fr", "es"]);
  assert.deepEqual(Object.keys(SETTINGS_STRINGS).sort(), [...SETTINGS_LOCALES].sort());
});

test("every language has exactly the English keys", () => {
  const expected = Object.keys(SETTINGS_STRINGS.en).sort();
  assert.ok(expected.length > 0, "the English dictionary is not empty");
  for (const locale of SETTINGS_LOCALES) {
    assert.deepEqual(
      Object.keys(SETTINGS_STRINGS[locale]).sort(),
      expected,
      `${locale} has a different key set`,
    );
  }
});

test("every translation uses the same placeholders as English", () => {
  for (const [key, english] of Object.entries(SETTINGS_STRINGS.en)) {
    const expected = placeholders(english);
    for (const locale of SETTINGS_LOCALES) {
      assert.deepEqual(
        placeholders(SETTINGS_STRINGS[locale][key as keyof typeof SETTINGS_STRINGS.en]),
        expected,
        `${locale}.${key} has different placeholders`,
      );
    }
  }
});

test("no string is empty or only whitespace", () => {
  for (const locale of SETTINGS_LOCALES) {
    for (const [key, value] of Object.entries(SETTINGS_STRINGS[locale])) {
      assert.equal(typeof value, "string", `${locale}.${key} is a string`);
      assert.ok(value.trim().length > 0, `${locale}.${key} is empty`);
    }
  }
});

test("settingsT fills placeholders, falls back to English, then to the key", () => {
  assert.equal(settingsT("en", "toolsCount", { count: 3 }), "3 tools");
  assert.equal(settingsT("fr", "toolsCount", { count: 3 }), "3 outils");
  // An unknown language reads English rather than nothing.
  assert.equal(settingsT("de", "toolsCount", { count: 3 }), "3 tools");
  // A value the caller did not pass stays visible, so the gap is obvious.
  assert.equal(settingsT("en", "toolsCount"), "{count} tools");
  assert.equal(settingsT("en", "noSuchKey"), "noSuchKey");
});
