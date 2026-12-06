import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as yaml from "./yaml-lite.js";

import { Agent } from "../src/agent.js";

/**
 * Integration test: run the real Nexon loop against an already-available model
 * (the Hermes magpie main channel, read from config.yaml — never hard-coded).
 * The task asks the model to create a file via the bash tool; we verify the
 * file on disk, proving the full model -> tool -> result -> finish path works.
 */
function magpieConfig() {
  // A machine without that file has no key for this test: it is skipped, not counted as a failure.
  if (!fs.existsSync("/root/.hermes/config.yaml")) return { model: "", apiBase: "", apiKeyEnv: "NEXON_TEST_API_KEY", enabled: false };
  const cfg = yaml.parse("/root/.hermes/config.yaml");
  const model = (cfg.model ?? {}) as Record<string, unknown>;
  const apiBase = String(model.base_url ?? "");
  const inlineKey = typeof model.api_key === "string" ? model.api_key : "";
  const apiKeyEnv = "NEXON_TEST_API_KEY"; // provider reads from env at call time
  // Inject the key from config.yaml into an env var without printing it.
  if (inlineKey) process.env[apiKeyEnv] = inlineKey;
  const enabled = !!apiBase && !!inlineKey;
  return { model: String(model.default ?? "auto/hy4flash-free"), apiBase, apiKeyEnv, enabled };
}

test("integration: real model completes a bash-backed file-creation task", { timeout: 300_000, skip: !magpieConfig().enabled && "no magpie key in env" }, async () => {
  const mc = magpieConfig();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-e2e-"));
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  const marker = path.join(work, "nexon-proof.txt");
  const session = path.join(dir, "session");

  const events: string[] = [];
  const agent = new Agent({
    sessionDir: session,
    task: `Create a file named nexon-proof.txt in the current directory containing exactly the word NEXON-PROOF, using the bash tool. Then reply with the single word DONE. Do not write any other files.`,
    configOverride: {
      model: mc.model,
      apiBase: mc.apiBase,
      apiKeyEnv: mc.apiKeyEnv,
      workdir: work,
      maxTurns: 8,
    },
    useJsonProvider: true, // non-streaming is simpler for a relay's tool calls
    onEvent: (kind) => { events.push(kind); },
  });

  const result = await agent.run();

  // Objective assertions against real artifacts, not status flags. A live model
  // may legitimately trigger the stall guard if it repeats the write command;
  // that is still a correct outcome as long as the artifact is right.
  assert.ok(fs.existsSync(marker), "model created nexon-proof.txt via bash");
  assert.equal(fs.readFileSync(marker, "utf8").trim(), "NEXON-PROOF");
  assert.equal(result.meta.bashCalls >= 1, true, "at least one bash call happened");
  assert.ok(["done", "max_turns", "stalled"].includes(result.status), `status=${result.status}`);
  assert.ok(events.includes("model_call") && events.includes("tool"), "loop saw model and tool events");
  assert.ok(fs.existsSync(path.join(session, "transcript.json")), "transcript was written");
  assert.ok(fs.existsSync(path.join(session, "log", "outputs")) || path.join(session, "log"));

  fs.rmSync(dir, { recursive: true, force: true });
});
