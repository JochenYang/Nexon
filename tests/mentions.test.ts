import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { SessionController } from "../src/controller.js";
import { extractMentionedPaths, formatMentionedFilesHint, stripMentionedFilesHint } from "../src/mentions.js";
import { SessionStore, trustFolder } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import {
  deriveMentionFolders,
  findMentionMatch,
  insertMentionToken,
} from "../desktop/renderer/src/lib/mentions.js";

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

class IdleProvider implements Provider {
  async chat(_messages: ChatMessage[]): Promise<ModelReply> {
    return { content: "ok", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 } };
  }
}

test("mentions (renderer helpers): detects @ at word start, skips emails, derives folders and inserts cleanly", () => {
  assert.deepEqual(findMentionMatch("@", 1), { query: "", start: 0, end: 1 });
  assert.deepEqual(findMentionMatch("check @src/ap", 13), { query: "src/ap", start: 6, end: 13 });
  assert.deepEqual(findMentionMatch("line1\n@foo", 10), { query: "foo", start: 6, end: 10 });
  assert.equal(findMentionMatch("email user@example.com", 22), null);
  assert.equal(findMentionMatch("foo@bar", 7), null);
  assert.equal(findMentionMatch("@@foo", 5), null);
  assert.deepEqual(findMentionMatch("read @a.ts and b.ts", 10), { query: "a.ts", start: 5, end: 10 });

  const folders = deriveMentionFolders([
    "src/a.ts",
    "src/sub/b.ts",
    "src/sub/c.ts",
    "desktop/renderer/src/App.tsx",
    "README.md",
  ], "src", 8);
  assert.deepEqual(folders, ["src/", "src/sub/", "desktop/renderer/src/"]);

  const inline = insertMentionToken("check @sr please", { query: "sr", start: 6, end: 9 }, "@src/index.ts");
  assert.deepEqual(inline, { text: "check @src/index.ts please", caret: 20 });

  const atEnd = insertMentionToken("read @a", { query: "a", start: 5, end: 7 }, "@app.ts");
  assert.deepEqual(atEnd, { text: "read @app.ts ", caret: 13 });

  const subagent = insertMentionToken("check tests @ex", { query: "ex", start: 12, end: 15 }, "@agent:explore");
  assert.deepEqual(subagent, { text: "check tests @agent:explore ", caret: 27 }, "a picked sub-agent stays where it was typed");
  const midSentence = insertMentionToken("让 @ad 进行复审", { query: "ad", start: 2, end: 5 }, "@agent:advisor");
  assert.deepEqual(midSentence, { text: "让 @agent:advisor 进行复审", caret: 17 }, "the words after the token keep their order");
  const nextLine = insertMentionToken("第一行\n@ad\n第三行", { query: "ad", start: 4, end: 7 }, "@agent:advisor");
  assert.deepEqual(nextLine, { text: "第一行\n@agent:advisor\n第三行", caret: 18 }, "a newline after the token is kept as it was");
});

