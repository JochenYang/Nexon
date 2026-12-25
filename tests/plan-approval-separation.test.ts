import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionController } from "../src/controller.js";
import { SessionStore, trustFolder } from "../src/session.js";
import { storedApprovalGrants } from "../src/approval-grants.js";
import type { Provider } from "../src/provider.js";
import type { ModelReply } from "../src/types.js";

const quiet: Provider = {
  async chat(): Promise<ModelReply> {
    return { content: "", toolCalls: [], usage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0 } };
  },
};

test("approving a plan records only the plan snapshot, never a tool grant or policy", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-plan-grant-"));
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(work, { recursive: true });
  trustFolder(work, home);
  const store = new SessionStore(home);
  const record = store.create(work);
  store.patch(record.id, { mode: "plan" });
  const controller = new SessionController({ id: record.id, cwd: record.cwd, store, provider: quiet });
  try {
    const result = controller.actOnPlan("approve", {
      id: "plan-1",
      title: "Plan",
      body: "# Plan\n\n1. Do the thing.",
      steps: ["Do the thing"],
    });
    assert.equal(result.ok, true);
    assert.equal(storedApprovalGrants(home).grants.length, 0, "a plan approval writes no standing approval");
    assert.equal(controller.activeSessionGrants().length, 0, "nor a session grant");
    const settingsFile = path.join(home, "settings.json");
    const settings = fs.existsSync(settingsFile)
      ? JSON.parse(fs.readFileSync(settingsFile, "utf8")) as { data?: { tool_policies?: unknown } }
      : {};
    assert.equal(settings.data?.tool_policies ?? null, null, "nor a per-tool policy");
  } finally {
    controller.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
