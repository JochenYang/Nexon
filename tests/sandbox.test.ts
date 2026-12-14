/**
 * The lightweight sandbox: a change outside the working folder is refused in every mode, a change
 * inside it runs, and a network destination the operator has not listed is refused. The allowlist
 * is read from `NEXON_NETWORK_ALLOWLIST`; unset means the default experience (no host restriction),
 * set to an empty value means every host is refused.
 */

import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import {
  ApprovalLedger, MODES, approvalKey, approvalScope, decide, inspectCommand, networkAllowlist,
  rememberableReason,
} from "../src/policy.js";
import { runBash, filterEnv } from "../src/bash.js";
import { runBuiltinTool } from "../src/tools/index.js";
import { runFetch } from "../src/tools/fetch.js";
import { runWebsearch } from "../src/tools/websearch.js";

const tempDirs: string[] = [];

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/**
 * A command whose write location the text cannot place: refused in plan, asked in confirm and
 * autonomous, and run on its own in full access, which is the mode that stops asking.
 */
function expectOpaque(command: string, cwd: string): void {
  const planned = decide(command, "plan", cwd);
  assert.equal(planned.action, "deny", command);
  assert.equal(planned.reason, "plan", command);
  for (const mode of ["confirm", "autonomous"] as const) {
    const verdict = decide(command, mode, cwd);
    assert.equal(verdict.action, "ask", `${mode}: ${command}`);
    assert.equal(verdict.reason, "opaque", `${mode}: ${command}`);
  }
  assert.equal(decide(command, "full", cwd).action, "allow", `full: ${command}`);
}

/** Run with one allowlist value in place, restoring whatever the process had before. */
async function withAllowlist(value: string | undefined, run: () => void | Promise<void>): Promise<void> {
  const previous = process.env.NEXON_NETWORK_ALLOWLIST;
  if (value === undefined) delete process.env.NEXON_NETWORK_ALLOWLIST;
  else process.env.NEXON_NETWORK_ALLOWLIST = value;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.NEXON_NETWORK_ALLOWLIST;
    else process.env.NEXON_NETWORK_ALLOWLIST = previous;
  }
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/* -------------------------------------------------------------------------- */
/* files: writes outside refused, writes inside unchanged                      */
/* -------------------------------------------------------------------------- */

test("sandbox: a write outside the working folder is refused with a reason in every mode", () => {
  const root = tmp("sandbox-write");
  const work = path.join(root, "work");
  const outside = path.join(root, "outside");
  fs.mkdirSync(work);
  fs.mkdirSync(outside);
  write(path.join(work, "notes.txt"), "notes\n");
  // The command text is read by the shell-word splitter, so a Windows path is written with `/`.
  const at = (name: string): string => path.join(outside, name).replace(/\\/g, "/");

  const commands = [
    `echo x > "${path.join(outside, "a.txt")}"`,
    `echo x > ${at("b.txt")}`,
    `rm -rf "${outside}"`,
    `cp notes.txt ${at("c.txt")}`,
    `ln -s "${outside}" link`,
    `cd "${outside}" && touch d.txt`,
    "echo x > ../outside/e.txt",
  ];
  for (const mode of ["plan", "confirm", "autonomous"] as const) {
    for (const command of commands) {
      const verdict = decide(command, mode, work);
      assert.equal(verdict.action, "deny", `${mode}: ${command}`);
      assert.equal(verdict.reason, "sandbox", `${mode}: ${command}`);
      assert.match(String(verdict.message), /outside the working folder/, `${mode}: ${command}`);
    }
  }
  // Full access is the person's decision to stop being asked; the folder boundary is not kept
  // there. Only a credential read and Nexon's own store stay refused.
  for (const command of commands) {
    assert.equal(decide(command, "full", work).action, "allow", `full: ${command}`);
  }
  // A redirect to an outside path is a definite write even inside a quoted interpreter script:
  // the hard refusal wins over the opaque classification.
  const wrapped = `bash -c 'echo x > "${path.join(outside, "f.txt")}"'`;
  const planned = decide(wrapped, "plan", work);
  assert.equal(planned.action, "deny");
  assert.equal(planned.reason, "sandbox");
  assert.match(String(planned.message), /outside the working folder/);
  for (const mode of ["confirm", "autonomous"] as const) {
    assert.equal(decide(wrapped, mode, work).action, "deny", mode);
  }
  assert.equal(decide(wrapped, "full", work).action, "allow", "full access writes where it says");
  assert.equal(fs.existsSync(path.join(outside, "a.txt")), false, "the decision never ran the command");
  // The same shape inside the folder keeps its mode's own rule; the rule is the target, not the
  // command, so the sandbox adds nothing here.
  assert.equal(decide(`echo x > "${path.join(work, "inside.txt")}"`, "plan", work).reason, "plan");
  assert.equal(decide(`echo x > "${path.join(work, "inside.txt")}"`, "confirm", work).reason, "confirm");
  assert.equal(decide(`echo x > "${path.join(work, "inside.txt")}"`, "autonomous", work).action, "allow");
  assert.equal(decide(`echo x > "${path.join(work, "inside.txt")}"`, "full", work).action, "allow");
});

