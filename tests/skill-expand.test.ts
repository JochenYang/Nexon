import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionController } from "../src/controller.js";
import { SessionStore } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";
import { isNamingCall } from "./fixtures/naming.js";
import { lastPersonText } from "./fixtures/messages.js";

const usage = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 };

function titleFrom(controller: SessionController, text: string): string {
  return (controller as unknown as { titleFrom(text: string): string }).titleFrom(text);
}

/** Keeps every message list it is given, then answers. */
function recordingProvider(seen: ChatMessage[][]): Provider {
  return {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      // Naming is the controller's own call, not a turn: it is neither kept nor answered.
      if (isNamingCall(messages)) return { content: "", toolCalls: [], usage };
      seen.push(messages);
      return { content: "done", toolCalls: [], usage };
    },
  };
}

/** The message the model is being asked to answer now: the last one the person wrote. */
function lastUserText(messages: ChatMessage[]): string {
  return lastPersonText(messages);
}

test("a leading $skill is expanded before the model sees the message; an unknown one is not", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-skill-expand-"));
  const cwd = path.join(home, "workspaces", "abc");
  fs.mkdirSync(path.join(home, "skills", "review"), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(
    path.join(home, "skills", "review", "SKILL.md"),
    "---\nname: review\ndescription: Code review\n---\n\nFollow the checklist.\n",
  );

  const store = new SessionStore(home);
  const record = store.create(cwd, null);
  const seen: ChatMessage[][] = [];
  const controller = new SessionController({ id: record.id, cwd, store, provider: recordingProvider(seen) });
  const send = (text: string) => new Promise<void>((resolve) => {
    const off = controller.subscribe((event) => {
      if (event.type !== "idle") return;
      off();
      resolve();
    });
    controller.send(text);
  });

  try {
    await send("$review src/server.ts");
    const expanded = lastUserText(seen[0] ?? []);
    assert.match(expanded, /Skills: when a request matches a skill's when-to-use/);
    assert.match(expanded, /- review: Code review/);
    assert.match(expanded, /src\/server\.ts/, "the person's own text is kept");
    assert.equal(store.get(record.id)?.title, "src/server.ts", "the picker's $skill prefix is not part of the title");

    // A name nobody defined must reach the model exactly as it was written.
    await send("$nope hello");
    assert.equal(lastUserText(seen[1] ?? []), "$nope hello");
    assert.equal(store.get(record.id)?.title, "src/server.ts", "a later message leaves the session's name alone");
  } finally {
    controller.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a skill, sub-agent or command token written inside a sentence expands in place, keeping the words around it", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-mid-expand-"));
  const cwd = path.join(home, "workspaces", "abc");
  fs.mkdirSync(path.join(home, "skills", "pdf"), { recursive: true });
  fs.mkdirSync(path.join(home, "agents"), { recursive: true });
  fs.mkdirSync(path.join(home, "commands"), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(
    path.join(home, "skills", "pdf", "SKILL.md"),
    "---\nname: pdf\ndescription: Read PDF files\n---\n\nUse the pdf checklist.\n",
  );
  fs.writeFileSync(
    path.join(home, "agents", "advisor.md"),
    "---\nname: advisor\ndescription: Read-only advisor\n---\n\nAdvise on the work.\n",
  );
  fs.writeFileSync(
    path.join(home, "commands", "echo.md"),
    "---\nname: echo\ndescription: Echo args\n---\n\nArgs: $1 / $ARGUMENTS\n",
  );
  fs.writeFileSync(
    path.join(home, "commands", "env.md"),
    "---\nname: env\ndescription: Literal braces only\n---\n\nEnv: ${HOME} and ${foo}\n",
  );
  fs.writeFileSync(
    path.join(home, "commands", "brace.md"),
    "---\nname: brace\ndescription: Positional argument\n---\n\nArgs: ${1}\n",
  );

  const store = new SessionStore(home);
  const record = store.create(cwd, null);
  const seen: ChatMessage[][] = [];
  const controller = new SessionController({ id: record.id, cwd, store, provider: recordingProvider(seen) });
  const send = (text: string) => new Promise<void>((resolve) => {
    const off = controller.subscribe((event) => {
      if (event.type !== "idle") return;
      off();
      resolve();
    });
    controller.send(text);
  });

  try {
    // `让 @agent:advisor 进行复审`: the sub-agent is asked to review, and the sentence keeps its order.
    await send("让 @agent:advisor 进行复审");
    const subagent = lastUserText(seen[0] ?? []);
    assert.match(subagent, /<subagent_request name="advisor">/);
    assert.match(subagent, /subagent_type: "advisor"/);
    assert.match(subagent, /Request:\n让 advisor 进行复审/, "the sentence keeps its words and order");
    assert.equal(subagent.startsWith("<subagent_request"), true, "a mid-sentence sub-agent token still directs the delegation");
    assert.equal(store.get(record.id)?.title, "让 advisor 进行复审", "the picker's @agent: prefix is not part of the title");

    // `用 $pdf 处理这份文档`: the skill's prompt block is added and the sentence stays as written.
    await send("用 $pdf 处理这份文档");
    const skill = lastUserText(seen[1] ?? []);
    assert.match(skill, /Skills: when a request matches a skill's when-to-use/);
    assert.match(skill, /- pdf: Read PDF files/);
    assert.match(skill, /用 pdf 处理这份文档/, "the person's own text is kept in order");

    // `请帮我 /browser 打开 https://example.com`: the words after the command are its arguments,
    // and the words before it stay ahead of the expanded prompt.
    await send("请帮我 /browser 打开 https://example.com");
    const command = lastUserText(seen[2] ?? []);
    assert.match(command, /^请帮我\n\n/);
    assert.match(command, /The person invoked \/browser/);
    assert.match(command, /Instruction: 打开 https:\/\/example\.com/, "the command's arguments are the words after it");

    // A template that reads no arguments still keeps the words on both sides of the token.
    await send("先看一下代码 /init 再改 README");
    const init = lastUserText(seen[3] ?? []);
    assert.match(init, /^先看一下代码\n\n/);
    assert.match(init, /Write an AGENTS\.md file at the root of this project/);
    assert.match(init, /\n\n再改 README$/, "words after a template without placeholders are kept");

    // A `$1` template takes the words after the token as its first argument, not the whole sentence.
    await send("让 /echo 做A 再 做B");
    const echo = lastUserText(seen[4] ?? []);
    assert.match(echo, /^让\n\n/);
    assert.match(echo, /Args: 做A \/ 做A 再 做B/);

    // The page's own actions are only the head of a message: mid-sentence they stay words.
    await send("请 /compact 一下");
    assert.equal(lastUserText(seen[5] ?? []), "请 /compact 一下");

    // A sentence period ends a token; code spans and unknown names are left alone.
    await send("用 $pdf. 处理");
    assert.match(lastUserText(seen[6] ?? []), /用 pdf\. 处理/);
    await send("运行 `echo $pdf` 看看");
    assert.equal(lastUserText(seen[7] ?? []), "运行 `echo $pdf` 看看");
    await send("让 @agent:unknown 看一下");
    assert.equal(lastUserText(seen[8] ?? []), "让 @agent:unknown 看一下");
    const title = (controller as unknown as { titleFrom(text: string): string }).titleFrom("让 @agent:unknown 看一下");
    assert.equal(title, "让 @agent:unknown 看一下", "an unknown sub-agent keeps its prefix in the title");

    // A path, a URL and an unknown name are not tokens: they reach the model as written.
    await send("看一下 /etc/passwd 和 https://example.com/a 以及 $nope");
    assert.equal(lastUserText(seen[9] ?? []), "看一下 /etc/passwd 和 https://example.com/a 以及 $nope");

    // A fence that never closes, a double-backtick span and a four-backtick fence are all code:
    // nothing inside them expands.
    const unclosedFence = "看这段：\n```js\nconst x = $pdf;\n";
    await send(unclosedFence);
    assert.equal(lastUserText(seen[10] ?? []), unclosedFence, "an unclosed fence runs to the end and stays code");
    await send("``用 $pdf 看``");
    assert.equal(lastUserText(seen[11] ?? []), "``用 $pdf 看``", "a double-backtick span stays code");
    const fourFence = "````\n```\n$pdf\n```\n````";
    await send(fourFence);
    assert.equal(lastUserText(seen[12] ?? []), fourFence, "a four-backtick fence keeps its inner backticks");

    // A template whose `${…}` are literals, not placeholders, does not consume the words after it.
    await send("用 /env 做X");
    const env = lastUserText(seen[13] ?? []);
    assert.match(env, /^用\n\n/);
    assert.match(env, /Env: \$\{HOME\} and \$\{foo\}/);
    assert.match(env, /\n\n做X$/, "words after a template with only literal braces are kept");

    // A leading token that names nothing known is the person's own words, not picker syntax.
    assert.equal(titleFrom(controller, "@agent:unknown 看一下"), "@agent:unknown 看一下");
    assert.equal(titleFrom(controller, "/unknown 看一下"), "/unknown 看一下");
    assert.equal(titleFrom(controller, "@agent:advisor 看一下"), "看一下", "a known sub-agent's prefix still goes");

    // A `${1}` placeholder whose argument happens to be the text `${1}` is still a placeholder: the
    // words after the token are not appended a second time.
    await send("用 /brace ${1}");
    assert.equal(lastUserText(seen[14] ?? []), "用\n\n\nArgs: ${1}\n");

    // A CRLF fence that never closes runs to the end and stays code too.
    const crlfFence = "看这段：\r\n```js\r\nconst x = $pdf;\r\n";
    await send(crlfFence);
    assert.equal(lastUserText(seen[15] ?? []), crlfFence, "a CRLF unclosed fence runs to the end");

    // A positional-looking `$1` is not a skill token.
    await send("金额 $1 元");
    assert.equal(lastUserText(seen[16] ?? []), "金额 $1 元");

    // Mid-sentence expansion is for the person's own message only: a report mentioning tokens stays
    // as written.
    const expand = (controller as unknown as { expand(text: string, mid?: boolean): string }).expand.bind(controller);
    assert.equal(expand("提到 /init 和 @agent:advisor", false), "提到 /init 和 @agent:advisor");
    assert.match(expand("提到 /init 和 @agent:advisor", true), /Write an AGENTS\.md/);
  } finally {
    controller.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
