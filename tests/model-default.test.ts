import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function read(relative: string): string {
  return fs.readFileSync(path.join(ROOT, relative), "utf8");
}

/**
 * The default model configured in Settings is what new conversations start with. Picking another
 * model inside an open conversation changes that conversation only; it must never rewrite the
 * saved default or the provider's default model.
 */
test("composer model pick in an open conversation never writes the default model", () => {
  const app = read("desktop/renderer/src/App.tsx");
  const body = app.match(/const pickModel = useCallback\(async[\s\S]*?\n  \}, \[[^\]]*\]\);/)?.[0] ?? "";
  assert.ok(body.length > 0, "the composer's pickModel callback exists");

  const sessionBranch = body.slice(body.indexOf("if (sessionId)"), body.indexOf("setDraftModel({ providerId, model })"));
  assert.ok(sessionBranch.length > 0, "the open-conversation branch is present");
  assert.match(sessionBranch, /api\.config\(sessionId, "model"/, "the pick applies to the open conversation");
  assert.equal(sessionBranch.includes("setDefaultModel"), false, "the open-conversation branch never writes a provider default");
  assert.equal(sessionBranch.includes('change("model"'), false, "the open-conversation branch never writes the saved model");
  assert.equal(sessionBranch.includes('change("provider"'), false, "the open-conversation branch never writes the saved provider");

  const draftBranch = body.slice(body.indexOf("setDraftModel({ providerId, model })"));
  assert.ok(draftBranch.length > 0, "the blank-page branch is present");
  assert.equal(draftBranch.includes("setDefaultModel"), false, "the blank page never writes the supplier default");
  assert.equal(draftBranch.includes('change("model"'), false, "the blank page never writes the saved model");
  assert.equal(draftBranch.includes('change("provider"'), false, "the blank page never writes the saved provider");

  const create = app.match(/const create = useCallback\(async[\s\S]*?\n  \}, \[[^\]]*\]\);/)?.[0] ?? "";
  assert.ok(create.length > 0, "the create callback exists");
  assert.match(create, /if \(draftModel\)[\s\S]*api\.config\(made\.id, "model"/, "the blank-page draft model is applied to the new conversation only");
});

test("the new conversation page is a centered composer with a directory row and no slogan cards", () => {
  const app = read("desktop/renderer/src/App.tsx");
  assert.equal(app.includes("empty-principles"), false, "the principle cards are gone");
  assert.equal(app.includes("BrandMarkLarge"), false, "the large slogan lockup is gone");
  assert.match(app, /data-testid="empty-state"[\s\S]*data-testid="empty-brand"/, "a small brand mark stays above the composer");
  assert.match(app, /data-testid="composer-project-picker"/, "the blank page picks the project folder");
  assert.match(app, /data-testid="composer-directory-path"/, "the current directory is shown under the composer");
  assert.match(app, /api\.saveSetting\("recent_project", project \?\? ""\)/, "the recent project is remembered across restarts");
  assert.match(app, /\{sessionId \? \(\s*<header data-testid="thread-header"/, "the conversation header stays off the blank page");
  assert.match(app, /<BrandMark className="size-20 -mx-4" \/>/, "the blank-page brand mark is large and optically aligned with the wordmark");
  assert.match(app, /data-testid="empty-greeting"[\s\S]*t\(greeting\.key as never\)/, "a single-sentence time-based greeting sits above the composer");
  assert.match(app, /text-\[length:clamp\(22px,2\.6vw,30px\)\]/, "the blank-page greeting scales like a headline");
  assert.match(app, /pb-\[11dvh\]/, "the blank-page stack sits higher than the vertical centre");
  const main = read("desktop/app-main.js");
  assert.match(main, /createWindow\(address\);/, "startup always opens the blank page and never restores the last conversation");
  const sidebar = read("desktop/renderer/src/sidebar.tsx");
  assert.equal(sidebar.includes("new-task-projects"), false, "the sidebar new-task picker popup is gone");
  assert.equal(sidebar.includes("new-task-filter"), false, "nor its project search field");
  assert.match(sidebar, /data-testid={`nav-\$\{id\}`}/, "the navigation renders its registered destinations");
  assert.match(sidebar, /\bnew: \{[^\n]*onSelect: \(\) => onNew\(\) \}/, "New task opens the blank page directly");
  const footer = app.slice(app.indexOf("data-testid=\"empty-state\""), app.indexOf("data-testid=\"composer-directory\""));
  assert.equal(footer.includes("welcomeTagline"), false, "no slogan text sits on the empty page");
});

test("a scrollable transcript grows in only when the previous view had none", () => {
  const scroller = read("desktop/renderer/src/components/agents/message-scroller.tsx");
  assert.match(scroller, /scrollable && !lastScrollableRef\.current && !reduceRef\.current/, "the entrance runs only when the transcript becomes scrollable");
  assert.match(scroller, /clipPath: "inset\(100% 0 0 0\)"/, "the scroller reveals itself from its bottom edge");
  assert.match(scroller, /viewport\.clientHeight === 0\) lastScrollableRef\.current = false/, "hiding the scroller resets the entrance state");
  const rail = read("desktop/renderer/src/components/motion/preview-rail.tsx");
  assert.match(rail, /\{ scaleX: 0 \}/, "rail ticks start collapsed at their left edge");
  assert.match(rail, /delay: entranceSettled \? 0 : Math\.min\(index, 16\) \* 0\.022/, "ticks grow in with a stagger on entrance");
});

test("the blank-page greeting follows the local hour", async () => {
  const { greetingKeys, greetingSlot } = await import("../desktop/renderer/src/lib/greeting.js");
  const at = (hour: number, day = 1) => new Date(2026, 0, day, hour, 30);
  assert.equal(greetingSlot(at(5)), "early");
  assert.equal(greetingSlot(at(8)), "early");
  assert.equal(greetingSlot(at(9)), "morning");
  assert.equal(greetingSlot(at(11)), "morning");
  assert.equal(greetingSlot(at(12)), "noon");
  assert.equal(greetingSlot(at(13)), "noon");
  assert.equal(greetingSlot(at(14)), "afternoon");
  assert.equal(greetingSlot(at(17)), "afternoon");
  assert.equal(greetingSlot(at(18)), "evening");
  assert.equal(greetingSlot(at(22)), "evening");
  assert.equal(greetingSlot(at(23)), "night");
  assert.equal(greetingSlot(at(4)), "night");
  assert.equal(greetingKeys(at(9)).key, "greeting_morning");
});

test("the models settings page default model never rewrites an open conversation", () => {
  const models = read("desktop/renderer/src/settings/pages/models.tsx");
  const body = models.match(/const applyDefaultModel = async[\s\S]*?\n  \};/)?.[0] ?? "";
  assert.ok(body.length > 0, "applyDefaultModel exists");
  assert.match(body, /api\.setDefaultModel\(providerId, modelId \|\| null\)/, "the page saves the default on the profile");
  assert.equal(body.includes("api.config(session.id"), false, "changing the default does not switch an open conversation");
});