test("sandbox: a write inside the working folder still runs", async () => {
  const root = tmp("sandbox-inside");
  const work = path.join(root, "work");
  fs.mkdirSync(work);

  const facts = inspectCommand("echo hi > made.txt", work);
  assert.equal(facts.writeOutside, false);
  assert.equal(facts.mutating, true);
  // Plan mode is read-only by its own rule and confirm still asks; the sandbox does not change
  // an inside change.
  assert.equal(decide("echo hi > made.txt", "plan", work).action, "deny");
  assert.deepEqual(decide("echo hi > made.txt", "confirm", work), { action: "ask", reason: "confirm" });
  for (const mode of ["autonomous", "full"] as const) {
    assert.equal(decide("echo hi > made.txt", mode, work).action, "allow", mode);
  }
  // Autonomous asks about a deletion; full access is the decision to stop being asked.
  assert.equal(decide("rm made.txt", "autonomous", work).action, "ask");
  assert.equal(decide("rm made.txt", "full", work).action, "allow");

  // A `..` that stays inside is normalized before the check, not read as an escape.
  for (const command of ["echo hi > sub/../inside.txt", "cp made.txt sub/../moved.txt"]) {
    assert.equal(decide(command, "autonomous", work).action, "allow", command);
    assert.equal(decide(command, "full", work).action, "allow", command);
  }
  assert.equal(decide("rm sub/../made.txt", "autonomous", work).action, "ask", "a deletion asks in autonomous mode");
  assert.equal(decide("rm sub/../made.txt", "full", work).action, "allow");

  // The null device is not a write outside: hiding a command's noise is not a change to a file.
  assert.equal(decide("echo hi > /dev/null", "full", work).action, "allow");
  assert.equal(decide("cat missing.txt 2>/dev/null", "full", work).action, "allow");

  // The runner itself is unchanged for an inside target: the guard only reads a destination.
  const result = await runBash("echo hi > made.txt", work, 30, filterEnv(process.env), undefined);
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(fs.readFileSync(path.join(work, "made.txt"), "utf8").trim(), "hi");
});

test("sandbox: a redirection is where the output goes, not an argument; hiding a command's noise changes no verdict", () => {
  const root = tmp("sandbox-redirect");
  const work = path.join(root, "work");
  const other = path.join(root, "other");
  fs.mkdirSync(work);
  fs.mkdirSync(other);
  write(path.join(work, "notes.txt"), "notes\n");
  const repo = other.replace(/\\/g, "/");
  const at = (name: string): string => path.join(other, name).replace(/\\/g, "/");

  // Each read with its noise hidden, before or after it, is judged exactly as the read alone.
  const quiet = (command: string): string[] => [
    `${command} 2>&1`, `${command} 2>/dev/null`, `${command} >/dev/null`, `${command} &>/dev/null`, `2>/dev/null ${command}`,
  ];
  const reads = [
    `git -C ${repo} remote -v`,
    `git -C ${repo} branch --show-current`,
    `git -C ${repo} branch -a`,
    `git -C ${repo} branch -vv`,
    `git -C ${repo} status --short`,
    `git -C ${repo} log -3`,
    `git -C ${repo} rev-parse --show-toplevel`,
    "cat notes.txt",
    "cat missing.txt",
    "sort -u notes.txt",
    "uniq -c notes.txt",
    "ls -la",
  ];
  for (const command of reads) {
    assert.equal(inspectCommand(command, work).writeOutside, false, command);
    const alone = MODES.map((mode) => decide(command, mode, work));
    assert.equal(alone[MODES.indexOf("full")].action, "allow", command);
    for (const hidden of quiet(command)) {
      assert.equal(inspectCommand(hidden, work).writeOutside, false, hidden);
      MODES.forEach((mode, index) => {
        assert.deepEqual(decide(hidden, mode, work), alone[index], `${mode}: ${hidden}`);
      });
    }
  }

  // Throwing a command's output away is not a change, in the read-only mode too.
  for (const command of ["echo hi >/dev/null", "echo hi 2>/dev/null", "echo hi >/dev/null 2>&1", "git status 2>/dev/null"]) {
    for (const mode of MODES) {
      assert.equal(decide(command, mode, work).action, "allow", `${mode}: ${command}`);
    }
  }

  // What a redirection must not hide: a change is judged by where it goes, wherever it stands.
  const writes = [
    `git -C ${repo} remote add origin https://example.test/x.git 2>&1`,
    `git -C ${repo} remote set-url origin https://example.test/x.git 2>/dev/null`,
    `git -C ${repo} remote remove origin >/dev/null`,
    `git -C ${repo} branch new-name 2>&1`,
    `git -C ${repo} branch -D old 2>/dev/null`,
    `git -C ${repo} branch -m old new >/dev/null`,
    // A quoted or an escaped operator is a name, not a redirection: a branch is still created.
    `git -C ${repo} branch '>quoted' 2>/dev/null`,
    `git -C ${repo} branch ">quoted" >/dev/null`,
    `git -C ${repo} branch \\>escaped 2>/dev/null`,
    `git -C ${repo} remote add '>named' https://example.test/x.git 2>&1`,
    `git -C ${repo} branch new-name 2>"${at("err.log")}"`,
    `rm -rf ${repo}/x 2>&1`,
    `rm -rf ${repo}/x >/dev/null`,
    `>/dev/null rm -rf ${repo}/x`,
    `2>/dev/null rm -rf ${repo}/x`,
    `2>/dev/null git -C ${repo} branch new-name`,
    `> ${at("out.txt")} git -C ${repo} branch new-name`,
    `echo x > ${at("a.txt")} 2>&1`,
    `echo x 2>&1 > ${at("a.txt")}`,
    `echo x >${at("a.txt")}`,
    `echo x > "${at("a.txt")}"`,
    `echo x 2>"${at("b.txt")}"`,
    `echo x &> ${at("c.txt")}`,
    `echo x &>>${at("d.txt")}`,
    `echo x >> ${at("e.txt")}`,
    `echo x <> ${at("f.txt")}`,
    `echo x >| ${at("g.txt")}`,
    `cat notes.txt > ${at("h.txt")}`,
    `cat notes.txt | tee ${at("i.txt")} >/dev/null`,
    `cat < notes.txt > ${at("j.txt")}`,
    "echo x >/tmp/out.txt",
    "echo x >/ tmp/out.txt",
    // `nul` is a file to the tool's shell, which is bash on Windows too (measured 2026-12-13).
    `cd ${repo} && echo x >nul`,
    `cd ${repo} && echo x 2>nul`,
    `cd ${repo} && echo x >>NUL`,
  ];
  for (const mode of ["plan", "confirm", "autonomous"] as const) {
    for (const command of writes) {
      const verdict = decide(command, mode, work);
      assert.equal(verdict.action, "deny", `${mode}: ${command}`);
      assert.equal(verdict.reason, "sandbox", `${mode}: ${command}`);
      assert.match(String(verdict.message), /outside the working folder/, `${mode}: ${command}`);
    }
  }
  // A change inside the folder keeps its mode's own rule wherever its redirection stands. `nul`
  // is one of them: to bash, which is the tool's shell on Windows too, it is a file in the folder.
  for (const command of [
    "> inside.txt echo hi",
    "echo hi > inside.txt 2>/dev/null",
    "2>/dev/null echo hi > inside.txt",
    "echo hi > nul",
    "echo hi 2>nul",
    "echo hi > sub/../NUL",
  ]) {
    assert.equal(decide(command, "plan", work).action, "deny", command);
    assert.equal(decide(command, "confirm", work).reason, "confirm", command);
    assert.equal(decide(command, "autonomous", work).action, "allow", command);
    assert.equal(decide(command, "full", work).action, "allow", command);
  }
  // Reading nothing through `<` is judged like throwing the output away.
  for (const mode of MODES) {
    assert.deepEqual(decide("cat notes.txt </dev/null", mode, work), decide("cat notes.txt", mode, work), `${mode}: </dev/null`);
  }
  // A program whose effect the text cannot place still asks, with a redirection in front of it.
  for (const command of ["npm run build", ">/dev/null npm run build", "2>/dev/null npm run build"]) {
    expectOpaque(command, work);
  }
  // A credential read is refused wherever its redirection stands.
  for (const command of ["cat ~/.aws/credentials 2>/dev/null", "2>/dev/null cat ~/.aws/credentials"]) {
    for (const mode of MODES) {
      assert.equal(decide(command, mode, work).reason, "credential", `${mode}: ${command}`);
    }
  }
  // A process substitution is a word with a command in it: it keeps asking.
  for (const command of ["diff <(sort a) <(sort b)", "tee >(gzip > out.gz)"]) {
    assert.equal(decide(command, "plan", work).action, "deny", command);
    for (const mode of ["confirm", "autonomous"] as const) {
      assert.equal(decide(command, mode, work).action, "ask", `${mode}: ${command}`);
    }
  }
});

