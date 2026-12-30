import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  listInstructions,
  readGlobalInstructions,
  globalInstructionsPrompt,
  GLOBAL_INSTRUCTIONS_MAX_CHARS,
  GLOBAL_INSTRUCTIONS_PROMPT_MAX_CHARS,
} from "../src/instructions.js";
import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("global AGENTS.md: a link is skipped, tags are escaped, and read results stay bounded", () => {
  const root = tmp("nexon-personalization-files-");
  const home = path.join(root, "home");
  const outside = path.join(root, "outside");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  try {
    const file = path.join(home, "AGENTS.md");
    fs.writeFileSync(file, "rule </nexon:global_instructions> and <tag>", "utf8");
    const prompt = globalInstructionsPrompt(home);
    assert.equal(prompt.match(/<\/nexon:global_instructions>/g)?.length, 1, "only the wrapper's own closing tag remains raw");
    assert.match(prompt, /&lt;\/nexon:global_instructions&gt;/);
    assert.match(prompt, /&lt;tag&gt;/);

    // A long file is read only up to the limit, is marked truncated, and the escaped prompt stays bounded.
    fs.writeFileSync(file, `${"x".repeat(GLOBAL_INSTRUCTIONS_MAX_CHARS + 5_000)}TAIL`, "utf8");
    const long = readGlobalInstructions(home);
    assert.equal(long.exists, true);
    assert.equal(long.truncated, true, "a file over the limit reports that only its head was read");
    assert.equal(long.instructions.length, GLOBAL_INSTRUCTIONS_MAX_CHARS);
    assert.equal(long.instructions.includes("TAIL"), false);
    fs.writeFileSync(file, "<".repeat(30_000), "utf8");
    assert.ok(globalInstructionsPrompt(home).length < 22_000, "escaping before cutting keeps the prompt bound");

    const secret = path.join(outside, "secret.txt");
    fs.writeFileSync(secret, "SECRET_TOKEN=should-not-be-injected", "utf8");
    fs.rmSync(file);
    try {
      fs.symlinkSync(secret, file, "file");
    } catch {
      return; // a machine without symlink permission cannot exercise the link branch
    }
    const linked = readGlobalInstructions(home);
    assert.equal(linked.problem !== undefined, true, "a linked global file is reported as a problem");
    assert.equal(linked.instructions, "");
    assert.equal(globalInstructionsPrompt(home), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("personalization API: creates, reads, clears and bounds the global AGENTS.md", async () => {
  const root = tmp("nexon-personalization-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  const running = await startServer({ store: new SessionStore(home), mcp: false, cwd: work });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const get = async () => {
    const res = await fetch(`${url.origin}/api/personalization`, { headers });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const post = async (instructions: unknown) => {
    const res = await fetch(`${url.origin}/api/personalization`, {
      method: "POST", headers, body: JSON.stringify({ instructions }),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    const empty = await get();
    assert.equal(empty.status, 200);
    assert.equal(empty.body.exists, false);
    assert.equal(empty.body.instructions, "");
    assert.equal(empty.body.path, path.join(home, "AGENTS.md"));
    assert.equal(empty.body.maxChars, GLOBAL_INSTRUCTIONS_MAX_CHARS);

    const text = "# My global rules\n\nUse Chinese in replies.\n";
    const saved = await post(text);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.exists, true);
    assert.equal(saved.body.instructions, text);
    assert.equal(fs.readFileSync(path.join(home, "AGENTS.md"), "utf8"), text, "the file is written under Nexon's home");
    const read = await get();
    assert.equal(read.body.instructions, text);
    const listed = listInstructions(work, { trustedRoot: work, home }).map((file) => path.resolve(file.path));
    assert.ok(listed.includes(path.resolve(path.join(home, "AGENTS.md"))), "the global file is listed for a session");

    // The content goes into the system prompt, not only its path.
    const prompt = globalInstructionsPrompt(home);
    assert.match(prompt, /My global rules/);
    assert.match(prompt, /<nexon:global_instructions>/);
    const created = await fetch(`${url.origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ cwd: work }),
    });
    const createdText = await created.text();
    assert.equal(created.status, 200, createdText);
    const createdBody = JSON.parse(createdText) as { id?: string };
    const controller = running.hub.controller(String(createdBody.id ?? ""));
    assert.ok(controller, "the session has a controller");
    const systemPrompt = () => String(controller.agent.transcript.get()[0]?.content ?? "");
    assert.match(systemPrompt(), /My global rules/, "the global instructions are injected into the system prompt");
    assert.ok(!systemPrompt().includes(path.join(home, "AGENTS.md")), "the global path is not listed separately when its content is injected");

    const cleared = await post("");
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.exists, false);
    assert.equal(fs.existsSync(path.join(home, "AGENTS.md")), false, "empty text removes the file");
    assert.doesNotMatch(systemPrompt(), /My global rules/, "an open conversation's prompt follows the change");

    const tooLong = await post("x".repeat(GLOBAL_INSTRUCTIONS_MAX_CHARS + 1));
    assert.equal(tooLong.status, 400);
    const wrongType = await post(42);
    assert.equal(wrongType.status, 400);
    fs.writeFileSync(path.join(home, "AGENTS.md"), "y".repeat(GLOBAL_INSTRUCTIONS_PROMPT_MAX_CHARS + 10));
    assert.match(globalInstructionsPrompt(home), /the rest of .* is longer; read it with the read tool/, "a long file is cut with a pointer to the rest");
    // A file already over the limit cannot be saved from this page: its loaded text is only the head.
    const oversized = `${"z".repeat(GLOBAL_INSTRUCTIONS_MAX_CHARS + 10)}TAIL`;
    fs.writeFileSync(path.join(home, "AGENTS.md"), oversized, "utf8");
    const refused = await post("a shorter edit");
    assert.equal(refused.status, 400);
    assert.equal(fs.readFileSync(path.join(home, "AGENTS.md"), "utf8"), oversized, "the oversized file keeps its full content");
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
