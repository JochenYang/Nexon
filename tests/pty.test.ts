import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PtyTerminal, listShells, ptyAvailable, resolveShell, type TerminalSnapshot } from "../src/pty.js";

const available = ptyAvailable();
const skip = available ? false : "node-pty is not available on this machine";

/**
 * The command-syntax tests need a POSIX shell, and the default is now
 * PowerShell 7 on Windows, so they ask for one by id and skip without it.
 */
function posixShell(): string | null {
  const found = listShells().find((shell) => shell.kind === "bash" || shell.kind === "posix");
  return found?.id ?? null;
}

const posix = posixShell();
const skipPosix = available
  ? (posix ? false : "no POSIX shell is installed on this machine")
  : "node-pty is not available on this machine";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-pty-"));
}

function cleanUp(dir: string, term: PtyTerminal | null): void {
  try { term?.close(); } catch { /* the assertion already failed; cleanup must not mask it */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold the folder briefly */ }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll the terminal until `needle` shows up, so slow shell startup never turns into a fixed sleep race. */
async function waitFor(term: PtyTerminal, needle: string, timeoutMs = 20000): Promise<TerminalSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let last = term.read(0);
  while (Date.now() < deadline) {
    if (last.output.includes(needle)) return last;
    await sleep(50);
    last = term.read(0);
  }
  throw new Error(`timed out waiting for ${JSON.stringify(needle)}; last output: ${JSON.stringify(last.output.slice(-600))}`);
}

/** The shell has printed something (its prompt differs per shell, so do not match on a prompt string). */
async function waitForOutput(term: PtyTerminal, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (term.read(0).output.length > 0) return;
    await sleep(50);
  }
  throw new Error("timed out waiting for the shell to produce output");
}

test("ptyAvailable reports node-pty loadability", { skip }, () => {
  assert.equal(available, true, "the remaining pty tests assume a loadable node-pty");
  assert.equal(ptyAvailable(), true, "repeated probes keep reporting the same answer");
});

test("listShells orders the Windows shells pwsh, Windows PowerShell, Git Bash, WSL, cmd", () => {
  const win = path.win32;
  const files = new Set([
    win.join("C:\\tools", "pwsh.EXE"),
    win.join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    win.join("C:\\git", "bin", "bash.exe"),
    win.join("C:\\Windows", "System32", "wsl.exe"),
    win.join("C:\\Windows", "System32", "cmd.exe"),
  ].map((file) => file.toLowerCase()));
  const probe = {
    platform: "win32" as NodeJS.Platform,
    env: {
      PATH: "C:\\tools;C:\\git\\bin;C:\\Windows\\System32",
      PATHEXT: ".EXE",
      SystemRoot: "C:\\Windows",
    },
    // A real stat is case-insensitive on Windows, so the fake one is too.
    isFile: (candidate: string) => files.has(candidate.toLowerCase()),
  };

  const shells = listShells(probe);
  assert.deepEqual(shells.map((shell) => shell.id), ["pwsh", "powershell", "git-bash", "wsl", "cmd"]);
  assert.deepEqual(shells.map((shell) => shell.kind), ["powershell", "powershell", "bash", "wsl", "cmd"]);
  // Profiles keep loading: a logo flag only, never -NoProfile.
  assert.deepEqual(shells[0].args, ["-NoLogo"]);
  assert.deepEqual(shells[2].args, ["-l"]);
  assert.deepEqual(shells[3].args, []);
  // The default is the first entry.
  assert.equal(resolveShell(undefined, probe).id, "pwsh");
  assert.equal(resolveShell(undefined, probe).file, win.join("C:\\tools", "pwsh.EXE"));
});

test("listShells reports only the shells that are installed", () => {
  const win = path.win32;
  const only = win.join("C:\\Windows", "System32", "cmd.exe");
  const probe = {
    platform: "win32" as NodeJS.Platform,
    env: { PATH: "", PATHEXT: ".EXE", SystemRoot: "C:\\Windows" },
    isFile: (candidate: string) => candidate === only,
  };
  assert.deepEqual(listShells(probe).map((shell) => shell.id), ["cmd"]);
});

test("Git Bash is found in its usual folders when it is not on PATH", () => {
  const win = path.win32;
  const wanted = win.join("C:\\PF86", "Git", "bin", "bash.exe");
  const probe = {
    platform: "win32" as NodeJS.Platform,
    env: { PATH: "", PATHEXT: ".EXE", SystemRoot: "C:\\Windows", "ProgramFiles(x86)": "C:\\PF86" },
    isFile: (candidate: string) => candidate === wanted,
  };
  const shells = listShells(probe);
  assert.deepEqual(shells.map((shell) => shell.id), ["git-bash"]);
  assert.equal(shells[0].file, wanted);
});