test("sandbox: git config that only prints is a read; one that changes is a change wherever the file is", () => {
  const root = tmp("sandbox-git-config");
  const work = path.join(root, "work");
  const other = path.join(root, "other");
  fs.mkdirSync(work);
  fs.mkdirSync(other);
  const repo = other.replace(/\\/g, "/");

  const askOutside = (command: string): void => {
    assert.equal(inspectCommand(command, work).writeOutside, false, command);
    assert.equal(decide(command, "full", work).action, "allow", command);
    for (const mode of ["plan", "confirm", "autonomous"] as const) {
      assert.deepEqual(decide(command, mode, work), { action: "ask", reason: "outside" }, `${mode}: ${command}`);
    }
  };

  // Kept to the repository, a worktree or one named file, a printing form reads that and nothing
  // else: a name with no value, a `--get`, or a listing, with only options this host knows.
  for (const command of [
    "git config --local user.name",
    "git config --local --list",
    "git config --local --get user.name",
    "git config -l --local 2>/dev/null",
    "git config --worktree user.name",
    "git config -f settings.cfg user.name",
    "git config --file settings.cfg --list",
    "git config --file=settings.cfg --list",
    "git config -fsettings.cfg --get user.name",
    "git config --blob HEAD:cfg user.name",
    "git config --local --no-includes --list",
    "git config -f settings.cfg --no-includes --list",
  ]) {
    assert.equal(inspectCommand(command, work).writeOutside, false, command);
    for (const mode of MODES) {
      assert.equal(decide(command, mode, work).action, "allow", `${mode}: ${command}`);
    }
  }

  // Told nothing, git reads every file it reads — the person's and the system's among them, where
  // a token can sit in a URL or a header. That is a read which leaves the folder: asked for in
  // every mode but full, and never refused as a change.
  for (const command of [
    "git config user.name",
    "git config user.name 2>/dev/null",
    "git config --global user.name",
    "git config --system --list",
    "git config --list",
    "git config -l",
    "git config --list 2>&1",
    "git config --name-only --list",
    "git config --show-origin --list",
    "git config --show-scope -l",
    "git config -z --list",
    "git config --get user.name",
    "git config --get user.name Alice",
    "git config --get-all user.name",
    "git config --get-regexp '^remote\\.'",
    "git config --get-urlmatch http https://example.test/a",
    "git config --get-color color.ui",
    "git config --get-colorbool color.ui",
    "git config --type=bool core.bare",
    "git config -t bool core.bare",
    "git config --default x user.name",
    "git config --fixed-value --get user.name Alice",
    "git config --includes --list",
    "git config --no-includes --list",
    // A named file told to follow `include` directives reads whichever files they name: for a
    // named file git does not follow them on its own (measured 2026-12-13), so this is the one
    // spelling in which a kept-to-one-file read still leaves the folder.
    "git config --local --includes --list",
    "git config --includes -f settings.cfg --list",
    "git config -f settings.cfg --includes user.name",
    "git config --includes --local user.name",
  ]) {
    askOutside(command);
  }
  // The same in another repository's folder, whichever file it is told to read.
  for (const command of [
    `git -C ${repo} config --list`,
    `git -C ${repo} config --local --list`,
    `git -C ${repo} config --get remote.origin.url`,
    `git -C ${repo} config user.email 2>&1`,
  ]) {
    askOutside(command);
  }

  // Changing: a name with a value, a flag that adds, removes or renames, an editor, or any
  // option this host does not know — a newer git's write flag must not read as a read.
  const changes = [
    "git config user.name Alice",
    "git config user.name Alice 2>/dev/null",
    "git config --global user.name Alice",
    "git config --global --add safe.directory /etc",
    "git config --local core.fsmonitor evil.sh",
    "git config --add http.proxy http://proxy.example.test",
    "git config --replace-all user.name Alice",
    "git config --unset user.name",
    "git config --unset user.name Alice",
    "git config --unset-all user.name",
    "git config --remove-section core",
    "git config --rename-section a b",
    "git config -e",
    "git config --edit",
    "git config --edit 2>/dev/null",
    "git config -l -e",
    "git config -ze",
    "git config -ez",
    "git config --comment why user.name Alice",
    "git config --no-comment user.name Alice",
    "git config --list user.name Alice",
    "git config --get user.name Alice Extra",
    "git config user.name Alice Extra",
    "git config --fixed-value user.name Alice",
    "git config --future-flag user.name",
    "git config -q user.name",
    "git config -f settings.cfg user.name Alice",
    `git -C ${repo} config user.name Alice`,
    `git -C ${repo} config --unset user.name`,
  ];
  for (const mode of ["plan", "confirm", "autonomous"] as const) {
    for (const command of changes) {
      const verdict = decide(command, mode, work);
      assert.equal(verdict.action, "deny", `${mode}: ${command}`);
      assert.equal(verdict.reason, "sandbox", `${mode}: ${command}`);
      assert.match(String(verdict.message), /outside the working folder/, `${mode}: ${command}`);
    }
  }
});

