import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { builtinSkills } from "../src/builtin-skills.js";
import { listSkills, searchSkills, skillListPayload, skillPrompt, skillPromptResult, type Skill } from "../src/skills.js";
import { startServer, type RunningServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";

const BUILTIN_NAMES = ["ui-design", "svg-diagram", "gui-drawing", "verify-work", "simplify", "plugin-creator", "github", "nexon-guide", "skill-creator", "pptx", "docx", "xlsx", "pdf"] as const;
const NEW_SETTINGS_KEYS = [
  "skillPresentation",
  "skillPresentationDescription",
  "skillPresentationNameOnly",
  "skillPresentationOmitted",
  "skillPromptDegraded",
  "skillPromptTruncated",
  "skillSearchKeywords",
  "skillSearchKeywordsFallback",
  "skillWhenToUse",
] as const;

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // A leftover temp folder must not fail the run.
    }
  }
});

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function withUserHome<T>(home: string, fn: () => T): T {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return fn();
  } finally {
    if (saved.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = saved.HOME;
    if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = saved.USERPROFILE;
  }
}

function userSkill(index: number, extra: Partial<Skill> = {}): Skill {
  const id = String(index).padStart(2, "0");
  return {
    name: `user-skill-${id}`,
    description: `description for user skill ${index} that is long enough to consume budget characters in the list`,
    path: `/tmp/skills/user-skill-${id}/SKILL.md`,
    dir: `/tmp/skills/user-skill-${id}`,
    source: index % 2 === 0 ? "nexon" : "project",
    body: `body for user skill ${index}`,
    tier: "always",
    whenToUse: `when the task needs user skill ${index}`,
    ...extra,
  };
}

