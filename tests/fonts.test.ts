import assert from "node:assert/strict";
import { test } from "node:test";

import { codeFontFamily, customFontFamily, resolveTerminalFont, terminalFontFamily } from "../desktop/renderer/src/lib/fonts.js";

test("fonts: built-in code and terminal tokens resolve to their stacks", () => {
  assert.match(codeFontFamily("jetbrains"), /"JetBrains Mono"/);
  assert.match(codeFontFamily("cascadia"), /"Cascadia Code"/);
  assert.match(codeFontFamily("system"), /ui-monospace/);
  assert.match(codeFontFamily("nonsense"), /ui-monospace/);
  assert.match(terminalFontFamily("jetbrains"), /'JetBrains Mono'/);
  assert.match(terminalFontFamily("cascadia"), /'Cascadia Code'/);
  assert.match(terminalFontFamily("system"), /'SF Mono'/);
});

test("fonts: an installed family is stored as font:<Name> and quoted safely", () => {
  assert.equal(customFontFamily("font:Fira Code"), "Fira Code");
  assert.equal(customFontFamily("font:思源黑体"), "思源黑体");
  assert.match(codeFontFamily("font:Fira Code"), /^"Fira Code", ui-monospace/);
  assert.match(terminalFontFamily("font:Fira Code"), /^'Fira Code', ui-monospace/);
  // Injection or malformed names are refused and fall back to the default stack.
  assert.equal(customFontFamily('font:Arial"; color: red'), "");
  assert.equal(customFontFamily("font:Arial; color: red"), "");
  assert.equal(customFontFamily("font:Arial\n}"), "");
  assert.match(codeFontFamily('font:Arial"; color: red'), /ui-monospace/);
});

test("fonts: terminal follows the code face when set to code", () => {
  assert.match(terminalFontFamily("code", "jetbrains"), /'JetBrains Mono'/);
  assert.match(terminalFontFamily("code", "font:Monaspace Neon"), /^'Monaspace Neon'/);
  assert.equal(resolveTerminalFont("code", "font:Monaspace Neon"), "font:Monaspace Neon");
  assert.equal(resolveTerminalFont("code", "jetbrains"), "jetbrains");
  assert.equal(resolveTerminalFont(undefined, "jetbrains"), "jetbrains");
});