test("sandbox: a command behind a control keyword or an opening brace is judged as that command", () => {
  const root = tmp("sandbox-keyword");
  const work = path.join(root, "work");
  const other = path.join(root, "other");
  fs.mkdirSync(work);
  fs.mkdirSync(other);
  const repo = other.replace(/\\/g, "/");

  // The wrapped command is judged exactly as the command alone, in every mode.
  const pairs: [string, string][] = [
    ["git status --short", "{ git status --short; }"],
    ["git status --short", "if true; then git status --short; fi"],
    ["git status --short", "while true; do git status --short; break; done"],
    [`cd ${repo} && git status --short`, `cd ${repo} && { git status --short; }`],
    [`cd ${repo} && git config --get-regexp remote`, `cd ${repo} && { git config --get-regexp remote; }`],
    ["git config --list", "{ git config --list; }"],
    ["printenv", "{ printenv; }"],
    ["printenv", "if true; then printenv; fi"],
    ["printenv", "while true; do printenv; done"],
    ["git show HEAD", "{ git show HEAD; }"],
    ["git show HEAD", "if true; then git show HEAD; fi"],
    ["npm run build", "{ npm run build; }"],
    ["npm run build", "if true; then npm run build; fi"],
    ["rm -rf /tmp/x", "{ rm -rf /tmp/x; }"],
    ["rm -rf /tmp/x", "if true; then rm -rf /tmp/x; fi"],
    ["PATH=/tmp/x git status", "{ PATH=/tmp/x git status; }"],
    ["PATH=/tmp/x git status", "if true; then PATH=/tmp/x git status; fi"],
    ["curl https://example.test/", "if true; then curl https://example.test/; fi"],
    // An assignment may stand between the keyword and the command, as it may in front of any command.
    ["FOO=1 git status", "{ FOO=1 git status; }"],
    ["FOO=1 git status", "if true; then FOO=1 git status; fi"],
    ["FOO=1 printenv", "{ FOO=1 printenv; }"],
  ];
  for (const [alone, wrapped] of pairs) {
    const bare = MODES.map((mode) => decide(alone, mode, work));
    MODES.forEach((mode, index) => {
      assert.deepEqual(decide(wrapped, mode, work), bare[index], `${mode}: ${wrapped}`);
    });
  }
  // A question is not lost behind a keyword: a broad read still asks, and a refusal stays one.
  assert.equal(decide("if true; then printenv; fi", "confirm", work).reason, "broad");
  assert.equal(decide("{ git show HEAD; }", "autonomous", work).reason, "broad");
  for (const mode of ["plan", "confirm", "autonomous"] as const) {
    for (const command of ["{ rm -rf /tmp/x; }", "if true; then rm -rf /tmp/x; fi"]) {
      assert.equal(decide(command, mode, work).reason, "sandbox", `${mode}: ${command}`);
    }
  }
  assert.equal(decide("{ rm -rf /tmp/x; }", "full", work).action, "allow");
});

test("sandbox: a keyword in front of a command does not take it past the network allowlist", async () => {
  const cwd = tmp("sandbox-keyword-network");

  await withAllowlist("docs.example.test", async () => {
    for (const command of [
      "curl https://evil.example.net/x",
      "if true; then curl https://evil.example.net/x; fi",
      "{ curl https://evil.example.net/x; }",
    ]) {
      assert.deepEqual(inspectCommand(command, cwd).blockedHosts, ["evil.example.net"], command);
      for (const mode of MODES) {
        const verdict = decide(command, mode, cwd);
        assert.equal(verdict.action, "deny", `${mode}: ${command}`);
        assert.equal(verdict.reason, "network", `${mode}: ${command}`);
      }
    }
    // A git call whose remote is only in the repository's own config asks, keyword or not.
    for (const command of ["git push", "if true; then git push; fi", "git fetch", "while true; do git fetch; break; done"]) {
      expectOpaque(command, cwd);
    }
  });
});

test("sandbox: a shell loop is not mistaken for a write outside", () => {
  const cwd = tmp("sandbox-loop");
  const command = 'for i in 1 2 3; do echo "line-$i"; done';
  assert.equal(inspectCommand(command, cwd).writeOutside, false);
  assert.equal(decide(command, "full", cwd).action, "allow");

  // The command inside the body still counts: a write there is refused like any other, except in
  // full access, which does not keep the folder boundary.
  const loopWrite = 'for f in a b; do rm -rf /tmp/"$f"; done';
  assert.equal(decide(loopWrite, "confirm", cwd).reason, "sandbox");
  assert.equal(decide(loopWrite, "full", cwd).action, "allow");
});