function writeSkillFile(root: string, name: string, frontmatter: string, body: string): void {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\n${frontmatter}\n---\n${body}\n`, "utf8");
}

function assertBuiltinsDescribed(prompt: string): void {
  for (const skill of builtinSkills()) {
    assert.ok(prompt.includes(`- ${skill.name}: ${skill.description}`), `${skill.name} keeps its description`);
    assert.ok(prompt.includes(`[when to use: ${skill.whenToUse}]`), `${skill.name} has its when-to-use line`);
  }
}

test("D1: the built-ins stay with descriptions under a tight budget; cut skills are named; user order holds", () => {
  const builtins = builtinSkills();
  const users = Array.from({ length: 10 }, (_, index) => userSkill(index));
  // A catalogue line no longer repeats its absolute path, so the budget that once cut these ten at
  // 2,400 characters now keeps them by name; 3,480 fits the thirteen built-ins (full descriptions
  // plus routing lines) and the ten-name truncation marker while cutting every user skill.
  const result = skillPromptResult([...users, ...builtins], { maxChars: 3480 });

  assert.ok(result.text.length <= 3480, `tight block length=${result.text.length}`);
  assert.equal(result.truncated, true);
  assertBuiltinsDescribed(result.text);
  for (const name of BUILTIN_NAMES) assert.ok(result.text.includes(name));
  assert.deepEqual(result.omitted, users.map((skill) => skill.name), "every left-out skill is reported in order");
  assert.match(result.text, /skill list truncated/);
  for (const skill of users) {
    assert.ok(result.text.includes(skill.name), `the marker names the cut skill ${skill.name}`);
  }

  // Under a smaller pressure the user skills degrade to names but keep their relative order, and
  // none is left out; the built-ins still carry descriptions.
  const many = Array.from({ length: 40 }, (_, index) => userSkill(index));
  const degraded = skillPromptResult([...many, ...builtins], { contextWindowTokens: 8_000 });
  assert.ok(degraded.text.length <= 4800);
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.truncated, true);
  assert.deepEqual(degraded.omitted, [], "degradation does not drop any skill");
  assertBuiltinsDescribed(degraded.text);
  let last = -1;
  for (const skill of [...many, ...builtins]) {
    const at = degraded.text.indexOf(`- ${skill.name}`);
    assert.ok(at >= 0, `${skill.name} is still in the block`);
    assert.ok(at > last, `${skill.name} keeps its relative order`);
    last = at;
  }

  const api = skillListPayload([...many, ...builtins], { contextWindowTokens: 8_000 });
  assert.equal(api.prompt.truncated, true);
  assert.equal(api.prompt.degraded, true);
  assert.deepEqual(api.prompt.omitted, []);
  for (const name of BUILTIN_NAMES) {
    assert.equal(api.skills.find((skill) => skill.name === name)?.presentation, "description");
  }
  assert.ok(api.skills.filter((skill) => skill.source !== "builtin").some((skill) => skill.presentation === "name-only"));
  for (const skill of many) assert.ok(api.skills.some((row) => row.name === skill.name));
});

test("D3: every line says when to use, the block points to the full body, and presentation is exposed", () => {
  const home = tmp("phase6-d3-home");
  const cwd = tmp("phase6-d3-cwd");
  const root = path.join(home, "skills");
  writeSkillFile(
    root,
    "review",
    "name: review\ndescription: Review a diff\nwhen_to_use: before shipping a change\nkeywords: review, diff",
    "SECRET_BODY_TOKEN",
  );
  writeSkillFile(
    root,
    "notes",
    "name: notes\ndescription: Take notes\nwhenToUse: after a meeting\nsearchKeywords:\n  - notes",
    "NOTE_BODY",
  );
  const parsed = withUserHome(home, () => listSkills({ home, cwd }));
  const review = parsed.find((skill) => skill.name === "review");
  const notes = parsed.find((skill) => skill.name === "notes");
  assert.equal(review?.whenToUse, "before shipping a change");
  assert.deepEqual(review?.searchKeywords, ["review", "diff"]);
  assert.equal(notes?.whenToUse, "after a meeting");
  assert.deepEqual(notes?.searchKeywords, ["notes"]);

  const prompt = skillPrompt([...parsed, ...builtinSkills()]);
  assert.match(prompt, /load the full body with skill_search before following it/);
  assert.ok(!prompt.includes("SECRET_BODY_TOKEN"), "the body is still not injected");
  for (const line of prompt.split("\n").filter((row) => row.startsWith("- "))) {
    assert.match(line, /\[when to use: .+\]/, `line lacks when-to-use: ${line}`);
  }
  assert.ok(prompt.includes("[when to use: before shipping a change]"));
  assert.ok(prompt.includes("[when to use: after a meeting]"));

  // Deterministic bytes for an unchanged catalogue within the window.
  const list = [...parsed, ...builtinSkills()];
  assert.equal(skillPrompt(list, { contextWindowTokens: 200_000 }), skillPrompt(list, { contextWindowTokens: 200_000 }));
  const payload = skillListPayload(list, { contextWindowTokens: 200_000 });
  assert.ok(payload.skills.every((skill) => skill.presentation === "description"));
  assert.equal(payload.prompt.truncated, false);
  assert.equal(payload.prompt.degraded, false);
  assert.deepEqual(payload.prompt.omitted, []);
  const builtin = payload.skills.find((skill) => skill.source === "builtin");
  assert.ok(builtin && builtin.whenToUse.length > 0 && builtin.searchKeywords.length > 0);
});

test("D2: Chinese queries reach built-ins, unrelated Chinese stays empty, and English ranking is unchanged", () => {
  const builtins = builtinSkills();
  const expected: Array<[string, string]> = [
    ["界面设计", "ui-design"],
    ["帮我做一个网页", "ui-design"],
    ["画图", "gui-drawing"],
    ["流程图", "svg-diagram"],
    ["验证", "verify-work"],
    ["简化", "simplify"],
  ];
  for (const [query, name] of expected) {
    assert.equal(searchSkills(builtins, { query })[0]?.name, name, `${query} finds ${name}`);
  }
  for (const query of ["今天天气怎么样", "写一首诗", "数据库迁移", "图书馆"]) {
    assert.deepEqual(searchSkills(builtins, { query }).map((skill) => skill.name), [], `${query} matches nothing`);
  }
  assert.deepEqual(searchSkills(builtins, { name: "ui-design" }).map((skill) => skill.name), ["ui-design"]);
  assert.deepEqual(searchSkills(builtins, { query: "ui-design" }).map((skill) => skill.name), ["ui-design"]);

  const custom: Skill[] = [
    { ...userSkill(0, { name: "deploy-app", description: "Ship the web app", body: "run the deploy script" }) },
    { ...userSkill(1, { name: "pdf-tools", description: "Extract text from PDF", body: "deploy notes are unrelated" }) },
  ];
  assert.deepEqual(searchSkills(custom, { query: "deploy" }).map((skill) => skill.name), ["deploy-app", "pdf-tools"]);
  assert.deepEqual(searchSkills(custom, { query: "pdf" }).map((skill) => skill.name), ["pdf-tools"]);

  const keywords = skillListPayload(builtins).skills;
  for (const name of BUILTIN_NAMES) {
    const skill = keywords.find((row) => row.name === name);
    assert.ok(skill && skill.searchKeywords.length > 0, `${name} exposes search keywords`);
    assert.ok(skill.searchKeywords.some((word) => /[\u4e00-\u9fff]/.test(word)), `${name} has Chinese keywords`);
  }
});

test("skill routes expose presentation, truncation state and search keywords", async () => {
  const root = tmp("phase6-api");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  // Isolate the user home so a skill installed under ~/.agents/skills on this machine cannot
  // replace a built-in with the same name and change what this test sees.
  const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const running: RunningServer = await startServer({ store: new SessionStore(home), cwd, mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}` };
  try {
    const res = await fetch(`${url.origin}/api/skills`, { headers });
    assert.equal(res.status, 200);
    const body = await res.json() as {
      skills: Array<{ name: string; presentation?: string; searchKeywords?: string[]; whenToUse?: string }>;
      prompt: { truncated?: boolean; degraded?: boolean; omitted?: string[] };
    };
    assert.ok(Array.isArray(body.skills));
    for (const name of BUILTIN_NAMES) {
      const row = body.skills.find((skill) => skill.name === name);
      assert.ok(row, `missing builtin ${name}`);
      assert.ok(row.presentation === "description" || row.presentation === "name-only");
      assert.ok(Array.isArray(row.searchKeywords) && row.searchKeywords.length > 0);
      assert.ok(typeof row.whenToUse === "string" && row.whenToUse.length > 0);
    }
    assert.equal(typeof body.prompt.truncated, "boolean");
    assert.equal(typeof body.prompt.degraded, "boolean");
    assert.ok(Array.isArray(body.prompt.omitted));
  } finally {
    if (savedHome.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome.HOME;
    if (savedHome.USERPROFILE === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedHome.USERPROFILE;
    running.hub.close();
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
  }
});

test("the six settings dictionaries carry the skills presentation and keyword strings", async () => {
  const { SETTINGS_LOCALES, SETTINGS_STRINGS } = await import("../desktop/renderer/src/settings/strings.js");
  assert.deepEqual([...SETTINGS_LOCALES], ["en", "zh-CN", "ja", "ko", "fr", "es"]);
  for (const locale of SETTINGS_LOCALES) {
    const table = SETTINGS_STRINGS[locale] as Record<string, string>;
    for (const key of NEW_SETTINGS_KEYS) {
      assert.ok(typeof table[key] === "string" && table[key].trim().length > 0, `${locale}.${key}`);
    }
    assert.match(table.skillPromptDegraded ?? "", /\{names\}/, `${locale} names the degraded skills`);
    assert.match(table.skillPromptTruncated ?? "", /\{names\}/, `${locale} names the left-out skills`);
  }
});