test("mentions (backend): extracts safe paths and formats hint", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-mentions-"));
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, ".nexon"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir, ".env"), "SECRET=1\n", "utf8");
    fs.writeFileSync(path.join(dir, "secrets.json"), "{}\n", "utf8");
    fs.writeFileSync(path.join(dir, ".nexon", "internal.json"), "{}\n", "utf8");

    const extracted = extractMentionedPaths(
      "mail a@b.com @agent:explore @src/app.ts, @src/ @../out @/etc/passwd @C:\\win @~/.ssh @.env @secrets.json @.nexon/internal.json @src/app.ts。",
    );
    assert.deepEqual(extracted, ["src/app.ts", "src"]);

    const hint = formatMentionedFilesHint(
      "Inspect @src/app.ts, @src/, @missing.ts, @.env and @secrets.json",
      dir,
    );
    assert.ok(hint);
    assert.match(hint, /<mentioned_files>/);
    assert.match(hint, /- src\/app\.ts \(file\)/);
    assert.match(hint, /- src\/ \(directory\)/);
    assert.doesNotMatch(hint, /missing\.ts/);
    assert.doesNotMatch(hint, /\.env/);
    assert.doesNotMatch(hint, /secrets\.json/);
    assert.doesNotMatch(hint, /export const x = 1/, "hint never inlines file contents");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("mentions (backend): symlinks escaping the workspace are not reported", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-mentions-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-mentions-out-"));
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir, ".env"), "SECRET=1\n", "utf8");
    fs.writeFileSync(path.join(outside, "leak.txt"), "outside\n", "utf8");
    try {
      fs.symlinkSync(path.join(outside, "leak.txt"), path.join(dir, "escape.txt"));
      fs.symlinkSync(path.join(dir, ".env"), path.join(dir, "env-link.txt"));
    } catch (err) {
      t.skip(`file symlinks are unavailable here: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const hint = formatMentionedFilesHint("Inspect @src/app.ts, @escape.txt and @env-link.txt", dir);
    assert.ok(hint);
    assert.match(hint, /- src\/app\.ts \(file\)/);
    assert.doesNotMatch(hint, /escape\.txt/);
    assert.doesNotMatch(hint, /env-link\.txt/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("mentions (backend): a directory junction escaping the workspace is not reported", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-mentions-junction-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-mentions-junction-out-"));
  try {
    fs.writeFileSync(path.join(outside, "leak.txt"), "outside\n", "utf8");
    const link = path.join(dir, "escape");
    try {
      fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
      t.skip(`directory links are unavailable here: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const hint = formatMentionedFilesHint("Inspect @escape/leak.txt", dir);
    assert.equal(hint, null, "a path through a junction outside the workspace is not hinted");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("mentions (backend): guard folders and credentials are refused whatever their case, depth or stream", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-mentions-guard-"));
  try {
    fs.mkdirSync(path.join(dir, "src", ".nexon"), { recursive: true });
    fs.mkdirSync(path.join(dir, ".NEXON"), { recursive: true });
    fs.mkdirSync(path.join(dir, ".NEXON-SESSION"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir, "src", ".nexon", "internal.json"), "{}\n", "utf8");
    fs.writeFileSync(path.join(dir, ".NEXON", "token.json"), "{}\n", "utf8");
    fs.writeFileSync(path.join(dir, ".NEXON-SESSION", "state.json"), "{}\n", "utf8");
    fs.writeFileSync(path.join(dir, ".env"), "SECRET=1\n", "utf8");

    const hint = formatMentionedFilesHint(
      "look at @src/app.ts, @.NEXON/token.json, @.NEXON-SESSION, @src/.nexon/internal.json and @.env",
      dir,
    );
    assert.ok(hint, "the ordinary file is still hinted");
    assert.match(hint, /- src\/app\.ts \(file\)/);
    assert.doesNotMatch(hint, /\.NEXON/, "a guard folder is refused whatever case it is spelled in");
    assert.doesNotMatch(hint, /\.nexon\//, "a guard folder is refused at any depth, not only at the top");
    assert.doesNotMatch(hint, /\.env/, "a credential file is refused");

    if (process.platform !== "win32") {
      t.skip("alternate data streams exist only on Windows");
      return;
    }
    const stream = formatMentionedFilesHint("look at @.env::$DATA", dir);
    assert.ok(stream === null || !/\.env/.test(stream), "an alternate data stream of a credential file is refused");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("mentions (backend): a drive-root cwd still reports mentioned files inside it", (t) => {
  const root = path.parse(process.cwd()).root;
  let dir: string;
  try {
    dir = fs.mkdtempSync(path.join(root, "nexon-mentions-root-"));
  } catch (err) {
    t.skip(`cannot create a folder at the drive root: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const x = 1;\n", "utf8");
    const rel = path.relative(root, path.join(dir, "src", "app.ts")).replace(/\\/g, "/");
    const hint = formatMentionedFilesHint(`Look at @${rel}`, root);
    assert.ok(hint, "the drive root as cwd still finds files under it");
    assert.match(hint, /src\/app\.ts \(file\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("mentions (backend): stripMentionedFilesHint removes only the trailing hint block", () => {
  const text = "Look at @src/main.ts\n\n<mentioned_files>\n- src/main.ts (file)\n</mentioned_files>";
  assert.equal(stripMentionedFilesHint(text), "Look at @src/main.ts");
  assert.equal(stripMentionedFilesHint("plain text"), "plain text");
  assert.equal(
    stripMentionedFilesHint("prefix\n\n<mentioned_files>unclosed"),
    "prefix\n\n<mentioned_files>unclosed",
  );
});

test("controller.expand: adds <mentioned_files> only in trusted folders and preserves clean user text", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-mentions-ctrl-"));
  const home = path.join(dir, "home");
  const cwd = path.join(dir, "work");
  fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "src", "main.ts"), "console.log(1);\n", "utf8");
  const store = new SessionStore(home);
  try {
    const rec = store.create(cwd);
    const untrusted = new SessionController({ id: rec.id, cwd, store, provider: new IdleProvider() });
    try {
      const expand = (untrusted as unknown as { expand: (text: string) => string }).expand.bind(untrusted);
      assert.equal(expand("Look at @src/main.ts"), "Look at @src/main.ts", "untrusted folder skips hint");
    } finally {
      untrusted.close();
    }

    trustFolder(cwd, home);
    const trusted = new SessionController({ id: rec.id, cwd, store, provider: new IdleProvider() });
    try {
      const expand = (trusted as unknown as { expand: (text: string) => string }).expand.bind(trusted);
      const expanded = expand("Look at @src/main.ts");
      assert.match(expanded, /^Look at @src\/main\.ts\n\n<mentioned_files>/);
      assert.match(expanded, /- src\/main\.ts \(file\)/);
      assert.doesNotMatch(expanded, /console\.log\(1\)/);
    } finally {
      trusted.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("controller.retract: a message still matches when a mentioned file changes later", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-mentions-retract-"));
  const home = path.join(dir, "home");
  const cwd = path.join(dir, "work");
  fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
  const file = path.join(cwd, "src", "main.ts");
  fs.writeFileSync(file, "console.log(1);\n", "utf8");
  const store = new SessionStore(home);
  try {
    const rec = store.create(cwd);
    trustFolder(cwd, home);
    const controller = new SessionController({ id: rec.id, cwd, store, provider: new IdleProvider() });
    try {
      const idle = new Promise<void>((resolve) => {
        const off = controller.subscribe((ev) => {
          if (ev.type === "idle") {
            off();
            resolve();
          }
        });
      });
      assert.equal(controller.send("Look at @src/main.ts").result, "sent");
      await idle;
      // Drop the line identity so retract falls back to comparing the message text.
      const items = controller.agent.transcript.get();
      controller.agent.transcript.replaceAll(items.map((item) => {
        if (item.role !== "user" || item.line === undefined) return item;
        const { line: _line, ...rest } = item;
        return rest;
      }));
      fs.rmSync(file);
      const result = await controller.retract(1, undefined, { files: false });
      assert.equal(result.ok, true, result.error);
    } finally {
      controller.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("mentions wiring: api wrapper, composer mutual exclusion and all 6 locales are present", () => {
  const api = fs.readFileSync(path.join(REPO_ROOT, "desktop/renderer/src/api.ts"), "utf8");
  assert.match(api, /mentionFiles:\s*\(cwd: string, q = "", limit = 30\)/);
  assert.match(api, /\/api\/files\?cwd=/);

  const composer = fs.readFileSync(path.join(REPO_ROOT, "desktop/renderer/src/components/agents/conversation-composer.tsx"), "utf8");
  assert.match(composer, /import \{ MentionPanel \} from "@\/components\/mention-panel"/);
  assert.match(composer, /slashMatch \? null : findMentionMatch\(draft, fullDraftCaret\)/);
  assert.match(composer, /setMentionDismissed\(mentionKey\)/);

  const i18n = fs.readFileSync(path.join(REPO_ROOT, "desktop/renderer/src/i18n.tsx"), "utf8");
  for (const key of ["mentionFiles:", "mentionFolders:", "mentionSubagents:", "mentionNoMatches:", "mentionLoading:", "mentionNoWorkspace:", "mentionHint:"]) {
    assert.equal(i18n.split(key).length - 1, 6, `${key} present in all 6 locales`);
  }
});