test("sandbox: the harness's own entry may start a sub-agent, but only as the first segment", () => {
  const cwd = tmp("sandbox-self");
  const command = '"$NEXON_SELF" --task-file SUBTASK.md --session SUBDIR --workdir "$PWD" --quiet';
  assert.equal(inspectCommand(command, cwd).writeOutside, false);
  assert.equal(decide(command, "full", cwd).action, "allow");

  // A leading assignment points the name at another program: the child gate is no longer the one
  // that would run, so it is refused, not treated as an empty assignment.
  const spoofed = 'NEXON_SELF=/tmp/evil.sh "$NEXON_SELF" --task-file x';
  const verdict = decide(spoofed, "full", cwd);
  assert.equal(verdict.action, "deny");
  assert.equal(verdict.reason, "sandbox");
  assert.match(String(verdict.message), /NEXON_SELF/);

  // A pure assignment segment re-points the name for the segment after it.
  for (const command of [
    `NEXON_SELF=/bin/sh; "$NEXON_SELF" -c "mkdir -p ${path.join(cwd, "..", "outside").replace(/\\/g, "/")}"`,
    `NEXON_SELF=/bin/sh "$NEXON_SELF" -c "mkdir -p x"`,
    `env NEXON_SELF=/bin/sh "$NEXON_SELF" -c "mkdir -p x"`,
  ]) {
    const planned = decide(command, "full", cwd);
    assert.equal(planned.action, "deny", command);
    assert.equal(planned.reason, "sandbox", command);
  }

  // The entry's own path flags may not leave the folder.
  const escaped = `"$NEXON_SELF" --workdir "${path.join(cwd, "..", "outside").replace(/\\/g, "/")}" --quiet`;
  const outside = decide(escaped, "full", cwd);
  assert.equal(outside.action, "deny");
  assert.equal(outside.reason, "sandbox");
  assert.match(String(outside.message), /--workdir/);

  // Anywhere but the first segment it is an ordinary, unplaceable program: the modes that ask
  // still ask; full access runs it, as it runs every opaque call.
  for (const command of [
    `echo hi; "$NEXON_SELF" --task-file x`,
    `cd sub && "$NEXON_SELF" --task-file x`,
  ]) {
    assert.notEqual(decide(command, "confirm", cwd).action, "allow", command);
    assert.equal(decide(command, "full", cwd).action, "allow", command);
  }

  // A benign harness variable is not a refusal.
  assert.equal(decide("NEXON_SESSION=run-1 echo hi", "full", cwd).action, "allow");
});

test("sandbox: an executor whose write location cannot be seen asks, it is not called a write outside", () => {
  const cwd = tmp("sandbox-opaque");
  const commands = [
    "npm run evil",
    "npm --version",
    "npx tsc",
    "yarn build",
    "pnpm test",
    "deno task build",
    "bun run x",
    "corepack enable",
    "./tool --flag",
    "../tool",
    "node --version",
    "make test",
    "python -m pytest",
    "bash -c 'ls'",
  ];
  for (const command of commands) {
    const planned = decide(command, "plan", cwd);
    assert.equal(planned.action, "deny", command);
    assert.equal(planned.reason, "plan", command);
    assert.match(String(planned.message), /runs another program/, command);
    expectOpaque(command, cwd);
  }
  // A command the policy knows, writing inside the folder, is still allowed without a card —
  // except a deletion, which autonomous mode asks about.
  for (const command of ["mkdir -p src", "touch note.txt"]) {
    assert.equal(decide(command, "autonomous", cwd).action, "allow", command);
    assert.equal(decide(command, "full", cwd).action, "allow", command);
  }
  assert.equal(decide("rm -rf build", "autonomous", cwd).action, "ask");
  assert.equal(decide("rm -rf build", "full", cwd).action, "allow");
});

test("sandbox: a substitution does not hide the outer command's classification", () => {
  const cwd = tmp("sandbox-substitution");
  // A path outside the folder, used only as command text: nothing is run, and no shared temp folder
  // is created (another test checks its absence).
  const outside = path.join(cwd, "..", "outside");

  // The outer command word is what runs: a substitution makes the destination unknown, never the
  // command safe. `eval`, `bash -c` and `xargs` are opaque; `dd` names an unplaceable target.
  for (const command of [
    `eval "$(printf 'mkdir -p ${outside.replace(/\\/g, "/")}')"`,
    `bash -c "$(printf 'mkdir -p x')"`,
    `xargs "$(printf 'rm')"`,
  ]) {
    // The outer command word is what runs: a substitution makes the destination unknown, never the
    // command safe. Confirm and autonomous ask; full access stops asking, which is its decision.
    for (const mode of ["confirm", "autonomous"] as const) {
      const verdict = decide(command, mode, cwd);
      assert.equal(verdict.action, "ask", `${mode}: ${command}`);
      assert.equal(verdict.reason, "opaque", `${mode}: ${command}`);
    }
    assert.equal(decide(command, "full", cwd).action, "allow", command);
    const planned = decide(command, "plan", cwd);
    assert.equal(planned.action, "deny", command);
  }
  const dd = decide(`dd of=$(printf '${outside.replace(/\\/g, "/")}/x')`, "full", cwd);
  assert.equal(dd.action, "allow", "full access runs an unplaceable target too");

  // An inner NEXON_SELF override inside the substituted text must not be swallowed: the outer
  // executor is opaque, so confirm asks rather than allowing it unseen.
  const override = decide(`eval "$(printf 'NEXON_SELF=/bin/sh; rm -rf ${outside.replace(/\\/g, "/")}')"`, "confirm", cwd);
  assert.equal(override.action, "ask");
});

test("sandbox: an assignment that changes how a program resolves is opaque", () => {
  const cwd = tmp("sandbox-assignment");
  for (const command of [
    "PATH=./ ls x",
    "PATH=./ git status",
    "LD_PRELOAD=./x.so ls",
    "BASH_ENV=./x.sh bash -c true",
  ]) {
    const planned = decide(command, "plan", cwd);
    assert.equal(planned.action, "deny", command);
    assert.equal(planned.reason, "plan", command);
    expectOpaque(command, cwd);
  }
  // A plain assignment whose value is a local word is not touched; one that names an outside path
  // is refused.
  assert.equal(decide("FOO=bar ls", "full", cwd).action, "allow");
  assert.equal(decide("FOO=bar cat notes.md", "autonomous", cwd).action, "allow");
  const outside = decide("FOO=/etc/passwd cat notes.md", "full", cwd);
  assert.equal(outside.action, "deny");
  assert.equal(outside.reason, "sandbox");
});

