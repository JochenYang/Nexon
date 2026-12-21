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

  const sessionBranch = body.slice(body.indexOf("if (sessionId)"), body.indexOf("// No conversation yet"));
  assert.ok(sessionBranch.length > 0, "the open-conversation branch is present");
  assert.match(sessionBranch, /api\.config\(sessionId, "model"/, "the pick applies to the open conversation");
  assert.equal(sessionBranch.includes("setDefaultModel"), false, "the open-conversation branch never writes a provider default");
  assert.equal(sessionBranch.includes('change("model"'), false, "the open-conversation branch never writes the saved model");
  assert.equal(sessionBranch.includes('change("provider"'), false, "the open-conversation branch never writes the saved provider");

  const defaultBranch = body.slice(body.indexOf("// No conversation yet"));
  assert.ok(defaultBranch.length > 0, "the blank-page branch is present");
  assert.match(defaultBranch, /api\.setDefaultModel\(providerId, model\)/, "only the blank page writes the default");
  assert.match(defaultBranch, /change\("model", model\)/);
});

test("the models settings page default model never rewrites an open conversation", () => {
  const models = read("desktop/renderer/src/settings/pages/models.tsx");
  const body = models.match(/const applyDefaultModel = async[\s\S]*?\n  \};/)?.[0] ?? "";
  assert.ok(body.length > 0, "applyDefaultModel exists");
  assert.match(body, /api\.setDefaultModel\(providerId, modelId \|\| null\)/, "the page saves the default on the profile");
  assert.equal(body.includes("api.config(session.id"), false, "changing the default does not switch an open conversation");
});
