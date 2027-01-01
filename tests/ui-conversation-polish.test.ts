import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

test("index.css wires pen colors to theme-aware variables across dark and built-in palettes", () => {
  const css = read("desktop/renderer/src/index.css");
  for (const name of ["pink", "blue", "orange", "purple", "green"]) {
    assert.match(css, new RegExp(`--color-pen-${name}:\\s*var\\(--pen-${name}\\);`));
  }
  const darkBlock = css.match(/\n\.dark\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(darkBlock.length > 0, ".dark block exists");
  assert.match(darkBlock, /--pen-green:/);
  assert.match(darkBlock, /--pen-pink:/);
  assert.match(darkBlock, /--pen-orange:/);
  for (const theme of ["frost", "moss", "dusk"]) {
    assert.match(css, new RegExp(`html\\[data-theme="${theme}"\\][\\s\\S]*?--pen-green:`));
    assert.match(css, new RegExp(`html\\.dark\\[data-theme="${theme}"\\][\\s\\S]*?--pen-pink:`));
  }
});

test("conversation and provider views drop undefined classes, 11px sizes and mismatched diff hues", () => {
  const app = read("desktop/renderer/src/App.tsx");
  const steps = read("desktop/renderer/src/components/thread-steps.tsx");
  const providers = read("desktop/renderer/src/settings/provider-view.tsx");

  assert.doesNotMatch(app, /\btext-body-s\b/);
  assert.doesNotMatch(app, /\btext-quaternary\b/);
  assert.doesNotMatch(app, /\btext-\[11px\]/);
  assert.doesNotMatch(steps, /\btext-\[11px\]/);
  assert.doesNotMatch(providers, /\btext-\[11px\]/);
  assert.doesNotMatch(providers, /\btext-pen-amber\b/);

  const stepDiffStat = steps.match(/data-testid="step-diff-stat"[\s\S]*?<\/span>\s*<\/span>/)?.[0] ?? "";
  assert.match(stepDiffStat, /text-pen-green/);
  assert.match(stepDiffStat, /text-pen-pink/);

  const changesCard = app.match(/function ChangesCard\([\s\S]*?\n\}\r?\n/)?.[0] ?? "";
  assert.match(changesCard, /text-pen-green/);
  assert.match(changesCard, /text-pen-pink/);
});

test("conversation images open centered lightbox, StepGroup keeps elapsed and uses text-shimmer, !N has tooltip", () => {
  const steps = read("desktop/renderer/src/components/thread-steps.tsx");
  assert.match(steps, /open\(src, alt, path, "lightbox"\)/);
  assert.match(steps, /open\(src, path, path, "lightbox"\)/);
  assert.doesNotMatch(steps, /open\(src, [^)]*"panel"\)/);
  assert.match(steps, /const elapsed = seconds !== null && seconds > 0 \? durationText\(seconds, t\) : null;/);
  assert.doesNotMatch(steps, /\banimate-pulse\b/);
  assert.match(steps, /TEXT_SHIMMER_CLASS_NAME/);
  assert.match(steps, /z-\(--z-raised\)/);

  const app = read("desktop/renderer/src/App.tsx");
  assert.match(app, /turnProcessFolds\(shown, turnOver\)/);
  assert.match(app, /data-testid="turn-prefix-badge"/);
  assert.match(app, /<Tooltip content=\{t\("turnPrefixChanged", \{ count: stats\.diverged \}\)\} side="top">/);
  assert.match(app, /backdropClassName="bg-scrim backdrop-blur-sm"/);

  const markdown = read("desktop/renderer/src/lib/markdown.tsx");
  assert.match(markdown, /data-testid="plain-code-copy"/);
});

test("conversation process rows render at the body font size via CSS class, while metadata stays caption", () => {
  const steps = read("desktop/renderer/src/components/thread-steps.tsx");
  const css = read("desktop/renderer/src/index.css");
  const design = read("design.md");

  // Process rows use a plain CSS rule: `text-body` inside a string merged by tw-merge gets dropped
  // beside `text-muted-foreground`, so these wrappers must carry `thread-process` / `thread-thought`.
  assert.match(steps, /STEP_LINE = "thread-process /);
  for (const testId of ["step-row", "step-group", "thought-status", "thread-reasoning"]) {
    const tag = steps.match(new RegExp(`<div[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? "";
    assert.ok(tag.includes("thread-process"), `${testId} wrapper uses thread-process: ${tag}`);
  }
  const thought = steps.match(/data-testid="thought-text"[\s\S]*?className="([^"]+)"/)?.[1] ?? "";
  assert.ok(thought.includes("thread-thought"), `thought-text uses thread-thought: ${thought}`);
  assert.match(css, /\.thread-process\s*\{\s*font-size:\s*var\(--font-size-body\);/);
  assert.match(css, /\.thread-thought\s*\{\s*font-size:\s*var\(--font-size-body\);/);

  // Reply prose keeps its own font size, and right-hand metadata stays caption.
  assert.match(css, /\.prose\s*\{[^}]*font-size:\s*var\(--text-body\);/);
  assert.match(steps, /data-testid="group-elapsed" className="shrink-0 text-caption/);
  assert.match(design, /过程区主行/);
});