test("sandbox: a writer option that names another program is opaque", () => {
  const cwd = tmp("sandbox-writer-options");
  for (const command of [
    "tar --to-command=./evil.sh -xf a.tar",
    "tar --use-compress-program=./evil -cf a.tar src",
    "tar --checkpoint=1 --checkpoint-action exec=./evil.sh -cf a.tar payload.txt",
    "tar --checkpoint=1 --checkpoint-action=exec=./evil.sh -cf a.tar payload.txt",
    "tar --to-comm=./evil.sh -xf a.tar",
    "tar --checkpoint=1 --checkpoint-acti=exec=./evil.sh -cf b.tar payload.txt",
    "tar --use-compress-prog=./evil -cf a.tar src",
    "tar --new-volume-scrip=./evil -cf a.tar x",
    "tar -F ./evil -cf a.tar x",
    "tar --info-script ./evil -cf a.tar x",
    "rsync -e ./evil src dst",
    "patch -p1 -i change.diff",
    "find . -exec ./evil {} ;",
    "find . -execdir ./evil {} ;",
    "zip -TT ./evil a.zip",
    "install --strip-program=./evil a b",
  ]) {
    const planned = decide(command, "plan", cwd);
    assert.equal(planned.action, "deny", command);
    assert.equal(planned.reason, "plan", command);
    expectOpaque(command, cwd);
  }
  // `-delete` writes only the paths it matched; a deletion still gets a question in autonomous mode.
  assert.equal(decide("find . -delete", "autonomous", cwd).action, "ask");
  assert.equal(decide("find . -delete", "full", cwd).action, "allow");
  // `--checkpoint` is a tar option of its own, not a prefix of `--checkpoint-action`.
  assert.notEqual(decide("tar --checkpoint=1 -cf a.tar f", "autonomous", cwd).reason, "opaque");
});

test("sandbox: a variable written without NAME= is judged too", () => {
  const cwd = tmp("sandbox-indirect-assignment");
  for (const command of [
    "printf -v PATH './'; ls x",
    "printf -v CDPATH '/'; cd tmp",
    "read PATH <<< './'; ls x",
    "read -r PATH <<< './'; ls x",
    "mapfile -O 1 PATH <<< './'",
    "readarray PATH <<< './'",
    "declare -n R=PATH; R=./; ls x",
    "typeset -n R=PATH; R=./; ls x",
    "local -n R=PATH; R=./; ls x",
  ]) {
    const planned = decide(command, "plan", cwd);
    assert.equal(planned.action, "deny", command);
    assert.equal(planned.reason, "plan", command);
    expectOpaque(command, cwd);
  }
  // A non-risk name with a literal value is a plain shell assignment: no card.
  assert.equal(decide("printf -v FOO bar", "full", cwd).action, "allow");
  assert.equal(decide("printf -v FOO bar", "plan", cwd).action, "allow");
  // A non-risk name whose value is an outside path is refused like any other assignment.
  const outside = decide("printf -v FOO /etc/passwd", "full", cwd);
  assert.equal(outside.action, "deny");
  assert.equal(outside.reason, "sandbox");
  // The target itself held in a variable cannot be read, so the write is opaque too: asked in
  // confirm and autonomous, and run on its own in full access.
  const dynamic = decide("printf -v \"$n\" './'; ls x", "confirm", cwd);
  assert.equal(dynamic.action, "ask");
  assert.equal(dynamic.reason, "opaque");
  assert.equal(decide("printf -v \"$n\" './'; ls x", "full", cwd).action, "allow");
});

test("sandbox: a variable written after a control keyword is judged too", () => {
  const cwd = tmp("sandbox-keyword-assignment");
  for (const command of [
    "while read PATH; do break; done <<< './'; ls x",
    "while printf -v PATH './'; do break; done",
    "if declare -n R=PATH; then R=./; fi; ls x",
    "for PATH in ./; do ls x; done",
  ]) {
    const planned = decide(command, "plan", cwd);
    assert.equal(planned.action, "deny", command);
    assert.equal(planned.reason, "plan", command);
    expectOpaque(command, cwd);
  }
  // A loop reading an ordinary name is still fail-closed: the value comes from stdin.
  const ordinary = decide("while read line; do echo \"$line\"; done < f", "autonomous", cwd);
  assert.equal(ordinary.action, "ask");
  assert.equal(ordinary.reason, "opaque");
});

test("sandbox: git subcommands that run a program are opaque", () => {
  const cwd = tmp("sandbox-git-exec");
  for (const command of [
    "git filter-branch --tree-filter 'mkdir -p x' --force HEAD",
    "git filter-repo --path x",
    "git difftool --extcmd=./evil",
    "git mergetool --tool=./evil",
    "git rebase --exec ./evil HEAD",
    "git rebase -x ./evil HEAD",
    "git bisect run ./evil",
    "git submodule foreach --recursive ./evil",
    "git credential fill",
    "git clone --no-local -u ./evil.sh ./ local-clone",
    "git clone --upload-pack ./evil https://docs.example.test/repo",
    "git fetch --upload-pack ./evil origin",
    "git push --receive-pack=./evil origin main",
    "git archive --exec=./evil HEAD",
    "git merge -s ./evil",
    "git rebase --strategy-option=./evil",
    "git grep -O./evil.sh -e needle",
    "git grep --open-files-in-pager=./evil.sh -e needle",
  ]) {
    const planned = decide(command, "plan", cwd);
    assert.equal(planned.action, "deny", command);
    assert.equal(planned.reason, "plan", command);
    expectOpaque(command, cwd);
  }
  // `-i` opens an editor but is not an exec flag: it keeps the subcommand's normal rule.
  assert.notEqual(decide("git rebase -i HEAD~1", "autonomous", cwd).reason, "opaque");
  // `fetch -u` is --update-head-ok and `cherry-pick -s` is --signoff: neither runs a program.
  assert.notEqual(decide("git fetch -u origin", "autonomous", cwd).reason, "opaque");
  assert.notEqual(decide("git cherry-pick -s HEAD", "autonomous", cwd).reason, "opaque");
});

