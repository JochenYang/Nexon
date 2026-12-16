import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { PluginError, validateManifest } from "../src/plugins.js";
import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("plugin manifest: interface metadata is parsed, bounded and validated", () => {
  const meta = {
    displayName: "Deploy helper",
    shortDescription: "Ship the app",
    description: "Longer words about deployment.",
    category: "developer-tools",
    capabilities: ["deploy", "inspect", "deploy"],
    defaultPrompt: "Review the last deployment and report anything off.",
    composerIcon: "https://example.test/icon.png",
    logo: "https://example.test/logo.png",
    brandColor: "#3366ff",
    developerName: "Example Co",
    unknownFutureField: "ignored",
  };
  const manifest = validateManifest({ name: "deploy-helper", version: "1.0.0", interface: meta });
  assert.deepEqual(manifest.interface, {
    displayName: "Deploy helper",
    shortDescription: "Ship the app",
    description: "Longer words about deployment.",
    category: "developer-tools",
    capabilities: ["deploy", "inspect"],
    defaultPrompt: "Review the last deployment and report anything off.",
    composerIcon: "https://example.test/icon.png",
    logo: "https://example.test/logo.png",
    brandColor: "#3366ff",
    developerName: "Example Co",
  });
  // A manifest without interface keeps working unchanged.
  assert.equal(validateManifest({ name: "plain", version: "0.1.0" }).interface, undefined);
  // A malformed field is refused with its field name.
  assert.throws(() => validateManifest({ name: "bad", version: "1.0.0", interface: "nope" }), PluginError);
  assert.throws(() => validateManifest({ name: "bad", version: "1.0.0", interface: { brandColor: "blue" } }), /brandColor/);
  assert.throws(() => validateManifest({ name: "bad", version: "1.0.0", interface: { defaultPrompt: "" } }), /defaultPrompt/);
  assert.throws(() => validateManifest({ name: "bad", version: "1.0.0", interface: { capabilities: ["ok", ""] } }), /capabilities/);
});

test("plugin API: the installed plugin row carries its interface metadata for the extensions page", async () => {
  const root = tmp("nexon-plugin-interface-");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(path.join(home, "plugins", "deploy-helper"), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(home, "plugins", "deploy-helper", "plugin.json"), JSON.stringify({
    name: "deploy-helper",
    version: "1.0.0",
    description: "Top level description",
    interface: {
      displayName: "Deploy helper",
      shortDescription: "Ship the app",
      category: "developer-tools",
      defaultPrompt: "Check the deployment.",
      brandColor: "#3366ff",
      developerName: "Example Co",
    },
  }), "utf8");
  const running = await startServer({ store: new SessionStore(home), mcp: false, cwd });
  const url = new URL(running.url);
  try {
    const res = await fetch(`${url.origin}/api/plugins`, {
      headers: { Authorization: `Bearer ${url.searchParams.get("token")}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json() as { plugins: Array<Record<string, unknown>> };
    const row = body.plugins.find((plugin) => plugin.name === "deploy-helper");
    assert.ok(row);
    assert.deepEqual(row.interface, {
      displayName: "Deploy helper",
      shortDescription: "Ship the app",
      category: "developer-tools",
      defaultPrompt: "Check the deployment.",
      brandColor: "#3366ff",
      developerName: "Example Co",
    });
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