test("on POSIX the list starts with $SHELL, then zsh, bash and fish", () => {
  const probe = {
    platform: "linux" as NodeJS.Platform,
    env: { SHELL: "/opt/homebrew/bin/fish", PATH: "/usr/bin:/bin" },
    isFile: (candidate: string) => ["/opt/homebrew/bin/fish", "/usr/bin/zsh", "/bin/bash"].includes(candidate),
  };
  const shells = listShells(probe);
  assert.deepEqual(shells.map((shell) => shell.id), ["fish", "zsh", "bash"]);
  assert.equal(shells[0].file, "/opt/homebrew/bin/fish", "$SHELL wins over the PATH entries");
  assert.deepEqual(shells[0].args, ["-l"], "a login shell, so the user's profile loads");
  assert.ok(shells.every((shell) => shell.kind === "posix"));
});

test("resolveShell takes an id from the list or an absolute path, and refuses anything else", () => {
  const win = path.win32;
  const files = new Set([
    win.join("C:\\tools", "pwsh.EXE"),
    win.join("C:\\git", "bin", "bash.exe"),
    win.join("C:\\Windows", "System32", "cmd.exe"),
  ].map((file) => file.toLowerCase()));
  const probe = {
    platform: "win32" as NodeJS.Platform,
    env: { PATH: "C:\\tools;C:\\git\\bin", PATHEXT: ".EXE", SystemRoot: "C:\\Windows" },
    isFile: (candidate: string) => files.has(candidate.toLowerCase()),
  };

  const byId = resolveShell("git-bash", probe);
  // The PATH probe builds the name from PATHEXT, so the extension's case is the platform's, not ours.
  assert.equal(byId.file.toLowerCase(), win.join("C:\\git", "bin", "bash.exe").toLowerCase());
  assert.deepEqual(byId.args, ["-l"]);

  const byPath = resolveShell("C:\\Windows\\System32\\cmd.exe", probe);
  assert.equal(byPath.file, win.join("C:\\Windows", "System32", "cmd.exe"));
  assert.equal(byPath.kind, "cmd");
  assert.deepEqual(byPath.args, []);

  assert.throws(
    () => resolveShell("not-a-shell", probe),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /not-a-shell/, "the error names the shell that was asked for");
      assert.match(error.message, /pwsh/, "the error names the shells that are available");
      return true;
    },
  );
  assert.throws(() => resolveShell("C:\\nope\\nope.exe", probe), /was not found/);
  assert.throws(() => resolveShell("   ", probe), /was empty/);
});

test("this machine's shells are absolute files that exist", () => {
  const shells = listShells();
  assert.ok(shells.length > 0, "the terminal needs at least one shell");
  for (const shell of shells) {
    assert.ok(path.isAbsolute(shell.file), `${shell.id} is an absolute path: ${shell.file}`);
    assert.ok(fs.existsSync(shell.file), `${shell.id} exists: ${shell.file}`);
    assert.ok(shell.id && shell.label && shell.kind, `${shell.id} carries an id, a label and a kind`);
  }
  if (shells.some((shell) => shell.id === "pwsh")) {
    assert.equal(shells[0].id, "pwsh", "PowerShell 7 is the default when it is installed");
  }
  assert.equal(resolveShell().id, shells[0].id, "no request means the first shell");
});

test("persistent shell state: cwd and exported variables survive commands", { skip: skipPosix }, async () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, "sub"));
  const term = new PtyTerminal(dir, "pty-test", "state", { shell: posix ?? undefined });
  try {
    // The marker is assembled from two quoted parts so the echoed command never contains the literal marker.
    term.write('cd sub && echo "MARK""CWD:"$(pwd)"END"\r');
    const cwdSnap = await waitFor(term, "MARKCWD:");
    const cwd = cwdSnap.output.match(/MARKCWD:([^\r\n]*?)END/);
    assert.ok(cwd, `pwd marker missing: ${JSON.stringify(cwdSnap.output.slice(-300))}`);
    assert.ok(cwd[1].endsWith("/sub"), `cwd should stay in sub, got ${JSON.stringify(cwd[1])}`);
    assert.ok(cwd[1].includes(path.basename(dir)), `cwd should live under ${path.basename(dir)}`);

    term.write('echo "MARK""AFTER:"$(pwd)"END"\r');
    const after = await waitFor(term, "MARKAFTER:");
    const afterCwd = after.output.match(/MARKAFTER:([^\r\n]*?)END/);
    assert.ok(afterCwd, "second pwd marker missing");
    assert.ok(afterCwd[1].endsWith("/sub"), "a following command still runs in the changed directory");

    term.write('export FOO=bar; echo "MARK""FOO:"$FOO"END"\r');
    const env = await waitFor(term, "MARKFOO:barEND");
    assert.ok(env.output.includes("MARKFOO:barEND"), "exported variable is visible to later commands");
  } finally {
    cleanUp(dir, term);
  }
});