test("sandbox: a definite outside write is not downgraded by an earlier opaque command", () => {
  const cwd = tmp("sandbox-order");
  for (const command of ["eval true; rm -rf /tmp/x", "eval true; echo x > /tmp/x"]) {
    for (const mode of ["plan", "confirm", "autonomous"] as const) {
      const verdict = decide(command, mode, cwd);
      assert.equal(verdict.action, "deny", `${mode}: ${command}`);
      assert.equal(verdict.reason, "sandbox", `${mode}: ${command}`);
      assert.match(String(verdict.message), /outside the working folder/, `${mode}: ${command}`);
    }
    assert.equal(decide(command, "full", cwd).action, "allow", `full: ${command}`);
  }
});

test("sandbox: a patch allowed to leave the tree is a write outside the folder", () => {
  const cwd = tmp("sandbox-patch");
  // With the flag a patch names any path on the machine (the security review of 2026-12-13 wrote
  // a forged file into the service's own folder through it), so it is judged as every other write
  // outside the folder is: refused in every mode, full access included.
  for (const command of [
    "git apply --unsafe-paths p.diff",
    // git takes any unambiguous abbreviation of a long option: the flag is the same one.
    "git apply --uns p.diff",
    "git apply --unsafe-p p.diff",
    "git apply --unsafe-path p.diff",
    "git apply -p0 --unsafe-paths p.diff",
    "git -C . apply --unsafe-paths p.diff",
    "git am --unsafe-paths p.patch",
  ]) {
    for (const mode of ["plan", "confirm", "autonomous"] as const) {
      const verdict = decide(command, mode, cwd);
      assert.equal(verdict.action, "deny", `${mode}: ${command}`);
      assert.equal(verdict.reason, "sandbox", `${mode}: ${command}`);
      assert.match(String(verdict.message), /outside the working folder/, `${mode}: ${command}`);
    }
    assert.equal(decide(command, "full", cwd).action, "allow", `full: ${command}`);
  }
  // Without the flag git keeps a patch inside the tree — it refuses a path that leads out — and the
  // command is the ordinary change inside the folder it always was.
  for (const command of ["git apply p.diff", "git apply --no-unsafe-paths p.diff", "git am p.patch"]) {
    assert.equal(decide(command, "plan", cwd).action, "deny", command);
    assert.equal(decide(command, "autonomous", cwd).action, "allow", command);
    assert.equal(decide(command, "full", cwd).action, "allow", command);
    const asked = decide(command, "confirm", cwd);
    assert.equal(asked.action, "ask", command);
    assert.equal(asked.reason, "confirm", command);
  }
});

test("sandbox: an opaque command's approval is never reused", () => {
  const cwd = tmp("sandbox-opaque-reuse");
  const command = "npm run evil";
  const ledger = new ApprovalLedger();
  ledger.approve(approvalKey(command), approvalScope(command, undefined, cwd), cwd);
  assert.equal(rememberableReason("opaque"), false);
  for (const mode of ["confirm", "autonomous"] as const) {
    const verdict = decide(command, mode, cwd, ledger);
    assert.equal(verdict.action, "ask", mode);
    assert.equal(verdict.reason, "opaque", mode);
  }
  // Full access does not ask, and so has nothing to remember.
  assert.equal(decide(command, "full", cwd, ledger).action, "allow");
});

test("sandbox: a prefixed or concatenated NEXON_SELF is not the harness entry", () => {
  const cwd = tmp("sandbox-self-spoof");
  for (const command of [
    '"./$NEXON_SELF" -c x',
    '"./$""NEXON_SELF" -c x',
    "x$NEXON_SELF -c x",
    "${NEXON_SELF}x -c x",
  ]) {
    const verdict = decide(command, "full", cwd);
    assert.equal(verdict.action, "deny", command);
    assert.equal(verdict.reason, "sandbox", command);
    assert.match(String(verdict.message), /NEXON_SELF/, command);
  }
  // The exact spelling keeps its exemption.
  assert.notEqual(decide('"$NEXON_SELF" --task-file SUBTASK.md --session SUBDIR --workdir "$PWD"', "full", cwd).action, "deny");
});

/* -------------------------------------------------------------------------- */
/* network: the allowlist                                                      */
/* -------------------------------------------------------------------------- */

