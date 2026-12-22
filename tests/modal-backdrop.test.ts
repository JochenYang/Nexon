import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const RENDERER = path.join(process.cwd(), "desktop", "renderer", "src");
const read = (relative: string): string => fs.readFileSync(path.join(RENDERER, relative), "utf8");

test("card popups dim the page behind them with Gaussian blur", () => {
  const modal = read("components/motion/center-morph-modal.tsx");
  assert.match(modal, /bg-scrim backdrop-blur-xs/, "the shared modal card backdrop blurs the page");
  assert.match(read("components/retract-dialog.tsx"), /bg-scrim backdrop-blur-xs/, "the retract confirmation backdrop blurs");
  assert.match(read("components/motion/command-palette.tsx"), /backdrop-blur-xs/, "the command palette card blurs its backdrop");
  assert.match(read("panels/side-question-panel.tsx"), /bg-black\/60 p-6 backdrop-blur-xs/, "the side-question picture viewer blurs");
  assert.match(read("components/motion/drawer.tsx"), /bg-scrim backdrop-blur-xs/, "a modal drawer backdrop blurs");
  assert.match(read("components/motion/animated-sidebar/mobile-sidebar.tsx"), /bg-black\/40 backdrop-blur-xs/, "the narrow-window sidebar backdrop blurs");
});
