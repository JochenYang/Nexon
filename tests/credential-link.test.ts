import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { decide, decideBuiltinTool, inspectCommand, isCredentialPath } from "../src/policy.js";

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

function linkDirectory(target: string, link: string): boolean {
  try {
    fs.symlinkSync(target, link, "junction");
    return true;
  } catch {
    try {
      fs.symlinkSync(target, link, "dir");
      return true;
    } catch {
      return false;
    }
  }
}

function linkFile(target: string, link: string): boolean {
  try {
    fs.symlinkSync(target, link, "file");
    return true;
  } catch {
    return false;
  }
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("credential policy: a link that hides a credential file is refused in every mode", (t) => {
  const root = tmp("credential-link");
  const cwd = path.join(root, "work");
  const outside = path.join(root, "outside");
  write(path.join(outside, ".aws", "credentials"), "aws_secret_access_key = x\n");
  fs.mkdirSync(cwd, { recursive: true });
  if (!linkDirectory(path.join(outside, ".aws"), path.join(cwd, "link"))) {
    t.skip("directory links/junctions are not permitted on this platform");
    return;
  }

  // The lexical name alone cannot see it: only the real path shows `.aws/credentials`.
  assert.equal(isCredentialPath("link/credentials"), false);
  assert.equal(inspectCommand("cat link/credentials", cwd).credential, true);
  for (const mode of ["plan", "confirm", "autonomous", "full"] as const) {
    assert.deepEqual(decide("cat link/credentials", mode, cwd), { action: "deny", reason: "credential" }, mode);
  }
  // The read tool is guarded too, so a policy decision and the tool agree.
  assert.deepEqual(
    decideBuiltinTool("read", { path: "link/credentials" }, "confirm", cwd),
    { action: "deny", reason: "credential" },
  );
  // A command hidden in an interpreter is still a read of that file.
  assert.deepEqual(decide("bash -c 'cat link/credentials'", "full", cwd), { action: "deny", reason: "credential" });
});

test("credential policy: a link to an ordinary file keeps the previous verdict", (t) => {
  const root = tmp("credential-plain-link");
  const cwd = path.join(root, "work");
  const outside = path.join(root, "outside");
  write(path.join(outside, "plain", "notes.txt"), "notes\n");
  fs.mkdirSync(cwd, { recursive: true });
  if (!linkDirectory(path.join(outside, "plain"), path.join(cwd, "plain"))) {
    t.skip("directory links/junctions are not permitted on this platform");
    return;
  }

  assert.equal(inspectCommand("cat plain/notes.txt", cwd).credential, false);
  assert.deepEqual(decide("cat plain/notes.txt", "confirm", cwd), { action: "allow" });
  // The credential-shaped name itself is still refused, link or not.
  assert.deepEqual(decide("cat plain/.env", "confirm", cwd), { action: "deny", reason: "credential" });
});

test("credential policy: a %name% folder is literal to bash, so its real path is inspected", (t) => {
  const root = tmp("credential-percent-link");
  const cwd = path.join(root, "work");
  const outside = path.join(root, "outside");
  write(path.join(outside, ".aws", "credentials"), "aws_secret_access_key = not-a-real-key\n");
  fs.mkdirSync(cwd, { recursive: true });
  if (!linkDirectory(path.join(outside, ".aws"), path.join(cwd, "%foo%"))) {
    t.skip("directory links/junctions are not permitted on this platform");
    return;
  }

  // Git Bash does not expand %NAME%, so `%foo%` is the literal folder name: the real path must be
  // inspected instead of being skipped as a shell-expanded target (which is the system shell's rule).
  assert.equal(isCredentialPath("%foo%/credentials"), false);
  assert.equal(inspectCommand("cat %foo%/credentials", cwd).credential, true);
  for (const mode of ["plan", "confirm", "autonomous", "full"] as const) {
    assert.deepEqual(decide("cat %foo%/credentials", mode, cwd), { action: "deny", reason: "credential" }, mode);
  }
  // The read tool and an interpreter wrapping the same command are guarded too.
  assert.deepEqual(
    decideBuiltinTool("read", { path: "%foo%/credentials" }, "confirm", cwd),
    { action: "deny", reason: "credential" },
  );
  assert.deepEqual(decide("bash -c 'cat %foo%/credentials'", "full", cwd), { action: "deny", reason: "credential" });
});

test("credential policy: a %name% folder to an ordinary file keeps the previous verdict", (t) => {
  const root = tmp("credential-percent-plain");
  const cwd = path.join(root, "work");
  const outside = path.join(root, "outside");
  write(path.join(outside, "plain", "notes.txt"), "notes\n");
  fs.mkdirSync(cwd, { recursive: true });
  if (!linkDirectory(path.join(outside, "plain"), path.join(cwd, "%plain%"))) {
    t.skip("directory links/junctions are not permitted on this platform");
    return;
  }

  assert.equal(inspectCommand("cat %plain%/notes.txt", cwd).credential, false);
  assert.deepEqual(decide("cat %plain%/notes.txt", "confirm", cwd), { action: "allow" });
});

test("credential policy: a literal %NAME% path that does not exist is not a credential", () => {
  const cwd = tmp("credential-percent-missing");
  // `%NAME%` is literal to bash; a path under it that does not exist cannot reach a credential, so
  // the realpath check must fail closed rather than report a false positive. This holds only while
  // nothing local is named that way: if an executor that expands `%NAME%` is ever gated, the scope
  // rule and this expectation have to change together.
  assert.equal(isCredentialPath("%USERPROFILE%/credentials"), false);
  assert.equal(inspectCommand("cat %USERPROFILE%/credentials", cwd).credential, false);
  assert.deepEqual(decide("cat %USERPROFILE%/credentials", "confirm", cwd), { action: "allow" });
});

test("credential policy: a bare %name% file link is inspected through its real path", (t) => {
  const root = tmp("credential-percent-file");
  const cwd = path.join(root, "work");
  const outside = path.join(root, "outside");
  write(path.join(outside, ".env"), "TOKEN=not-a-real-token\n");
  fs.mkdirSync(cwd, { recursive: true });
  // A name without a separator takes the other branch: it is resolved only when it is itself a link.
  if (!linkFile(path.join(outside, ".env"), path.join(cwd, "%key%"))) {
    t.skip("file links are not permitted on this platform");
    return;
  }

  assert.equal(isCredentialPath("%key%"), false);
  assert.equal(inspectCommand("cat %key%", cwd).credential, true);
  for (const mode of ["plan", "confirm", "autonomous", "full"] as const) {
    assert.deepEqual(decide("cat %key%", mode, cwd), { action: "deny", reason: "credential" }, mode);
  }
  assert.deepEqual(decideBuiltinTool("read", { path: "%key%" }, "confirm", cwd), { action: "deny", reason: "credential" });
});

test("credential policy: a nested %name% folder is reached by a redirect and by rev:path too", (t) => {
  const root = tmp("credential-percent-nested");
  const cwd = path.join(root, "work");
  const outside = path.join(root, "outside");
  write(path.join(outside, ".aws", "credentials"), "aws_secret_access_key = not-a-real-key\n");
  fs.mkdirSync(path.join(cwd, "dir"), { recursive: true });
  if (!linkDirectory(path.join(outside, ".aws"), path.join(cwd, "dir", "%nested%"))) {
    t.skip("directory links/junctions are not permitted on this platform");
    return;
  }

  for (const command of [
    "cat dir/%nested%/credentials",
    "cat < dir/%nested%/credentials",
    "git show HEAD:dir/%nested%/credentials",
  ]) {
    assert.equal(inspectCommand(command, cwd).credential, true, command);
    assert.deepEqual(decide(command, "confirm", cwd), { action: "deny", reason: "credential" }, command);
  }
});

const ALL_MODES = ["plan", "confirm", "autonomous", "full"] as const;

test("credential policy: a glob in a home-expanded credential store is refused (F2)", () => {
  const cwd = tmp("credential-glob");
  const commands = [
    "cat $HOME/.ssh/id_*",
    "head -1 ~/.ssh/id_rsa",
    "cat ${HOME}/.ssh/id_ed25519",
    "grep -r secret ~/.aws",
    "cat ~/.ssh/*",
  ];
  for (const command of commands) {
    assert.equal(inspectCommand(command, cwd).credential, true, command);
    for (const mode of ALL_MODES) {
      assert.deepEqual(decide(command, mode, cwd), { action: "deny", reason: "credential" }, `${mode}: ${command}`);
    }
  }
  // A home-expanded read of an ordinary file is still a read.
  assert.equal(inspectCommand("cat $HOME/notes.txt", cwd).credential, false);
  assert.equal(inspectCommand("head -1 ~/notes.md", cwd).credential, false);
});

test("credential policy: realpath runs only for a path that has a link (F3)", (t) => {
  const root = tmp("credential-lstat");
  const cwd = path.join(root, "work");
  write(path.join(cwd, "dir", "notes.txt"), "notes\n");

  const original = fs.realpathSync.native;
  let calls = 0;
  fs.realpathSync.native = ((...args: Parameters<typeof original>) => {
    calls += 1;
    return original(...args);
  }) as typeof original;
  try {
    assert.equal(inspectCommand("cat dir/notes.txt", cwd).credential, false);
    assert.equal(calls, 0, "an ordinary path is not realpath'd");
    assert.equal(inspectCommand("cat missing/deep/file.txt", cwd).credential, false);
    assert.equal(calls, 0, "a path that does not exist is not realpath'd");

    if (!linkDirectory(path.join(cwd, "dir"), path.join(cwd, "dir-link"))) {
      t.skip("directory links/junctions are not permitted on this platform");
      return;
    }
    assert.equal(inspectCommand("cat dir-link/notes.txt", cwd).credential, false);
    assert.ok(calls >= 1, "a link is resolved after lstat says it is one");

    // A broken link names nothing this process can see; it is skipped rather than resolved.
    try {
      fs.symlinkSync(path.join(cwd, "does-not-exist"), path.join(cwd, "broken"), "file");
    } catch {
      t.skip("file links are not permitted on this platform");
      return;
    }
    assert.equal(inspectCommand("cat broken", cwd).credential, false);
  } finally {
    fs.realpathSync.native = original;
  }
});

test("credential policy: a UNC path that names a credential is refused (F4)", (t) => {
  if (process.platform !== "win32") {
    t.skip("a UNC spelling is only a path on Windows");
    return;
  }
  const cwd = tmp("credential-unc");
  for (const command of [
    "cat \\\\host\\share\\.env",
    "cat \\\\host\\share\\.aws\\credentials",
    "cat \\\\host\\share\\.ssh\\id_rsa",
  ]) {
    assert.equal(inspectCommand(command, cwd).credential, true, command);
    for (const mode of ALL_MODES) {
      assert.deepEqual(decide(command, mode, cwd), { action: "deny", reason: "credential" }, `${mode}: ${command}`);
    }
  }
  // An ordinary name on a share is not a credential; its read stays an outside read, not a deny.
  assert.equal(inspectCommand("cat \\\\host\\share\\notes.txt", cwd).credential, false);
});

test("credential policy: a link whose name holds a literal $, backtick or leading ~ is followed (H1)", (t) => {
  const root = tmp("credential-literal-link");
  const cwd = path.join(root, "work");
  const outside = path.join(root, "outside");
  write(path.join(outside, ".aws", "credentials"), "aws_secret_access_key = not-a-real-key\n");
  fs.mkdirSync(cwd, { recursive: true });

  for (const name of ["a$b", "a`b", "~link"]) {
    if (!linkDirectory(path.join(outside, ".aws"), path.join(cwd, name))) {
      t.skip("directory links/junctions are not permitted on this platform");
      return;
    }
    // Quoting keeps the shell from expanding the name: the link on disk is the target.
    const command = `cat '${name}/credentials'`;
    assert.equal(inspectCommand(command, cwd).credential, true, command);
    for (const mode of ALL_MODES) {
      assert.deepEqual(decide(command, mode, cwd), { action: "deny", reason: "credential" }, `${mode}: ${command}`);
    }
  }
});

test("credential policy: reading through a link to a credential store is refused (H5)", (t) => {
  const root = tmp("credential-store-link");
  const cwd = path.join(root, "work");
  const outside = path.join(root, "outside");
  write(path.join(outside, ".aws", "credentials"), "aws_secret_access_key = not-a-real-key\n");
  fs.mkdirSync(cwd, { recursive: true });
  if (!linkDirectory(path.join(outside, ".aws"), path.join(cwd, "link"))) {
    t.skip("directory links/junctions are not permitted on this platform");
    return;
  }

  for (const command of ["grep -r FAKE link", "cat link/*", "cat link/credentials", "ls link"]) {
    assert.equal(inspectCommand(command, cwd).credential, true, command);
    for (const mode of ALL_MODES) {
      assert.deepEqual(decide(command, mode, cwd), { action: "deny", reason: "credential" }, `${mode}: ${command}`);
    }
  }

  // The same shape over an ordinary folder stays readable: the folder being a credential store is
  // what makes every read below it one.
  write(path.join(outside, "plain", "notes.txt"), "notes\n");
  if (!linkDirectory(path.join(outside, "plain"), path.join(cwd, "plain"))) return;
  assert.equal(inspectCommand("grep -r notes plain", cwd).credential, false);
  assert.equal(inspectCommand("cat plain/notes.txt", cwd).credential, false);
  assert.deepEqual(decide("cat plain/notes.txt", "full", cwd), { action: "allow" });
});