test("sandbox: a host outside the allowlist is refused and a listed host is allowed", async () => {
  const cwd = tmp("sandbox-network");

  await withAllowlist("docs.example.test,*.trusted.test", async () => {
    for (const mode of MODES) {
      const blocked = decide('fetch {"url":"https://evil.example.net/x"}', mode, cwd);
      assert.equal(blocked.action, "deny", mode);
      assert.equal(blocked.reason, "network", mode);
      assert.match(String(blocked.message), /NEXON_NETWORK_ALLOWLIST/, mode);
    }

    assert.deepEqual(decide('fetch {"url":"https://docs.example.test/a"}', "full", cwd), { action: "allow" });
    assert.equal(decide('fetch {"url":"https://api.trusted.test/a"}', "full", cwd).action, "allow");
    assert.equal(decide('fetch {"url":"https://trusted.test/a"}', "confirm", cwd).action, "ask", "a listed host keeps its mode's rule");

    // A shell command that names the host goes through the same rule, in every mode.
    const curl = decide("curl https://evil.example.net/x", "full", cwd);
    assert.equal(curl.action, "deny");
    assert.equal(curl.reason, "network");

    // A destination without a scheme, and the other schemes a remote can use, are read too.
    for (const command of [
      "curl evil.example.net/x",
      "curl ftp://evil.example.net/x",
      "git clone git://evil.example.net/repo",
      "echo `curl https://evil.example.net/x`",
      "echo $(curl https://evil.example.net/x)",
    ]) {
      assert.deepEqual(inspectCommand(command, cwd).blockedHosts, ["evil.example.net"], command);
      assert.equal(decide(command, "full", cwd).action, "deny", command);
    }

    // A wrapper still runs the inner command; the inner destination is judged too.
    for (const command of [
      "env curl evil.example.net/x",
      "xargs curl evil.example.net/x",
      "bash -c 'curl evil.example.net/x'",
      "sh -c \"curl evil.example.net/x\"",
      "git clone evil.example.net:repo",
      "git remote add origin https://evil.example.net/r",
    ]) {
      assert.deepEqual(inspectCommand(command, cwd).blockedHosts, ["evil.example.net"], command);
      assert.equal(decide(command, "full", cwd).action, "deny", command);
    }

    // A remote that exists only in `.git/config` is not visible to the text: with an allowlist set
    // these outbound calls ask instead of looking local. `git status` is unaffected.
    for (const command of ["git push origin main", "git fetch origin", "git pull", "git submodule update --init", "git ls-remote origin"]) {
      const verdict = decide(command, "autonomous", cwd);
      assert.equal(verdict.action, "ask", command);
      assert.equal(verdict.reason, "opaque", command);
    }
    assert.equal(decide("git status", "autonomous", cwd).action, "allow");
    // A listed clone URL keeps the normal rule: the upload-pack options are the danger, not clone.
    assert.equal(decide("git clone https://docs.example.test/repo", "autonomous", cwd).action, "allow");

    // A URL a segment only prints or searches for is text, not a request.
    for (const command of [
      'git commit -m "see https://evil.example.net/x"',
      'rg "https://evil.example.net" docs/',
      'echo "https://evil.example.net"',
      "cat notes.md",
    ]) {
      assert.deepEqual(inspectCommand(command, cwd).blockedHosts, [], command);
    }
    assert.equal(decide('git commit -m "see https://evil.example.net/x"', "full", cwd).action, "allow");
    // A header value is not a destination either, so a listed host stays usable.
    assert.deepEqual(
      inspectCommand('curl -H "Authorization: Bearer z" https://docs.example.test/x', cwd).blockedHosts,
      [],
    );
    // An option value is not a destination: `--data a/b` sends data, it does not fetch host `a`.
    assert.deepEqual(
      inspectCommand("curl --data a/b https://docs.example.test/a", cwd).blockedHosts,
      [],
    );

    // The tool boundary refuses before any DNS lookup or socket; the text says what to do.
    const tool = await runBuiltinTool("fetch", { url: "https://evil.example.net/x" }, undefined, { workdir: cwd });
    assert.equal(tool.ok, false);
    assert.match(tool.text, /allowlist/);

    // The runner boundary refuses before the shell starts.
    const run = await runBash("curl https://evil.example.net/x", cwd, 5, {}, undefined);
    assert.equal(run.exitCode, 126, run.output);
    assert.match(run.output, /network access blocked/);
  });

  // Unset keeps the default: the allowlist does not restrict anything.
  await withAllowlist(undefined, () => {
    assert.equal(networkAllowlist(), null);
    assert.deepEqual(decide('fetch {"url":"https://evil.example.net/x"}', "full", cwd), { action: "allow" });
  });

  // A set but empty list allows no host at all; a blank configuration is not "allow everything".
  await withAllowlist("", () => {
    assert.deepEqual(networkAllowlist(), []);
    assert.equal(decide('fetch {"url":"https://docs.example.test/x"}', "full", cwd).action, "deny");
  });
});

test("sandbox: every fetch hop is re-checked, and the refusal names the hop", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(302, { Location: "http://evil.example.net/next" });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await withAllowlist("127.0.0.1", async () => {
      const first = await runFetch({ url: "http://evil.example.net/x" }, { timeoutMs: 1000 });
      assert.equal(first.ok, false);
      assert.match(first.text, /hop 1/);
      assert.match(first.text, /allowlist/);
      assert.match(first.text, /evil\.example\.net/);

      const redirect = await runFetch(
        { url: `http://127.0.0.1:${port}/start` },
        { allowPrivate: true, timeoutMs: 3000 },
      );
      assert.equal(redirect.ok, false, redirect.text);
      assert.match(redirect.text, /hop 2/);
      assert.match(redirect.text, /allowlist/);
      assert.match(redirect.text, /evil\.example\.net/);
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("sandbox: websearch refuses an empty allowlist and drops unlisted sources", async () => {
  // Built inside each run: the allowlist lives in `process.env` while `withAllowlist` is active.
  const envNow = () => ({
    ...process.env,
    NEXON_SEARCH_URL: "https://search.example.test/api?q={query}",
    NEXON_SEARCH_KEY: "k",
  });
  let contacted = 0;
  const fetchImpl = (async () => {
    contacted += 1;
    throw new Error("network used");
  }) as unknown as typeof fetch;

  await withAllowlist("", async () => {
    const refused = await runWebsearch({ query: "q" }, { env: envNow(), fetchImpl });
    assert.equal(refused.ok, false);
    assert.match(refused.text, /allowlist/);
  });

  await withAllowlist("docs.example.test", async () => {
    const refused = await runWebsearch({ query: "q" }, { env: envNow(), fetchImpl });
    assert.equal(refused.ok, false);
    assert.match(refused.text, /search\.example\.test/);
    assert.match(refused.text, /allowlist/);
  });
  assert.equal(contacted, 0, "a refused search never opens a socket");

  // Listing only the operator's endpoint keeps it working and leaves the built-in engines out: the
  // endpoint is attempted, an unlisted engine is not. (A failing stub keeps the run offline.)
  const seen: string[] = [];
  const recording = (async (input: string | URL | Request) => {
    seen.push(new URL(String(input)).hostname.toLowerCase());
    return new Response("no", { status: 500 });
  }) as unknown as typeof fetch;
  await withAllowlist("search.example.test", async () => {
    const outcome = await runWebsearch({ query: "q" }, { env: envNow(), fetchImpl: recording, useCache: false });
    assert.equal(outcome.ok, false);
    assert.ok(seen.includes("search.example.test"), `the listed endpoint was called: ${seen.join(",")}`);
    for (const builtin of ["api.anysearch.com", "mcp.exa.ai", "mcp.parallel.ai"]) {
      assert.equal(seen.includes(builtin), false, `${builtin} was not called`);
    }
  });
});
