import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BASH_PROMPT, POWERSHELL_PROMPT, PROMPT_COLOURS, withPrompt } from "../src/shell-prompt.js";
import { listShells, PtyTerminal } from "../src/pty.js";

/**
 * Nexon's terminal prompt, run through the real shells: the scripts are only text until a shell
 * reads them, so each is executed here and the line it produces is checked for its segments.
 */

const local = listShells();
const gitBash = local.find((shell) => shell.id === "git-bash")?.file ?? null;
const powershell = local.find((shell) => shell.id === "powershell")?.file
  ?? local.find((shell) => shell.id === "pwsh")?.file
  ?? null;
/** A folder that is a Git repository: this one. */
const repo = path.resolve(import.meta.dirname, "..");

test("withPrompt leaves a shell alone when the prompt is off, or the shell cannot take one", () => {
  const cmd = { file: "C:\\Windows\\System32\\cmd.exe", args: [], kind: "cmd" };
  assert.equal(withPrompt(cmd), cmd, "cmd keeps its own prompt");
  assert.equal(withPrompt(cmd, false), cmd);
  const pwsh = { file: "pwsh.exe", args: ["-NoLogo"], kind: "powershell" };
  assert.equal(withPrompt(pwsh, false), pwsh, "the setting turns the prompt off");
});

test("withPrompt gives PowerShell the prompt as a command the session keeps running after", () => {
  const pwsh = { file: "pwsh.exe", args: ["-NoLogo"], kind: "powershell" };
  const started = withPrompt(pwsh);
  assert.equal(started.file, "pwsh.exe");
  assert.deepEqual(started.args.slice(0, 3), ["-NoLogo", "-NoExit", "-Command"]);
  assert.equal(started.args[3], POWERSHELL_PROMPT);
});

test("withPrompt gives bash a start-up file that holds the prompt", () => {
  const bash = { file: "bash.exe", args: ["-l"], kind: "bash" };
  const started = withPrompt(bash);
  assert.equal(started.file, "bash.exe");
  assert.deepEqual(started.args.slice(0, 1), ["--rcfile"], "a login shell would skip the file");
  assert.equal(fs.readFileSync(started.args[1], "utf8"), BASH_PROMPT);
  // The file lives in a folder of Nexon's own, closed to other accounts, and nothing else in the
  // temp directory that shares the wider "nexon-prompt" beginning is taken for one of them.
  const folder = path.basename(path.dirname(started.args[1]));
  assert.ok(folder.startsWith("nexon-prompt-rc-"), `the folder is named as the prompt's own: ${folder}`);
});

const visible = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");

