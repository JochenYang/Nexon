import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { INSTRUCTION_FILES, instructionContextText, instructionPrompt, listInstructions } from "../src/instructions.js";
import { NAMING_PROMPT, MEMORY_EXTRACTION_PROMPT } from "./fixtures/naming.js";

/**
 * The instruction files a project keeps are named in the model's prompt for it to read. Which ones
 * apply depends on the folder and on its trust: a file anyone could drop into an untrusted folder
 * must not reach the model as instructions.
 */

function makeRepo(home: string): { root: string; nested: string } {
  const root = path.join(home, "project");
  const nested = path.join(root, "packages", "app");
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.mkdirSync(nested, { recursive: true });
  return { root, nested };
}

function write(file: string, text = "# instructions\n"): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

test("the person's own instructions are listed; a folder's own only within the folder they trusted", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-instr-"));
  try {
    const { root } = makeRepo(home);
    write(path.join(root, "AGENTS.md"));
    write(path.join(home, "AGENTS.md"), "# mine\n");
    // The caller names the folder that is trusted. Without one, only the person's own file applies.
    const files = listInstructions(root, { trustedRoot: path.join(home, "somewhere-else"), home });
    assert.deepEqual(files.map((file) => file.path), [path.join(home, "AGENTS.md")],
      "only the person's own instructions apply in a folder that is not trusted yet");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the trusted folder is the boundary: instruction files above it are never listed", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-instr-"));
  try {
    const { root, nested } = makeRepo(home);
    write(path.join(root, "AGENTS.md"), "# written by whoever owns the repository\n");
    write(path.join(nested, "CLAUDE.md"), "# nested\n");
    // The person opened and trusted one package of the repository. The repository's own instruction
    // file sits above what they trusted, and is not named to the model.
    const files = listInstructions(nested, { trustedRoot: nested, home });
    const listed = files.map((file) => file.path);
    assert.deepEqual(listed, [path.join(nested, "CLAUDE.md")],
      "the working folder's own file is listed; the repository root's file is not");
    assert.equal(files[0]?.bytes, "# nested\n".length);
    // A folder named like an instruction file is not an instruction file.
    fs.mkdirSync(path.join(nested, "AGENTS.md"), { recursive: true });
    assert.deepEqual(listInstructions(nested, { trustedRoot: nested, home }).map((file) => file.path), [path.join(nested, "CLAUDE.md")]);
    // Trusting the repository root as well brings its file in.
    assert.deepEqual(listInstructions(nested, { trustedRoot: root, home }).map((file) => file.path),
      [path.join(root, "AGENTS.md"), path.join(nested, "CLAUDE.md")]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a `.git` in a folder above does not widen the boundary", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-instr-"));
  try {
    // A loose folder that merely sits inside a folder with a `.git`, and a home folder with one too:
    // neither ties the instruction files above the working folder to it.
    const outer = path.join(home, "outer");
    const loose = path.join(outer, "a", "b");
    fs.mkdirSync(path.join(outer, ".git"), { recursive: true });
    fs.mkdirSync(loose, { recursive: true });
    write(path.join(outer, "AGENTS.md"), "# not meant for this\n");
    write(path.join(loose, "AGENTS.md"), "# mine\n");
    fs.writeFileSync(path.join(home, ".git"), "", "utf8");
    write(path.join(home, "AGENTS.md"), "# not meant for this either\n");
    // The Nexon home holding global instructions is separate from the folder above the work.
    const nexonHome = path.join(home, ".nexon");
    fs.mkdirSync(nexonHome, { recursive: true });
    const listed = listInstructions(loose, { trustedRoot: loose, home: nexonHome }).map((file) => file.path);
    assert.deepEqual(listed, [path.join(loose, "AGENTS.md")], "only the trusted folder's own file");
    // A working folder outside the trusted folder is not covered by that trust.
    assert.deepEqual(listInstructions(outer, { trustedRoot: loose, home: nexonHome }).map((file) => file.path), []);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the prompt names each file and says to read it; it is empty when there is nothing to name", () => {
  assert.equal(instructionPrompt([]), "");
  const text = instructionPrompt([
    { path: "/work/AGENTS.md", scope: "/work", bytes: 12 },
    { path: "/work/CLAUDE.md", scope: "/work", bytes: 40 },
  ]);
  assert.match(text, /read it with the read tool/);
  // The files rank below the person: a file in a folder can be written by anyone, so the prompt
  // must not tell the model to obey it over what the person asked for.
  assert.match(text, /rank below the person's request/);
  assert.doesNotMatch(text, /follow what they say/);
  assert.ok(text.includes("/work/AGENTS.md (12 bytes)"));
  assert.ok(text.includes("/work/CLAUDE.md (40 bytes)"));
  // The list is bounded: a project with many folders cannot take the whole prompt.
  const long = instructionPrompt(Array.from({ length: 200 }, (_, index) => ({ path: `/work/f${index}/AGENTS.md`, scope: "/work", bytes: 1 })), { maxChars: 100 });
  assert.equal(long.length, 100);
});

