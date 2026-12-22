import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { WebHub } from "../src/server.js";
import { SessionStore, loadSettings, saveSettings } from "../src/session.js";
import { resolveReasoning } from "../src/provider.js";
import { getProvider, saveProvider } from "../src/providers/store.js";
import type { Config } from "../src/types.js";

/**
 * A new desktop session must request the provider's own default model. The saved settings model is
 * only the fallback, and the legacy no-provider path keeps its old behaviour.
 */

function tmpHome(prefix = "nexon-session-model-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function stateModel(home: string, cwd: string): { session: string; overview: unknown } {
  const hub = new WebHub({ store: new SessionStore(home) });
  const record = hub.store.create(cwd);
  const controller = hub.controller(record.id);
  assert.ok(controller, "the hub opened the session");
  try {
    return { session: String(controller.state().model ?? ""), overview: hub.overview(cwd).model };
  } finally {
    controller.close();
  }
}

/** A session whose model comes from a provider profile, opened the way the service opens one. */
function sessionOn(home: string, cwd: string): ReturnType<WebHub["controller"]> {
  const hub = new WebHub({ store: new SessionStore(home) });
  const controller = hub.controller(hub.store.create(cwd).id);
  assert.ok(controller, "the hub opened the session");
  return controller;
}

test("the levels a model was said to have travel with its session, and a saved level outside them is not sent", () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-levels-cwd-"));
  try {
    const provider = saveProvider(home, {
      name: "Levels",
      protocol: "openai-chat",
      apiBase: "https://levels.example.test/v1",
      models: [
        { id: "high-only", efforts: ["high"] },
        { id: "any-level" },
        { id: "no-levels", efforts: [] },
      ],
    });
    saveSettings({ provider: provider.id, model: "high-only", reasoning_effort: "xhigh" }, home);
    const narrow = sessionOn(home, cwd);
    try {
      const cfg = narrow.agent.cfg as Config & { reasoningEfforts?: string[] };
      assert.deepEqual(cfg.reasoningEfforts, ["high"], "the session is told what its model has");
      assert.equal(cfg.reasoningEffort, "xhigh", "what was saved is kept");
      assert.equal(resolveReasoning(cfg), undefined, "and left out of the request instead of being refused");
      narrow.configure("reasoning_effort", "high");
      assert.equal(resolveReasoning(narrow.agent.cfg), "high");
      // The levels follow the model when the session changes it: one that has every level is asked
      // for whatever is saved, and one that has few is not asked for what it lacks.
      narrow.configure("model", "any-level");
      narrow.configure("reasoning_effort", "xhigh");
      assert.equal(resolveReasoning(narrow.agent.cfg), "xhigh", "a model said to have every level is asked for the saved one");
      narrow.configure("model", "high-only");
      assert.equal(resolveReasoning(narrow.agent.cfg), undefined, "and one that lacks it is not");
    } finally {
      narrow.close();
    }

    // A model that was not said to lack any level is asked for whatever was saved.
    saveSettings({ provider: provider.id, model: "any-level", reasoning_effort: "xhigh" }, home);
    const any = sessionOn(home, cwd);
    try {
      assert.equal(resolveReasoning(any.agent.cfg), "xhigh");
    } finally {
      any.close();
    }

    // An empty list is a real answer: the model has no levels, so nothing is sent.
    saveSettings({ provider: provider.id, model: "no-levels", reasoning_effort: "high" }, home);
    const none = sessionOn(home, cwd);
    try {
      const cfg = none.agent.cfg as Config & { reasoningEfforts?: string[] };
      assert.deepEqual(cfg.reasoningEfforts, [], "an empty list travels with the session");
      assert.equal(resolveReasoning(cfg), undefined, "and no level is sent for a model that has none");
      none.configure("model", "any-level");
      none.configure("reasoning_effort", "high");
      assert.equal(resolveReasoning(none.agent.cfg), "high", "a model said to have every level still sends it");
      none.configure("model", "no-levels");
      assert.equal(resolveReasoning(none.agent.cfg), undefined, "switching back to a model with none sends nothing");
    } finally {
      none.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("model default clears the session's effort and does not fall back to config.json for a new session", () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-effort-cwd-"));
  try {
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ reasoningEffort: "high" }), "utf8");
    // The page's "model default" choice, saved as an empty value: it overrides the config file.
    saveSettings({ reasoning_effort: "" }, home);
    const session = sessionOn(home, cwd);
    assert.ok(session);
    try {
      assert.equal(session.agent.cfg.reasoningEffort, undefined, "an empty saved value does not inherit config.json's level");
      assert.equal(resolveReasoning(session.agent.cfg), undefined, "so the request carries no reasoning parameter");

      session.configure("reasoning_effort", "high");
      assert.equal(resolveReasoning(session.agent.cfg), "high");
      session.configure("reasoning_effort", "");
      assert.equal(session.agent.cfg.reasoningEffort, undefined, "model default clears the open session's level");
      assert.equal(resolveReasoning(session.agent.cfg), undefined);
    } finally {
      session.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the context drawer labels the system prompt and skips image payloads when counting tokens", () => {
  const home = tmpHome("nexon-session-summary-");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-summary-cwd-"));
  try {
    const provider = saveProvider(home, {
      name: "Summary",
      protocol: "openai-chat",
      apiBase: "https://summary.example.test/v1",
      models: [{ id: "summary-model" }],
    });
    saveSettings({ provider: provider.id, model: "summary-model" }, home);
    const session = sessionOn(home, cwd);
    try {
      const first = session.context().items[0];
      assert.equal(first?.kind, "system", "the system prompt is not a note");

      session.agent.transcript.append({
        role: "user",
        content: [
          { type: "text", text: "with image" },
          { type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(20_000) } },
        ],
      });
      const item = session.context().items.find((row) => row.text.includes("with image"));
      assert.ok(item);
      assert.ok(item.chars < 1000, "the base64 payload is not counted as text");
      assert.ok(item.tokens < 250);
    } finally {
      session.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("switching the model on an open session changes the request body and context window", async () => {
  const home = tmpHome("nexon-session-switch-");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-switch-cwd-"));
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      requests.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n');
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const provider = saveProvider(home, {
      name: "Switch",
      protocol: "openai-chat",
      apiBase: `http://127.0.0.1:${port}/v1`,
      models: [
        { id: "old", contextWindow: 1000 },
        { id: "new", contextWindow: 2000 },
        { id: "plain" },
      ],
    });
    saveSettings({ provider: provider.id, model: "old", auto_compact: false }, home);
    const session = sessionOn(home, cwd);
    try {
      assert.equal(session.agent.cfg.contextWindow, 1000, "the session starts on the old model's window");
      session.configure("model", "new");
      assert.equal(session.agent.cfg.model, "new");
      assert.equal(session.agent.cfg.contextWindow, 2000, "the window follows the new model");

      await session.agent.send("hi");
      assert.equal(requests.length, 1);
      assert.equal(JSON.parse(requests[0]).model, "new", "the request carries the new model");

      session.configure("model", "plain");
      assert.notEqual(session.agent.cfg.contextWindow, 2000, "a model without a window restores the configured default");
      assert.doesNotThrow(() => session.configure("model", "not-in-the-profile"));
      assert.equal(session.agent.cfg.model, "not-in-the-profile");
    } finally {
      session.close();
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a model said not to take images keeps an image upload as a degraded path reference; one that was not said either way takes it", () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-images-cwd-"));
  // One pixel, as a PNG.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  const provider = saveProvider(home, {
    name: "Inputs",
    protocol: "openai-chat",
    apiBase: "https://inputs.example.test/v1",
    models: [{ id: "text-only", inputs: ["text"] }, { id: "sees", inputs: ["text", "image"] }, { id: "unsaid" }],
  });
  try {
    saveSettings({ provider: provider.id, model: "text-only" }, home);
    const textOnly = sessionOn(home, cwd);
    try {
      const item = textOnly.addAttachment("dot.png", png.toString("base64"), "image/png");
      assert.equal(item.kind, "image", "the upload is kept, not rejected");
      assert.equal(item.degraded_reason, "model_does_not_accept_image");
      assert.equal(textOnly.attachments().items.length, 1, "the upload stays in the store");
      assert.equal(textOnly.attachments().items[0].degraded_reason, "model_does_not_accept_image");
      assert.deepEqual(textOnly.attachments().pending, [item.id], "the degraded upload is still pending");
    } finally {
      textOnly.close();
    }

    for (const model of ["sees", "unsaid"]) {
      saveSettings({ provider: provider.id, model }, home);
      const session = sessionOn(home, cwd);
      try {
        const item = session.addAttachment("dot.png", png.toString("base64"), "image/png");
        assert.equal(item.kind, "image", model);
        assert.equal(item.degraded_reason, undefined, model);
        assert.deepEqual(session.attachments().pending, [item.id], model);
      } finally {
        session.close();
      }
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a new session uses the provider default model, and the page reports the same name", () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-model-cwd-"));
  try {
    const provider = saveProvider(home, {
      name: "Default Model Provider",
      protocol: "openai-chat",
      apiBase: "https://provider.example.test/v1",
      models: [{ id: "provider-default" }, { id: "other-model" }],
      defaultModel: "provider-default",
    });
    saveSettings({ provider: provider.id, model: "settings/model" }, home);

    const model = stateModel(home, cwd);
    assert.equal(model.session, "provider-default");
    assert.equal(model.overview, "provider-default");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("without a provider default, the saved settings model is used", () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-model-cwd-"));
  try {
    const provider = saveProvider(home, {
      name: "No Default",
      protocol: "openai-chat",
      apiBase: "https://no-default.example.test/v1",
      models: [{ id: "first-model" }],
    });
    saveSettings({ provider: provider.id, model: "settings/model" }, home);

    const model = stateModel(home, cwd);
    assert.equal(model.session, "settings/model");
    assert.equal(model.overview, "settings/model");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("with no default and no settings model, the first enabled profile model is used", () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-model-cwd-"));
  try {
    const provider = saveProvider(home, {
      name: "First Enabled",
      protocol: "openai-chat",
      apiBase: "https://first-enabled.example.test/v1",
      models: [{ id: "off-model", enabled: false }, { id: "first-model" }],
    });
    saveSettings({ provider: provider.id }, home);

    const model = stateModel(home, cwd);
    assert.equal(model.session, "first-model");
    assert.equal(model.overview, "first-model");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("with no providers, the legacy saved model is unchanged", () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-model-cwd-"));
  try {
    saveSettings({ model: "settings/model" }, home);
    const model = stateModel(home, cwd);
    assert.equal(model.session, "settings/model");
    assert.equal(model.overview, "settings/model");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a session names the provider profile it sends to, and keeps it when the default changes", () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-model-cwd-"));
  try {
    const first = saveProvider(home, {
      name: "First",
      protocol: "openai-chat",
      apiBase: "https://first.example.test/v1",
      models: [{ id: "first-model" }],
    });
    const second = saveProvider(home, {
      name: "Second",
      protocol: "openai-chat",
      apiBase: "https://second.example.test/v1",
      models: [{ id: "second-model" }],
    });
    saveSettings({ provider: second.id, model: "second-model" }, home);

    const hub = new WebHub({ store: new SessionStore(home) });
    const controller = hub.controller(hub.store.create(cwd).id);
    assert.ok(controller, "the hub opened the session");
    try {
      // The same model id can exist on another profile, so the page needs the profile to know
      // whether a model may be handed to this session.
      assert.equal(controller.state().provider_id, second.id);
      saveSettings({ provider: first.id, model: "first-model" }, home);
      assert.equal(controller.state().provider_id, second.id, "an open session keeps its provider");
      assert.equal(controller.state().model, "second-model");
    } finally {
      controller.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("switching the model in an open conversation leaves the saved default and provider default untouched", () => {
  const home = tmpHome();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-session-model-cwd-"));
  try {
    const provider = saveProvider(home, {
      name: "Fixed Default",
      protocol: "openai-chat",
      apiBase: "https://fixed.example.test/v1",
      models: [{ id: "default-model" }, { id: "other-model" }],
      defaultModel: "default-model",
    });
    saveSettings({ provider: provider.id, model: "default-model" }, home);
    const session = sessionOn(home, cwd);
    try {
      session.configure("model", "other-model");
      assert.equal(session.agent.cfg.model, "other-model", "the open conversation switches");
      assert.equal(getProvider(home, provider.id)?.defaultModel, "default-model", "the provider's default model is untouched");
      assert.equal(loadSettings(home).model, "default-model", "the saved default is untouched");
      const next = sessionOn(home, cwd);
      try {
        assert.equal(next.agent.cfg.model, "default-model", "a new conversation still starts on the saved default");
      } finally {
        next.close();
      }
    } finally {
      session.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the worker model and provider settings are saved and can be cleared", () => {
  const home = tmpHome();
  try {
    saveSettings({ worker_model: "cheap/model", worker_provider: "worker-profile" }, home);
    const saved = loadSettings(home);
    assert.equal(saved.worker_model, "cheap/model");
    assert.equal(saved.worker_provider, "worker-profile");

    saveSettings({ worker_model: null, worker_provider: null }, home);
    const cleared = loadSettings(home);
    assert.equal(cleared.worker_model, undefined);
    assert.equal(cleared.worker_provider, undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