test("read(after) returns only the new blocks and cursor advances", { skip: skipPosix }, async () => {
  const dir = tmpDir();
  const term = new PtyTerminal(dir, "pty-test", "incremental", { shell: posix ?? undefined });
  try {
    term.write('echo "MARK""A"\r');
    const first = await waitFor(term, "MARKA");
    assert.ok(first.cursor > 0, "cursor counts produced blocks");
    const cursor = first.cursor;

    term.write('echo "MARK""B"\r');
    const deadline = Date.now() + 20000;
    let delta = term.read(cursor);
    while (Date.now() < deadline && !delta.output.includes("MARKB")) {
      await sleep(50);
      delta = term.read(cursor);
    }
    assert.ok(delta.output.includes("MARKB"), `incremental read missed the second command: ${JSON.stringify(delta.output.slice(-300))}`);
    assert.ok(!delta.output.includes("MARKA"), "incremental read must not replay earlier output");
    assert.ok(delta.cursor > cursor, "cursor advances after new output");

    const full = term.read(0);
    assert.ok(full.output.includes("MARKA") && full.output.includes("MARKB"), "read(0) replays the whole buffer");
    assert.ok(full.output.includes('echo "MARK""A"') || /\u001b\[/.test(full.output), "output keeps command echo or ANSI escapes");
  } finally {
    cleanUp(dir, term);
  }
});

test("a subscriber hears each block with the cursor after it, and stops when it unsubscribes", { skip: skipPosix }, async () => {
  const dir = tmpDir();
  const term = new PtyTerminal(dir, "pty-test", "subscribe", { shell: posix ?? undefined });
  try {
    const heard: { chunk: string; cursor: number }[] = [];
    const unsubscribe = term.onData((chunk, cursor) => heard.push({ chunk, cursor }));
    term.write('echo "MARK""SUB"\r');
    await waitFor(term, "MARKSUB");
    assert.ok(heard.length > 0, "the subscriber was called");
    assert.ok(heard.some((entry) => entry.chunk.includes("MARKSUB")), "the subscriber sees the block that carries the marker");
    assert.ok(heard.every((entry) => Number.isInteger(entry.cursor) && entry.cursor > 0), "every block carries a cursor");
    assert.equal(heard[heard.length - 1].cursor, term.read(0).cursor, "the cursor matches the buffer");

    unsubscribe();
    const seen = heard.length;
    term.write('echo "MARK""AFTER"\r');
    await waitFor(term, "MARKAFTER");
    assert.equal(heard.length, seen, "an unsubscribed listener hears nothing more");
  } finally {
    cleanUp(dir, term);
  }
});

test("resize(120, 40) changes the pty size", { skip: skipPosix }, async () => {
  const dir = tmpDir();
  const term = new PtyTerminal(dir, "pty-test", "resize", { shell: posix ?? undefined });
  try {
    await waitForOutput(term);
    assert.doesNotThrow(() => term.resize(120, 40));
    term.write('echo "MARK""SIZE:"$(stty size)"END"\r');
    const snap = await waitFor(term, "MARKSIZE:");
    const size = snap.output.match(/MARKSIZE:(\d+) (\d+)END/);
    assert.ok(size, `stty marker missing: ${JSON.stringify(snap.output.slice(-300))}`);
    assert.equal(`${size[1]} ${size[2]}`, "40 120", "stty size reflects the new rows/cols");
  } finally {
    cleanUp(dir, term);
  }
});

test("ANSI escape output is preserved verbatim", { skip: skipPosix }, async () => {
  const dir = tmpDir();
  const term = new PtyTerminal(dir, "pty-test", "ansi", { shell: posix ?? undefined });
  try {
    await waitForOutput(term);
    term.write("printf '\\033[2J'; echo 'MARK''ESCEND'\r");
    const snap = await waitFor(term, "MARKESCEND");
    assert.ok(snap.output.includes("\u001b[2J"), "clear-screen escape reaches the reader unchanged");
  } finally {
    cleanUp(dir, term);
  }
});

test("close is idempotent and reports exit", { skip }, async () => {
  const dir = tmpDir();
  const term = new PtyTerminal(dir, "pty-test", "close");
  try {
    await waitForOutput(term);
    const codes: number[] = [];
    term.onExit = (code) => codes.push(code);
    term.close();
    assert.equal(term.running(), false, "running() is false after close");
    const snap = term.read(0);
    assert.notEqual(snap.exit, null, "exit is reported after close");
    assert.doesNotThrow(() => term.close());
    await sleep(300);
    assert.equal(codes.length, 1, "onExit fires once, not once per close");
  } finally {
    cleanUp(dir, term);
  }
});

test("an unknown shell fails with a readable error", { skip }, () => {
  const dir = tmpDir();
  try {
    assert.throws(
      () => new PtyTerminal(dir, "pty-test", "bad-shell", { shell: "definitely-not-a-shell" }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /definitely-not-a-shell/, "the error names the shell that failed");
        return true;
      },
    );
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp folder, best effort */ }
  }
});
