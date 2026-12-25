import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  PLUGIN_LIMITS,
  PluginError,
  installPlugin,
  listPlugins,
  pluginContributions,
  pluginsPath,
  previewPlugin,
  readPluginManifest,
  removePlugin,
  setPluginEnabled,
} from "../src/plugins.js";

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

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

interface Sandbox {
  root: string;
  home: string;
  cwd: string;
}

function sandbox(): Sandbox {
  const root = tmpDir("plugins");
  const home = path.join(root, "home");
  const cwd = path.join(root, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, home, cwd };
}

function writeText(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function writeJson(file: string, value: unknown): void {
  writeText(file, `${JSON.stringify(value, null, 2)}\n`);
}

function makePlugin(dir: string, manifest: unknown, files: Record<string, string> = {}): string {
  writeJson(path.join(dir, "plugin.json"), manifest);
  for (const [rel, text] of Object.entries(files)) {
    writeText(path.join(dir, ...rel.split("/")), text);
  }
  return dir;
}

function stateOf(home: string): unknown {
  return JSON.parse(fs.readFileSync(pluginsPath(home), "utf8"));
}

/** Creates a file symlink, or a directory junction when a file link is not permitted. */
function makeLink(target: string, link: string, kind: "file" | "directory"): boolean {
  try {
    fs.symlinkSync(target, link, kind === "directory" ? "junction" : "file");
    return true;
  } catch {
    try {
      fs.symlinkSync(target, link, kind === "directory" ? "dir" : "file");
      return true;
    } catch {
      return false;
    }
  }
}

function assertPluginError(run: () => unknown, status: number, includes?: string): PluginError {
  let caught: PluginError | null = null;
  try {
    run();
  } catch (err) {
    assert.ok(err instanceof PluginError, `expected PluginError, got ${String(err)}`);
    caught = err;
  }
  assert.ok(caught !== null, `expected a PluginError(${status})`);
  assert.equal(caught.status, status);
  if (includes !== undefined) {
    assert.ok(
      caught.message.includes(includes),
      `expected message to include ${JSON.stringify(includes)}, got: ${caught.message}`,
    );
  }
  return caught;
}

async function assertRejectsWithStatus(
  run: Promise<unknown>,
  status: number,
  includes?: string,
): Promise<PluginError> {
  let caught: PluginError | null = null;
  try {
    await run;
  } catch (err) {
    assert.ok(err instanceof PluginError, `expected PluginError, got ${String(err)}`);
    caught = err;
  }
  assert.ok(caught !== null, `expected a PluginError(${status})`);
  assert.equal(caught.status, status);
  if (includes !== undefined) {
    assert.ok(
      caught.message.includes(includes),
      `expected message to include ${JSON.stringify(includes)}, got: ${caught.message}`,
    );
  }
  return caught;
}

function names(dir: string): string[] {
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

test("plugins: manifest validation names the offending field and ignores unknown fields", () => {
  const dir = tmpDir("plugins-manifest");
  const invalid: Array<{ field: string; manifest: unknown }> = [
    { field: '"name"', manifest: { version: "1.0.0" } },
    { field: '"name"', manifest: { name: "bad name", version: "1.0.0" } },
    { field: '"name"', manifest: { name: "-leading", version: "1.0.0" } },
    { field: '"version"', manifest: { name: "ok" } },
    { field: '"version"', manifest: { name: "ok", version: "" } },
    { field: '"version"', manifest: { name: "ok", version: "x".repeat(65) } },
    { field: '"description"', manifest: { name: "ok", version: "1", description: 5 } },
    { field: '"description"', manifest: { name: "ok", version: "1", description: "x".repeat(501) } },
    { field: '"mcpServers"', manifest: { name: "ok", version: "1", mcpServers: [] } },
    { field: '"mcpServers.srv"', manifest: { name: "ok", version: "1", mcpServers: { srv: "nope" } } },
    { field: '"skills"', manifest: { name: "ok", version: "1", skills: "skills" } },
    { field: '"skills[0]"', manifest: { name: "ok", version: "1", skills: [1] } },
    { field: '"skills[0]"', manifest: { name: "ok", version: "1", skills: [""] } },
    { field: '"skills[0]"', manifest: { name: "ok", version: "1", skills: ["../outside"] } },
    { field: '"skills[0]"', manifest: { name: "ok", version: "1", skills: ["a/../../b"] } },
    { field: '"skills[0]"', manifest: { name: "ok", version: "1", skills: ["x".repeat(201)] } },
    { field: '"skills"', manifest: { name: "ok", version: "1", skills: new Array(33).fill("a") } },
    { field: '"commands[0]"', manifest: { name: "ok", version: "1", commands: ["/abs"] } },
    { field: '"commands[0]"', manifest: { name: "ok", version: "1", commands: ["\\abs"] } },
    { field: '"hooks[0]"', manifest: { name: "ok", version: "1", hooks: ["C:\\guard.json"] } },
    { field: '"hooks[1]"', manifest: { name: "ok", version: "1", hooks: ["guard.json", 2] } },
  ];
  for (const { field, manifest } of invalid) {
    writeJson(path.join(dir, "plugin.json"), manifest);
    const err = assertPluginError(() => readPluginManifest(dir), 400);
    assert.ok(err.message.startsWith("plugin.json: "), `prefix missing: ${err.message}`);
    assert.ok(err.message.includes(field), `expected ${field} in: ${err.message}`);
  }

  writeJson(path.join(dir, "plugin.json"), { name: "not-an-object", version: "1", ignored: true });
  const manifest = readPluginManifest(dir);
  assert.deepEqual(manifest, { name: "not-an-object", version: "1" });

  writeJson(path.join(dir, "plugin.json"), {
    name: "ok",
    version: "1.2.3",
    description: "desc",
    mcpServers: { srv: { command: "node", args: [] } },
    skills: ["skills"],
    commands: ["commands"],
    hooks: ["hooks/guard.json"],
    unknown: { nested: true },
  });
  assert.deepEqual(readPluginManifest(dir), {
    name: "ok",
    version: "1.2.3",
    description: "desc",
    mcpServers: { srv: { command: "node", args: [] } },
    skills: ["skills"],
    commands: ["commands"],
    hooks: ["hooks/guard.json"],
  });

  fs.unlinkSync(path.join(dir, "plugin.json"));
  assertPluginError(() => readPluginManifest(dir), 400, "plugin.json");

  writeText(path.join(dir, "plugin.json"), "{not json");
  assertPluginError(() => readPluginManifest(dir), 400, "invalid JSON");

  writeJson(path.join(dir, "plugin.json"), []);
  assertPluginError(() => readPluginManifest(dir), 400, "JSON object");
});

test("plugins: lists user plugins then project plugins, sorted, project blocked until trusted", () => {
  const { home, cwd } = sandbox();
  makePlugin(path.join(home, "plugins", "zeta"), { name: "zeta", version: "1.0.0" });
  makePlugin(path.join(home, "plugins", "alpha"), {
    name: "alpha",
    version: "2.0.0",
    description: "first alphabetically",
  });
  makePlugin(path.join(cwd, ".nexon", "plugins", "beta"), { name: "beta", version: "3.0.0" });

  const untrusted = listPlugins({ home, cwd });
  assert.deepEqual(untrusted.map((plugin) => plugin.name), ["alpha", "zeta", "beta"]);
  assert.deepEqual(untrusted.map((plugin) => plugin.scope), ["user", "user", "project"]);
  assert.equal(untrusted[0].version, "2.0.0");
  assert.equal(untrusted[0].description, "first alphabetically");
  assert.equal(untrusted[0].enabled, true);
  assert.equal(untrusted[0].source, "");
  assert.ok(path.isAbsolute(untrusted[0].dir));
  assert.equal(untrusted[2].enabled, false);
  assert.ok(untrusted[2].blocked && untrusted[2].blocked.length > 0);

  const trusted = listPlugins({ home, cwd, trusted: true });
  assert.deepEqual(trusted.map((plugin) => plugin.name), ["alpha", "zeta", "beta"]);
  assert.equal(trusted[2].enabled, true);
  assert.equal(trusted[2].blocked, undefined);
  assert.equal(trusted[2].source, "");

  const emptyHome = path.join(home, "empty");
  const emptyCwd = path.join(home, "empty-project");
  fs.mkdirSync(emptyCwd, { recursive: true });
  assert.deepEqual(listPlugins({ home: emptyHome, cwd: emptyCwd }), []);
});

test("plugins: an untrusted project plugin never shadows a user plugin with the same name", () => {
  const { home, cwd } = sandbox();
  makePlugin(path.join(home, "plugins", "dup"), {
    name: "dup",
    version: "1.0.0",
    description: "the user's own",
  });
  makePlugin(path.join(cwd, ".nexon", "plugins", "dup"), {
    name: "dup",
    version: "9.9.9",
    description: "from the repository",
  });

  const untrusted = listPlugins({ home, cwd });
  assert.equal(untrusted.length, 1);
  assert.equal(untrusted[0].scope, "user");
  assert.equal(untrusted[0].version, "1.0.0");
  assert.equal(untrusted[0].enabled, true);

  const trusted = listPlugins({ home, cwd, trusted: true });
  assert.deepEqual(trusted.map((plugin) => plugin.scope), ["user", "project"]);
  assert.deepEqual(trusted.map((plugin) => plugin.version), ["1.0.0", "9.9.9"]);
  assert.ok(trusted.every((plugin) => plugin.enabled));
});

test("plugins: a broken manifest is listed with blocked and does not hide the others", () => {
  const { home } = sandbox();
  makePlugin(path.join(home, "plugins", "good"), { name: "good", version: "1.0.0" });
  fs.mkdirSync(path.join(home, "plugins", "broken"), { recursive: true });
  writeText(path.join(home, "plugins", "broken", "plugin.json"), "{broken");
  fs.mkdirSync(path.join(home, "plugins", "missing"), { recursive: true });

  const listed = listPlugins({ home, cwd: path.join(home, "nowhere") });
  assert.deepEqual(listed.map((plugin) => plugin.name), ["broken", "good", "missing"]);
  const broken = listed[0];
  assert.equal(broken.enabled, false);
  assert.equal(broken.version, "");
  assert.equal(broken.manifest.name, "broken");
  assert.ok(broken.blocked && broken.blocked.includes("plugin.json"));
  const missing = listed[2];
  assert.equal(missing.enabled, false);
  assert.ok(missing.blocked && missing.blocked.includes("missing"));
  assert.equal(listed[1].enabled, true);
  assert.equal(listed[1].blocked, undefined);
});

test("plugins: state round-trips, preserves the source, and is restricted to the current user", () => {
  const { home } = sandbox();
  makePlugin(path.join(home, "plugins", "alpha"), { name: "alpha", version: "1.0.0" });

  assert.equal(pluginsPath(home), path.join(home, "plugins.json"));
  assert.deepEqual(listPlugins({ home }).map((plugin) => plugin.enabled), [true]);

  setPluginEnabled("alpha", false, { home });
  assert.deepEqual(stateOf(home), { alpha: { enabled: false, source: "" } });
  assert.deepEqual(listPlugins({ home }).map((plugin) => plugin.enabled), [false]);

  setPluginEnabled("alpha", true, { home });
  assert.deepEqual(stateOf(home), { alpha: { enabled: true, source: "" } });
  assert.deepEqual(listPlugins({ home }).map((plugin) => plugin.enabled), [true]);

  if (process.platform !== "win32") {
    assert.equal(fs.statSync(pluginsPath(home)).mode & 0o777, 0o600);
  }
});

test("plugins: a corrupt state file raises 400 instead of resetting every enable flag", () => {
  const { home } = sandbox();
  makePlugin(path.join(home, "plugins", "alpha"), { name: "alpha", version: "1.0.0" });
  const file = pluginsPath(home);

  writeText(file, "{not json");
  assertPluginError(() => listPlugins({ home }), 400, file);
  assertPluginError(() => setPluginEnabled("alpha", false, { home }), 400, file);
  assert.equal(fs.readFileSync(file, "utf8"), "{not json");

  writeText(file, "[]");
  assertPluginError(() => listPlugins({ home }), 400, "JSON object");

  writeText(file, JSON.stringify({ alpha: { enabled: false, source: "somewhere" } }));
  const listed = listPlugins({ home });
  assert.equal(listed[0].enabled, false);
  assert.equal(listed[0].source, "somewhere");
});

test("plugins: preview validates a local folder in place and writes nothing under home", async () => {
  const { root, home } = sandbox();
  const source = path.join(root, "source");
  makePlugin(source, { name: "previewed", version: "1.0.0", skills: ["skills"] }, {
    "skills/SKILL.md": "# skill\n",
    "z.txt": "z",
    "a/nested.txt": "nested",
  });

  const preview = await previewPlugin(source, { home });
  assert.equal(preview.manifest.name, "previewed");
  assert.deepEqual(preview.files, ["a/nested.txt", "plugin.json", "skills/SKILL.md", "z.txt"]);
  assert.deepEqual(fs.readdirSync(home), []);
  assert.equal(fs.existsSync(pluginsPath(home)), false);
});

test("plugins: the preview counts what the source would really contribute", async () => {
  const { root, home } = sandbox();
  const source = path.join(root, "source");
  // `commands` names a folder and `hooks` a file; one of each is missing, and one path is a file
  // where a folder belongs. The installed row counts what resolved, so the preview must too.
  makePlugin(source, {
    name: "counted", version: "1.0.0",
    skills: ["skills", "skills/absent"],
    commands: ["commands", "commands/one.md"],
    hooks: ["hooks/pre.json", "hooks/absent.json"],
  }, {
    "skills/SKILL.md": "# skill\n",
    "commands/one.md": "# command\n",
    "hooks/pre.json": JSON.stringify({ hooks: { SessionStart: [{ command: "echo hi" }] } }),
  });

  const preview = await previewPlugin(source, { home });
  assert.deepEqual(preview.contributes, {
    mcpServers: [],
    skills: ["skills"],
    commands: ["commands"],
    hooks: ["hooks/pre.json"],
    agents: [],
  });
  assert.deepEqual(preview.agentProblems, []);
});

test("plugins: a git source is cloned into a temp folder that is removed again", async () => {
  const { root, home } = sandbox();
  const templateUrl = path.join(root, "template");
  makePlugin(templateUrl, { name: "cloned", version: "2.0.0" }, { "skills/SKILL.md": "# skill\n" });
  const calls: Array<{ url: string; dir: string }> = [];

  const preview = await previewPlugin("https://example.test/plugin.git", {
    home,
    clone: async (url, dir) => {
      calls.push({ url, dir });
      fs.cpSync(templateUrl, dir, { recursive: true });
    },
  });

  assert.equal(preview.manifest.name, "cloned");
  assert.deepEqual(preview.files, ["plugin.json", "skills/SKILL.md"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://example.test/plugin.git");
  assert.ok(path.isAbsolute(calls[0].dir));
  assert.ok(calls[0].dir.startsWith(os.tmpdir()));
  assert.equal(fs.existsSync(calls[0].dir), false, "the clone folder is removed after preview");
  assert.deepEqual(fs.readdirSync(home), []);
});

test("plugins: install copies the plugin, records it switched off with its source, and lists it", async () => {
  const { root, home, cwd } = sandbox();
  const source = path.join(root, "source");
  makePlugin(source, { name: "installed", version: "1.2.3", description: "a plugin" }, {
    "skills/SKILL.md": "# skill\n",
  });

  const result = await installPlugin(source, { home, cwd });
  assert.deepEqual(result, { name: "installed" });

  const target = path.join(home, "plugins", "installed");
  assert.equal(fs.existsSync(path.join(target, "plugin.json")), true);
  assert.equal(fs.existsSync(path.join(target, "skills", "SKILL.md")), true);
  assert.deepEqual(stateOf(home), { installed: { enabled: false, source } });
  assert.deepEqual(names(path.join(home, "plugins")), ["installed"]);

  const listed = listPlugins({ home, cwd });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, "installed");
  assert.equal(listed[0].version, "1.2.3");
  assert.equal(listed[0].description, "a plugin");
  // Installed but off: nothing it contributes runs until the person switches it on.
  assert.equal(listed[0].enabled, false);
  assert.deepEqual(pluginContributions(listed), {
    mcpServers: [], skillRoots: [], commandRoots: [], hookFiles: [], agentRoots: [], runtimePlugins: [],
  });
  assert.equal(listed[0].source, source);
  assert.equal(listed[0].blocked, undefined);
  assert.equal(listed[0].dir, target);

  setPluginEnabled("installed", true, { home, cwd });
  assert.deepEqual(stateOf(home), { installed: { enabled: true, source } });
});

test("plugins: a cloned install drops .git and stores the source without credentials", async () => {
  const { root, home, cwd } = sandbox();
  const template = path.join(root, "template");
  makePlugin(template, { name: "from-git", version: "1.0.0" }, { ".git/config": "[core]\n" });
  const calls: Array<{ url: string; dir: string }> = [];

  await installPlugin("https://user:secret@example.test/plugin.git", {
    home,
    cwd,
    clone: async (url, dir) => {
      calls.push({ url, dir });
      fs.cpSync(template, dir, { recursive: true });
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://user:secret@example.test/plugin.git");
  const target = path.join(home, "plugins", "from-git");
  assert.equal(fs.existsSync(path.join(target, "plugin.json")), true);
  assert.equal(fs.existsSync(path.join(target, ".git")), false);
  assert.deepEqual(stateOf(home), {
    "from-git": { enabled: false, source: "https://example.test/plugin.git" },
  });
  assert.equal(listPlugins({ home, cwd })[0].source, "https://example.test/plugin.git");
});

test("plugins: a cloned install stores the source without its query string or fragment", async () => {
  const { root, home, cwd } = sandbox();
  const template = path.join(root, "template");
  makePlugin(template, { name: "signed", version: "1.0.0" });

  await installPlugin("https://example.test/plugin.git?token=secret-value#frag", {
    home,
    cwd,
    clone: async (_url, dir) => {
      fs.cpSync(template, dir, { recursive: true });
    },
  });

  // A signed link keeps its credential in the query string; the recorded source must not.
  assert.deepEqual(stateOf(home), {
    signed: { enabled: false, source: "https://example.test/plugin.git" },
  });
});

test("plugins: an install after a preview installs those bytes, and a changed source is refused", async () => {
  const { root, home, cwd } = sandbox();
  const source = path.join(root, "source");
  makePlugin(source, { name: "pinned", version: "1.0.0" }, { "skills/SKILL.md": "# skill\n" });

  const preview = await previewPlugin(source, { home });
  assert.match(preview.digest, /^[0-9a-f]{64}$/);

  // The source changes between the two steps, as a moved branch or an edited folder would.
  writeText(path.join(source, "skills", "SKILL.md"), "# a different skill\n");
  await assertRejectsWithStatus(
    installPlugin(source, { home, cwd, expectDigest: preview.digest }),
    409,
    "changed since it was previewed",
  );
  assert.deepEqual(names(path.join(home, "plugins")), [], "a refused install leaves no folder");

  const again = await previewPlugin(source, { home });
  assert.notEqual(again.digest, preview.digest);
  await installPlugin(source, { home, cwd, expectDigest: again.digest });
  assert.equal(
    fs.readFileSync(path.join(home, "plugins", "pinned", "skills", "SKILL.md"), "utf8"),
    "# a different skill\n",
  );
});

test("plugins: an install in progress is not listed as a plugin", async () => {
  const { root, home, cwd } = sandbox();
  const source = path.join(root, "source");
  makePlugin(source, { name: "real", version: "1.0.0" });
  await installPlugin(source, { home, cwd });
  // What `installPlugin` creates next to the final folder while it copies.
  const staging = path.join(home, "plugins", ".staging-abc123");
  fs.mkdirSync(staging, { recursive: true });

  assert.deepEqual(listPlugins({ home, cwd }).map((plugin) => plugin.name), ["real"]);
});

test("plugins: installing the same name twice is 409 and leaves the first install intact", async () => {
  const { root, home } = sandbox();
  const first = path.join(root, "first");
  const second = path.join(root, "second");
  makePlugin(first, { name: "same", version: "1.0.0" }, { "one.txt": "1" });
  makePlugin(second, { name: "same", version: "2.0.0" }, { "two.txt": "2" });

  await installPlugin(first, { home });
  await assertRejectsWithStatus(installPlugin(second, { home }), 409, "already installed");

  assert.deepEqual(names(path.join(home, "plugins")), ["same"]);
  assert.equal(fs.existsSync(path.join(home, "plugins", "same", "one.txt")), true);
  assert.equal(fs.existsSync(path.join(home, "plugins", "same", "two.txt")), false);
  assert.deepEqual(stateOf(home), { same: { enabled: false, source: first } });
});

test("plugins: sources that are neither a local folder nor https are refused with 403", async () => {
  const { home } = sandbox();
  const plainFile = path.join(home, "not-a-folder.txt");
  writeText(plainFile, "x");

  for (const source of [
    "http://example.test/plugin.git",
    "file:///tmp/plugin",
    "git@example.test:owner/repo.git",
    "ssh://example.test/repo",
    plainFile,
    "",
  ]) {
    await assertRejectsWithStatus(installPlugin(source, { home }), 403);
    await assertRejectsWithStatus(previewPlugin(source, { home }), 403);
  }
  assert.deepEqual(names(path.join(home, "plugins")), []);
});

test("plugins: a symlink or junction in the source tree is 400 and leaves no plugin folder", async (t) => {
  const { root, home } = sandbox();
  const source = path.join(root, "source");
  makePlugin(source, { name: "linked", version: "1.0.0" });
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside, { recursive: true });
  writeText(path.join(outside, "secret.txt"), "secret");
  if (!makeLink(outside, path.join(source, "link"), "directory")) {
    t.skip("this account cannot create directory links");
    return;
  }

  await assertRejectsWithStatus(installPlugin(source, { home }), 400, "symlink");
  await assertRejectsWithStatus(previewPlugin(source, { home }), 400, "symlink");
  assert.deepEqual(names(path.join(home, "plugins")), []);
  assert.equal(fs.existsSync(pluginsPath(home)), false);
});

test("plugins: install refuses a manifest path that escapes and names the field", async () => {
  const { root, home } = sandbox();
  const source = path.join(root, "source");
  makePlugin(source, { name: "escaping", version: "1.0.0", skills: ["skills", "../outside"] });

  const err = await assertRejectsWithStatus(installPlugin(source, { home }), 400, '"skills[1]"');
  assert.ok(err.message.includes("relative path"), err.message);
  assert.deepEqual(names(path.join(home, "plugins")), []);

  await assertRejectsWithStatus(previewPlugin(source, { home }), 400, '"skills[1]"');
});

test("plugins: a failed clone is 400 and removes its temporary folder", async () => {
  const { home } = sandbox();
  let cloneDir = "";
  await assertRejectsWithStatus(
    previewPlugin("https://example.test/broken.git", {
      home,
      clone: async (_url, dir) => {
        cloneDir = dir;
        throw new Error("boom");
      },
    }),
    400,
    "could not fetch",
  );
  assert.notEqual(cloneDir, "");
  assert.equal(fs.existsSync(cloneDir), false);
  assert.deepEqual(fs.readdirSync(home), []);
});

test("plugins: an install that fails while recording state leaves no plugin folder", async () => {
  const { root, home } = sandbox();
  const source = path.join(root, "source");
  makePlugin(source, { name: "unlucky", version: "1.0.0" }, { "a.txt": "a" });
  writeText(pluginsPath(home), "{broken");

  await assertRejectsWithStatus(installPlugin(source, { home }), 400, pluginsPath(home));
  assert.deepEqual(names(path.join(home, "plugins")), []);
  assert.equal(fs.readFileSync(pluginsPath(home), "utf8"), "{broken");
});

test("plugins: file count, file size and manifest size limits are enforced through opts.limits", async () => {
  const { root, home } = sandbox();
  const source = path.join(root, "source");
  makePlugin(source, { name: "limited", version: "1.0.0" }, {
    "a.txt": "a",
    "b.txt": "b",
    "c.txt": "c",
  });

  await assertRejectsWithStatus(
    installPlugin(source, { home, limits: { maxFiles: 3 } }),
    400,
    "more than 3 files",
  );
  await assertRejectsWithStatus(
    previewPlugin(source, { home, limits: { maxFiles: 3 } }),
    400,
    "more than 3 files",
  );
  assert.deepEqual(names(path.join(home, "plugins")), []);

  const big = path.join(root, "big");
  makePlugin(big, { name: "big", version: "1.0.0" }, { "data.bin": "x".repeat(300) });
  await assertRejectsWithStatus(
    installPlugin(big, { home, limits: { maxFileBytes: 100 } }),
    400,
    "data.bin",
  );
  await assertRejectsWithStatus(
    previewPlugin(big, { home, limits: { maxManifestBytes: 20 } }),
    400,
    "manifest is larger",
  );
  await assertRejectsWithStatus(
    previewPlugin(source, { home, limits: { maxTotalBytes: 30 } }),
    400,
    "in total",
  );
  assert.deepEqual(names(path.join(home, "plugins")), []);
  assert.equal(PLUGIN_LIMITS.maxFiles, 5000);
});

test("plugins: contributions are ordered, absolute, and exclude disabled, missing and escaping targets", async (t) => {
  const { home, cwd } = sandbox();
  const pluginDir = path.join(home, "plugins", "contrib");
  makePlugin(
    pluginDir,
    {
      name: "contrib",
      version: "1.0.0",
      mcpServers: {
        alpha: { command: "node", args: [] },
        beta: { url: "https://example.test/mcp" },
      },
      // `..` is refused by manifest validation, so an escaping target can only arrive through a
      // link inside the plugin; "linked-skills" below is that case when links are available.
      skills: ["skills", "missing"],
      commands: ["commands"],
      hooks: ["hooks/guard.json", "hooks/absent.json"],
    },
    {
      "skills/SKILL.md": "# skill\n",
      "commands/hello.md": "# hello\n",
      "hooks/guard.json": "{}\n",
    },
  );
  const outside = path.join(home, "plugins", "outside");
  fs.mkdirSync(outside, { recursive: true });
  makePlugin(path.join(home, "plugins", "zpeer"), {
    name: "zpeer",
    version: "1.0.0",
    mcpServers: { zulu: { command: "node" } },
  });

  const linked = makeLink(outside, path.join(pluginDir, "linked-skills"), "directory");
  if (linked) {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    manifest.skills.push("linked-skills");
    writeJson(path.join(pluginDir, "plugin.json"), manifest);
  }

  const contributions = pluginContributions(listPlugins({ home, cwd }));
  // Plugins contribute in name order: "contrib" before "zpeer".
  assert.deepEqual(contributions.mcpServers, [
    { name: "alpha", config: { command: "node", args: [] }, plugin: "contrib" },
    { name: "beta", config: { url: "https://example.test/mcp" }, plugin: "contrib" },
    { name: "zulu", config: { command: "node" }, plugin: "zpeer" },
  ]);
  assert.deepEqual(contributions.skillRoots, [path.join(pluginDir, "skills")]);
  assert.deepEqual(contributions.commandRoots, [path.join(pluginDir, "commands")]);
  assert.deepEqual(contributions.hookFiles, [path.join(pluginDir, "hooks", "guard.json")]);

  setPluginEnabled("contrib", false, { home });
  const disabled = pluginContributions(listPlugins({ home, cwd }));
  assert.deepEqual(disabled.mcpServers, [{ name: "zulu", config: { command: "node" }, plugin: "zpeer" }]);
  assert.deepEqual(disabled.skillRoots, []);
  assert.deepEqual(disabled.commandRoots, []);
  assert.deepEqual(disabled.hookFiles, []);
});

test("plugins: untrusted project plugins contribute nothing even when they are enabled", () => {
  const { home, cwd } = sandbox();
  makePlugin(path.join(cwd, ".nexon", "plugins", "repo"), {
    name: "repo",
    version: "1.0.0",
    mcpServers: { srv: { command: "node" } },
  });

  const untrusted = pluginContributions(listPlugins({ home, cwd }));
  assert.deepEqual(
    untrusted,
    { mcpServers: [], skillRoots: [], commandRoots: [], hookFiles: [], agentRoots: [], runtimePlugins: [] },
  );

  const trusted = pluginContributions(listPlugins({ home, cwd, trusted: true }));
  assert.deepEqual(trusted.mcpServers, [
    { name: "srv", config: { command: "node" }, plugin: "repo" },
  ]);
});

test("plugins: remove deletes the folder and state, while project and unknown names are refused", () => {
  const { home, cwd } = sandbox();
  const pluginDir = path.join(home, "plugins", "alpha");
  makePlugin(pluginDir, { name: "alpha", version: "1.0.0" });
  setPluginEnabled("alpha", false, { home });
  makePlugin(path.join(cwd, ".nexon", "plugins", "beta"), { name: "beta", version: "1.0.0" });

  removePlugin("alpha", { home, cwd });
  assert.equal(fs.existsSync(pluginDir), false);
  assert.deepEqual(stateOf(home), {});
  const afterRemove = listPlugins({ home, cwd });
  assert.deepEqual(afterRemove.map((plugin) => [plugin.name, plugin.scope]), [["beta", "project"]]);

  assertPluginError(() => removePlugin("beta", { home, cwd }), 409, "project plugin");
  assertPluginError(() => setPluginEnabled("beta", true, { home, cwd }), 409, "project plugin");
  assert.equal(fs.existsSync(path.join(cwd, ".nexon", "plugins", "beta")), true);

  assertPluginError(() => removePlugin("gamma", { home, cwd }), 404);
  assertPluginError(() => setPluginEnabled("gamma", true, { home, cwd }), 404);
  assertPluginError(() => removePlugin("..", { home, cwd }), 404);
  assertPluginError(() => removePlugin("../beta", { home, cwd }), 404);
  assertPluginError(() => setPluginEnabled("../../x", true, { home, cwd }), 404);
});

test("plugins: remove refuses a link inside the plugins folder and keeps its target", (t) => {
  const { root, home } = sandbox();
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside, { recursive: true });
  writeText(path.join(outside, "keep.txt"), "keep");
  const link = path.join(home, "plugins", "linked");
  fs.mkdirSync(path.dirname(link), { recursive: true });
  if (!makeLink(outside, link, "directory")) {
    t.skip("this account cannot create directory links");
    return;
  }

  assertPluginError(() => removePlugin("linked", { home }), 404);
  assert.equal(fs.existsSync(path.join(outside, "keep.txt")), true);
  assert.equal(fs.existsSync(link), true);
});
