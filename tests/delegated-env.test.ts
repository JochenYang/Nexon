import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Agent } from "../src/agent.js";
import type { Provider } from "../src/provider.js";
import { saveProvider } from "../src/providers/store.js";
import { saveSettings } from "../src/session.js";
import type { ModelReply } from "../src/types.js";

/**
 * Which secret-shaped environment names reach a bash-started sub-agent. Only the profiles a child
 * can actually choose are let through, and the legacy key only when there is no profile at all.
 */

function reply(text: string | null, toolCalls: ModelReply["toolCalls"] = []): ModelReply {
  return { content: text, toolCalls, usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
}

function home(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-delegated-env-"));
}

let sessions = 0;

interface Probe {
  home: string;
  work: string;
  providerId?: string;
  apiKeyEnv?: string;
  env: Record<string, string>;
  variable: string;
}

/** Run one bash call under the Agent's delegation environment and return the tool result. */
async function probe(opts: Probe): Promise<string> {
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(opts.env)) {
    previous.set(name, process.env[name]);
    process.env[name] = value;
  }
  const sessionDir = path.join(opts.home, `session-${sessions++}`);
  try {
    let calls = 0;
    let toolText = "";
    const provider: Provider = {
      async chat(messages): Promise<ModelReply> {
        calls += 1;
        if (calls === 1) {
          return reply(null, [{
            id: "c1",
            name: "bash",
            arguments: {
              command: `printf 'VALUE=%s' "\${${opts.variable}-unset}"`,
              description: "probe the environment",
            },
          }]);
        }
        toolText = messages
          .filter((message) => message.role === "tool")
          .map((message) => String(message.content ?? ""))
          .join("\n");
        return reply("done");
      },
    };
    const agent = new Agent({
      sessionDir,
      task: "probe the environment",
      provider,
      home: opts.home,
      ...(opts.providerId ? { providerId: opts.providerId } : {}),
      configOverride: {
        workdir: opts.work,
        model: "probe-model",
        apiKeyEnv: opts.apiKeyEnv ?? "NEXON_PROBE_NO_KEY",
        stallThreshold: 0,
        maxTurns: 3,
      },
    });
    const result = await agent.run();
    assert.equal(result.status, "done");
    return toolText;
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("a session's own profile key is not handed to a delegated run", async () => {
  const dir = home();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-delegated-work-"));
  try {
    saveProvider(dir, {
      id: "default-profile", name: "Default", protocol: "openai-chat",
      apiBase: "https://default.example.test/v1", pinned: true, models: [{ id: "default-model" }],
    });
    saveProvider(dir, {
      id: "session-profile", name: "Session", protocol: "openai-chat",
      apiBase: "https://session.example.test/v1", keyRef: "env:SESSION_ONLY_KEY",
      confirmKeyRedirect: true, models: [{ id: "session-model" }],
    });
    const text = await probe({
      home: dir,
      work,
      providerId: "session-profile",
      env: { SESSION_ONLY_KEY: "own-secret" },
      variable: "SESSION_ONLY_KEY",
    });
    assert.match(text, /VALUE=unset/, "a child cannot choose the parent session's profile");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("the legacy key is released only when the home has no profile at all", async () => {
  const without = home();
  const withOne = home();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-delegated-work-"));
  try {
    const passThrough = await probe({
      home: without,
      work,
      apiKeyEnv: "LEGACY_ONLY_KEY",
      env: { LEGACY_ONLY_KEY: "legacy-secret" },
      variable: "LEGACY_ONLY_KEY",
    });
    assert.match(passThrough, /VALUE=legacy-secret/, "no profile means the legacy key is the child's only credential");

    saveProvider(withOne, {
      id: "only-profile", name: "Only", protocol: "openai-chat",
      apiBase: "https://only.example.test/v1", models: [{ id: "only-model" }],
    });
    const withheld = await probe({
      home: withOne,
      work,
      apiKeyEnv: "LEGACY_ONLY_KEY",
      env: { LEGACY_ONLY_KEY: "legacy-secret" },
      variable: "LEGACY_ONLY_KEY",
    });
    assert.match(withheld, /VALUE=unset/, "a child with a profile never falls back to the legacy key");
  } finally {
    fs.rmSync(without, { recursive: true, force: true });
    fs.rmSync(withOne, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("a disabled profile's key is not handed to a delegated run", async () => {
  const dir = home();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-delegated-work-"));
  try {
    saveProvider(dir, {
      id: "off-profile", name: "Off", protocol: "openai-chat",
      apiBase: "https://off.example.test/v1", keyRef: "env:DISABLED_ONLY_KEY", enabled: false,
      confirmKeyRedirect: true, models: [{ id: "off-model" }],
    });
    // A hand-edited override that names the disabled profile: a run would refuse it, so its key
    // must not travel either.
    saveSettings({ subagent_overrides: { explore: { provider: "off-profile" } } }, dir);
    const text = await probe({
      home: dir,
      work,
      env: { DISABLED_ONLY_KEY: "disabled-secret" },
      variable: "DISABLED_ONLY_KEY",
    });
    assert.match(text, /VALUE=unset/, "a disabled profile cannot be used, so its key is not needed");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});