test("the PowerShell prompt shows the folder, the branch and the marker", { skip: powershell ? false : "no PowerShell on this machine" }, () => {
  // The test reads the prompt through a pipe whose encoding is the console's code page, where a
  // character outside it becomes "?": the prompt itself is told to write UTF-8, as a pty would carry it.
  const run = spawnSync(powershell as string, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n${POWERSHELL_PROMPT}\n[Console]::Out.Write((prompt))`,
  ], { cwd: repo, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const line = run.stdout;
  const branch = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim();
  assert.ok(visible(line).includes(path.basename(repo)), `the folder is named: ${JSON.stringify(visible(line))}`);
  assert.ok(visible(line).includes(branch), `the branch is named: ${JSON.stringify(visible(line))}`);
  assert.ok(line.includes("\u276F"), "the marker follows the segments");
  assert.ok(line.includes(PROMPT_COLOURS.reset), "every colour is closed");
});

/**
 * Outside a repository git writes to stderr. A profile that made errors fatal turns that into a
 * terminating error in Windows PowerShell 5.1, where the prompt then fails on every line. The
 * prompt relaxes the preference for its one git call, so it still draws, with the folder alone.
 */
test("the PowerShell prompt draws outside a repository even when errors are fatal", { skip: powershell ? false : "no PowerShell on this machine" }, () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-prompt-nogit-"));
  try {
    const run = spawnSync(powershell as string, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n$ErrorActionPreference = 'Stop'\n${POWERSHELL_PROMPT}\n`
        + `[Console]::Out.Write('OK:' + (prompt))`,
    ], { cwd: folder, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stdout.startsWith("OK:"), `the prompt returned without throwing: ${JSON.stringify(run.stdout.slice(0, 200))} ${run.stderr.slice(0, 200)}`);
    assert.ok(visible(run.stdout).includes(path.basename(folder)), `the folder is named: ${JSON.stringify(visible(run.stdout))}`);
    assert.equal(run.stderr.trim(), "", `nothing was written as an error: ${JSON.stringify(run.stderr)}`);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the bash prompt shows the folder, the branch and the marker", { skip: gitBash ? false : "no Git Bash on this machine" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-prompt-test-"));
  try {
    const rc = path.join(dir, "prompt.sh");
    fs.writeFileSync(rc, BASH_PROMPT, "utf8");
    // The folder name is printed by the prompt function itself, the rest of PS1 with its escapes.
    const script = `. "${rc.replace(/\\/g, "/")}"; __nexon_prompt; printf '%s' "$PS1"`;
    const run = spawnSync(gitBash as string, ["--noprofile", "--norc", "-c", script], { cwd: repo, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const line = run.stdout;
    const branch = spawnSync(gitBash as string, ["--noprofile", "--norc", "-c", "git rev-parse --abbrev-ref HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim();
    assert.ok(line.includes(path.basename(repo)), `the folder is named: ${JSON.stringify(line)}`);
    assert.ok(line.includes(branch), `the branch is named: ${JSON.stringify(line)}`);
    assert.ok(line.includes("\u276F"), "the marker follows the segments");
    assert.ok(line.includes("38;2;212;86;10"), "the folder is drawn in Nexon's orange");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/**
 * A name that looks like a command is shown, not run. Bash expands a prompt string once more
 * before printing it, so a folder or a branch called `$(...)` would otherwise run that command on
 * every prompt line, before the person has decided whether to trust the folder. The shell is
 * started the way the app starts it (a real pty with Nexon's prompt) in such a folder, and the
 * prompt it shows is read from the pty: that display is where the expansion happens.
 */
test("a folder or branch named like a command is printed by the bash prompt, never run", { skip: gitBash ? false : "no Git Bash on this machine", timeout: 30_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-prompt-inject-"));
  // A repository whose folder and branch both carry a command substitution. Git is started with its
  // arguments as a list, not through a shell: a shell would carry out the substitution while the
  // test is set up, and the test is about what the prompt does with the name. (Git refuses a space
  // in a branch name, so that one reads `$(id)`: whether it ran is told by the user it prints.)
  const repoDir = path.join(dir, "$(touch pwned-folder)");
  fs.mkdirSync(repoDir);
  const git = (args: string[]) => spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
  assert.equal(git(["init", "-q"]).status, 0);
  assert.equal(git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]).status, 0);
  // A real branch that HEAD points at: the reference is created and then checked out, so the
  // prompt's `git rev-parse` reports the branch's name and not a detached `HEAD`.
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).stdout.trim();
  assert.equal(git(["update-ref", "refs/heads/$(id)", head]).status, 0);
  assert.equal(git(["symbolic-ref", "HEAD", "refs/heads/$(id)"]).status, 0);
  assert.equal(fs.existsSync(path.join(repoDir, "pwned-folder")), false, "the test's own setup did not run a name");

  let text = "";
  const term = new PtyTerminal(repoDir, "prompt-test", "prompt-test", { shell: "git-bash", cols: 160, rows: 30 });
  term.onData((chunk) => { text += chunk; });
  // What the names would have created, read before the folder goes away.
  let created: string[] = [];
  try {
    // The prompt is shown as the shell starts; what it printed is read once it has had time to.
    await new Promise((resolve) => setTimeout(resolve, 4000));
    // A second prompt line follows a command, and is expanded the same way.
    term.write("echo second-prompt\r");
    await new Promise((resolve) => setTimeout(resolve, 2500));
    // Every file the names would create: none may exist. (A relative `touch` lands in the shell's
    // working directory, which is the repository; the repository's own name contains the word too,
    // so only entries whose own name is the file count.)
    created = fs.readdirSync(dir, { recursive: true })
      .map((entry) => String(entry).split(/[\\/]/).pop())
      .filter((name) => name === "pwned-folder");
  } finally {
    term.close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); } catch { /* Windows may hold the folder briefly */ }
  }

  assert.deepEqual(created, [], `the folder's name ran as a command and created: ${JSON.stringify(created)}`);
  // `id` prints a line starting with uid=; the pty would carry it only if the branch's name had run.
  assert.doesNotMatch(text, /uid=\d+/, `the branch's name ran as a command: ${JSON.stringify(text.slice(0, 300))}`);
  // The names are still shown, as they were written, and the prompt is Nexon's.
  assert.ok(text.includes("\u276F"), `the prompt is shown: ${JSON.stringify(text.slice(0, 300))}`);
  assert.ok(text.includes("$(touch pwned-folder)"), `the folder is named: ${JSON.stringify(text.slice(0, 300))}`);
  assert.ok(text.includes("$(id)"), `the branch is named: ${JSON.stringify(text.slice(0, 300))}`);
  assert.ok(text.includes("second-prompt"), "the shell took a command after the prompt");
});