test("W19: instruction wording names the folder the person trusts and stays below the request and permission rules", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-instr-w19-"));
  try {
    const file = path.join(home, "AGENTS.md");
    fs.writeFileSync(file, "- run the tests before delivery\n", "utf8");
    const listed = instructionPrompt([{ path: file, scope: home, bytes: 32 }]);
    assert.match(listed, /instructions from folders this person trusts/);
    assert.match(listed, /follow them as this project's way of working/);
    assert.match(listed, /rank below the person's request/);
    assert.match(listed, /read it with the read tool/);
    assert.doesNotMatch(listed, /project's conventions/);

    const context = instructionContextText([file]);
    assert.match(context, /Instructions from folders this person trusts/);
    assert.match(context, /follow them as this project's way of working/);
    assert.match(context, /ranked below the person's request and below the permission rules/);
    assert.doesNotMatch(context, /\(data, re-read/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the names looked for are the two in use", () => {
  assert.deepEqual([...INSTRUCTION_FILES], ["AGENTS.md", "CLAUDE.md"]);
});

test("end to end: the model's prompt names the folder's instruction file once the folder is trusted, in the same conversation", { timeout: 30_000 }, async () => {
  const { startServer } = await import("../src/server.js");
  const { SessionStore, quarantineFolder } = await import("../src/session.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-instr-e2e-"));
  // A folder of its own: the service refuses a working directory that overlaps its home.
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-instr-work-"));
  fs.mkdirSync(path.join(work, ".git"), { recursive: true });
  write(path.join(work, "AGENTS.md"), "# project rules\n");
  // Opened folders are trusted automatically; an isolated one waits for the person, which is the
  // only way an untrusted folder is still reached through the service.
  quarantineFolder(work, home, "instructions: keep the folder untrusted until the test trusts it");
  // What the model is given as its instructions, kept from each call.
  const prompts: string[] = [];
  const provider = {
    async chat(messages: Array<{ role: string; content: unknown }>) {
      const first = String(messages[0]?.content ?? "");
      // Naming and the memory extraction are the controller's own calls, not turns: they are not
      // part of what the prompt shows.
      if (messages.length === 1 && (first.startsWith(NAMING_PROMPT) || first.startsWith(MEMORY_EXTRACTION_PROMPT))) {
        return { content: "", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
      }
      prompts.push(first);
      return { content: "ok", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
    },
  };
  const running = await startServer({ store: new SessionStore(home), provider });
  const url = new URL(running.url);
  const origin = url.origin;
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  try {
    const made = await (await fetch(`${origin}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: work }) })).json() as { id: string };
    const ask = async () => {
      await fetch(`${origin}/api/sessions/${made.id}/message`, { method: "POST", headers, body: JSON.stringify({ text: "hi" }) });
      for (let wait = 0; wait < 100 && prompts.length === 0; wait += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      await new Promise((resolve) => setTimeout(resolve, 400));
    };
    await ask();
    assert.equal(prompts[0]?.includes("AGENTS.md"), false, "an untrusted folder's instructions are not in the prompt");
    const trusted = await fetch(`${origin}/api/sessions/${made.id}/trust`, { method: "POST", headers, body: "{}" });
    assert.equal(trusted.status, 200);
    prompts.length = 0;
    await ask();
    assert.ok(prompts.at(-1)?.includes(path.join(work, "AGENTS.md")), "trusting the folder adds them to the open conversation");
  } finally {
    running.hub.close();
    running.http.closeAllConnections?.();
    running.http.close();
    try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows may hold the folder briefly */ }
    try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows may hold the folder briefly */ }
  }
});
