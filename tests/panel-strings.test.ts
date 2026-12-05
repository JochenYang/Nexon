import assert from "node:assert/strict";
import { test } from "node:test";
import { PANEL_LOCALES, PANEL_STRINGS, panelT } from "../desktop/renderer/src/panels/strings";

/** The `{name}` placeholders of one template, as a sorted list. */
function placeholders(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
}

test("the panels ship the six languages the app ships", () => {
  assert.deepEqual([...PANEL_LOCALES], ["en", "zh-CN", "ja", "ko", "fr", "es"]);
  assert.deepEqual(Object.keys(PANEL_STRINGS).sort(), [...PANEL_LOCALES].sort());
});

test("every language has exactly the English keys", () => {
  const expected = Object.keys(PANEL_STRINGS.en).sort();
  assert.ok(expected.length > 0, "the English dictionary is not empty");
  for (const locale of PANEL_LOCALES) {
    assert.deepEqual(
      Object.keys(PANEL_STRINGS[locale]).sort(),
      expected,
      `${locale} has a different key set`,
    );
  }
});

test("every translation uses the same placeholders as English", () => {
  for (const [key, english] of Object.entries(PANEL_STRINGS.en)) {
    const expected = placeholders(english);
    for (const locale of PANEL_LOCALES) {
      assert.deepEqual(
        placeholders(PANEL_STRINGS[locale][key as keyof typeof PANEL_STRINGS.en]),
        expected,
        `${locale}.${key} has different placeholders`,
      );
    }
  }
});

test("no string is empty or only whitespace", () => {
  for (const locale of PANEL_LOCALES) {
    for (const [key, value] of Object.entries(PANEL_STRINGS[locale])) {
      assert.equal(typeof value, "string", `${locale}.${key} is a string`);
      assert.ok(value.trim().length > 0, `${locale}.${key} is empty`);
    }
  }
});

test("panelT fills placeholders, falls back to English, then to the key", () => {
  assert.equal(panelT("en", "filesSize", { bytes: 12 }), "12 bytes");
  assert.equal(panelT("fr", "filesSize", { bytes: 12 }), "12 octets");
  // An unknown language reads English rather than nothing.
  assert.equal(panelT("de", "filesSize", { bytes: 12 }), "12 bytes");
  // A value the caller did not pass stays visible, so the gap is obvious.
  assert.equal(panelT("en", "filesSize"), "{bytes} bytes");
  assert.equal(panelT("en", "noSuchKey"), "noSuchKey");
});
