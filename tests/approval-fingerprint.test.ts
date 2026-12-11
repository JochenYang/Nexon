import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ApprovalLedger,
  approvalKey,
  approvalScope,
  decide,
  decideBuiltinTool,
  rememberableReason,
} from "../src/policy.js";

const tempDirs: string[] = [];

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** Write new content and give it an unambiguous mtime even on a coarse clock. */
function rewrite(file: string, text: string): void {
  fs.writeFileSync(file, text);
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(file, later, later);
}

function touch(file: string): void {
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(file, later, later);
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test("approval scope: a target only the shell can resolve is marked unverifiable", () => {
  const cwd = tmpDir("approve-scope");
  // The shell expands these; this process does not, so no grant may be recorded against a
  // fingerprint that never covered the real file (the old bug resolved `~/notes.txt` to
  // `<cwd>/~/notes.txt` and treated the rule as verified).
  assert.deepEqual(approvalScope("rm ~/notes.txt", undefined, cwd), { kind: "unresolvable" });
  assert.deepEqual(approvalScope("rm ~other/notes.txt", undefined, cwd), { kind: "unresolvable" });
  assert.deepEqual(
    approvalScope("", { name: "write", args: { path: "~/notes.txt", content: "x" } }, cwd),
    { kind: "unresolvable" },
  );
  // Process substitution and Windows `%VAR%` expansion are the same case: the target is produced
  // or expanded by a shell, not named as a path this process can watch.
  assert.deepEqual(approvalScope("diff <(cat a) <(cat b)", undefined, cwd), { kind: "unresolvable" });
  assert.deepEqual(approvalScope("rm %USERPROFILE%/notes.txt", undefined, cwd), { kind: "unresolvable" });
  // A bare name that does not exist yet cannot narrow the rule; once the folder holds it, it can.
  assert.deepEqual(approvalScope("rm build", undefined, cwd), { kind: "workspace" });
  fs.mkdirSync(path.join(cwd, "build"));
  const scope = approvalScope("rm build", undefined, cwd);
  assert.equal(scope.kind, "paths");
  if (scope.kind === "paths") assert.deepEqual(scope.paths, [path.join(cwd, "build")]);
});

test("approval scope: on Windows a Git Bash root or UNC path is unverifiable", (t) => {
  if (process.platform !== "win32") {
    t.skip("Git Bash's leading-slash root mapping only applies on Windows");
    return;
  }
  const cwd = tmpDir("approve-msys");
  // `path.resolve` would name `C:\dev\null` and `C:\tmp\x`; the command touches neither.
  assert.deepEqual(approvalScope("echo hi > /dev/null", undefined, cwd), { kind: "unresolvable" });
  assert.deepEqual(approvalScope("cat /tmp/x", undefined, cwd), { kind: "unresolvable" });
  assert.deepEqual(
    approvalScope("", { name: "write", args: { path: "/tmp/x", content: "x" } }, cwd),
    { kind: "unresolvable" },
  );
  // A UNC share is refused too: its `lstat` can block on the network, so it is not fingerprinted.
  assert.deepEqual(approvalScope("cat //host/share/x", undefined, cwd), { kind: "unresolvable" });
  assert.deepEqual(approvalScope("cat \\\\host\\share\\x", undefined, cwd), { kind: "unresolvable" });

  const ledger = new ApprovalLedger();
  const command = "cat \\\\host\\share\\x";
  const scope = approvalScope(command, undefined, cwd);
  ledger.approve(approvalKey(command), scope, cwd);
  assert.equal(ledger.size, 0, "a UNC target is not stored");
  assert.equal(ledger.check(approvalKey(command), scope, cwd), "missing", "so the next attempt asks");
});

test("approval scope: a single-slash path stays absolute on POSIX", (t) => {
  if (process.platform === "win32") {
    t.skip("on Windows these are Git Bash paths, not file-system paths");
    return;
  }
  const cwd = tmpDir("approve-posix");
  assert.equal(approvalScope("cat /tmp/x", undefined, cwd).kind, "paths");
});

test("approval ledger: an unverifiable target is never granted", () => {
  const cwd = tmpDir("approve-unverifiable");
  const ledger = new ApprovalLedger();
  const command = "rm ~/notes.txt";
  const scope = approvalScope(command, undefined, cwd);
  assert.deepEqual(scope, { kind: "unresolvable" });
  ledger.approve(approvalKey(command), scope, cwd);
  assert.equal(ledger.size, 0, "a target the fingerprint cannot watch is not stored");
  assert.equal(ledger.check(approvalKey(command), scope, cwd), "missing", "so the next attempt asks");
});

test("approval ledger: a workspace grant expires when workspace content changes", () => {
  const cwd = tmpDir("approve-workspace");
  write(path.join(cwd, "src", "app.ts"), "one\n");
  write(path.join(cwd, ".git", "HEAD"), "ref: x\n");
  write(path.join(cwd, "node_modules", "dep", "index.js"), "export {};\n");

  const ledger = new ApprovalLedger();
  const key = approvalKey("npm test");
  const scope = { kind: "workspace" as const };

  assert.equal(ledger.approved(key, scope, cwd), false, "nothing is granted at the start");
  assert.equal(ledger.check(key, scope, cwd), "missing");
  ledger.approve(key, scope, cwd);
  assert.equal(ledger.approved(key, scope, cwd), true);
  assert.equal(ledger.check(key, scope, cwd), "valid");

  fs.readFileSync(path.join(cwd, "src", "app.ts"), "utf8");
  assert.equal(ledger.approved(key, scope, cwd), true, "reading never invalidates a grant");

  // A workspace fingerprint is metadata only, so a touch can invalidate it: that is the conservative
  // side of staying cheap, and the person is simply asked again.
  touch(path.join(cwd, "src", "app.ts"));
  ledger.invalidate();
  assert.equal(ledger.check(key, scope, cwd), "stale", "a workspace grant is metadata-sensitive");

  ledger.approve(key, scope, cwd);
  write(path.join(cwd, ".git", "HEAD"), "ref: y\n");
  write(path.join(cwd, "node_modules", "dep", "index.js"), "export const y = 1;\n");
  ledger.invalidate();
  assert.equal(ledger.approved(key, scope, cwd), true, ".git and node_modules are not the grant's content");

  rewrite(path.join(cwd, "src", "app.ts"), "two\n");
  ledger.invalidate();
  assert.equal(ledger.check(key, scope, cwd), "stale", "a changed file invalidates the grant");
  assert.equal(ledger.size, 0, "the stale grant is dropped instead of being reused");
  assert.equal(ledger.check(key, scope, cwd), "missing", "the report consumed the stale record");
});

test("approval ledger: a rule grant watches only the files the operation names", () => {
  const cwd = tmpDir("approve-rule");
  write(path.join(cwd, "package.json"), "{ \"name\": \"x\" }\n");
  write(path.join(cwd, "notes.md"), "notes\n");

  const ledger = new ApprovalLedger();
  const tool = { name: "write", args: { path: "package.json", content: "{}" } };
  const key = approvalKey("", tool);
  const scope = approvalScope("", tool, cwd);
  assert.equal(scope.kind, "paths");
  ledger.approve(key, scope, cwd);

  // A rule grant hashes contents, so a touch and an unrelated edit leave it valid.
  touch(path.join(cwd, "package.json"));
  ledger.invalidate();
  assert.equal(ledger.approved(key, scope, cwd), true, "a timestamp touch is not a content change");

  write(path.join(cwd, "notes.md"), "other notes\n");
  ledger.invalidate();
  assert.equal(ledger.approved(key, scope, cwd), true, "an unrelated file does not invalidate it");

  fs.readFileSync(path.join(cwd, "package.json"));
  assert.equal(ledger.approved(key, scope, cwd), true, "a read of the named file does not either");

  rewrite(path.join(cwd, "package.json"), "{ \"name\": \"y\" }\n");
  ledger.invalidate();
  assert.equal(ledger.approved(key, scope, cwd), false, "the named file's content is what the rule rests on");
});

test("approval ledger: a workspace fingerprint reads no file contents", () => {
  const cwd = tmpDir("approve-metadata");
  write(path.join(cwd, "app.ts"), "one\n");
  const original = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = ((...args: Parameters<typeof original>) => {
    reads += 1;
    return original(...args);
  }) as typeof original;
  try {
    const ledger = new ApprovalLedger();
    ledger.approve(approvalKey("npm test"), { kind: "workspace" }, cwd);
    assert.equal(reads, 0, "a workspace-level grant must stay cheap: metadata only, no content reads");
  } finally {
    fs.readFileSync = original;
  }
});

test("approval ledger: approve reads the content now instead of reusing a cached fingerprint", () => {
  const cwd = tmpDir("approve-fresh");
  write(path.join(cwd, "app.ts"), "one\n");
  const ledger = new ApprovalLedger();
  const scope = { kind: "workspace" as const };

  ledger.approve(approvalKey("npm test"), scope, cwd); // fills the cache with the old content
  rewrite(path.join(cwd, "app.ts"), "two\n");
  const second = approvalKey("npm run build");
  ledger.approve(second, scope, cwd); // must describe the content on disk now
  ledger.invalidate();
  assert.equal(
    ledger.check(second, scope, cwd),
    "valid",
    "the second grant was recorded against the new content, not the cached old one",
  );
});

test("approval ledger: a cached fingerprint expires after its TTL", () => {
  const cwd = tmpDir("approve-ttl");
  write(path.join(cwd, "app.ts"), "one\n");
  let clock = 1_000;
  const ledger = new ApprovalLedger({ now: () => clock, ttlMs: 500 });
  const key = approvalKey("npm test");
  const scope = { kind: "workspace" as const };

  ledger.approve(key, scope, cwd);
  rewrite(path.join(cwd, "app.ts"), "two\n");
  assert.equal(ledger.approved(key, scope, cwd), true, "the value is still cached");
  clock += 501;
  assert.equal(
    ledger.check(key, scope, cwd),
    "stale",
    "once the TTL passes, the check walks again and sees the change even without a tool ending",
  );
});

test("approval ledger: fingerprints are cached until a write invalidates them", () => {
  const cwd = tmpDir("approve-cache");
  write(path.join(cwd, "app.ts"), "one\n");
  const ledger = new ApprovalLedger();
  const key = approvalKey("npm test");
  const scope = { kind: "workspace" as const };

  ledger.approve(key, scope, cwd);
  rewrite(path.join(cwd, "app.ts"), "two\n");
  assert.equal(
    ledger.approved(key, scope, cwd),
    true,
    "without an invalidate the cached fingerprint is reused instead of walking the tree again",
  );
  ledger.invalidate();
  assert.equal(ledger.approved(key, scope, cwd), false, "the write invalidates the cached value");
});

test("approval ledger: a fingerprint budget that cannot cover the target fails closed", () => {
  const cwd = tmpDir("approve-budget");
  write(path.join(cwd, "a.txt"), "a\n");
  write(path.join(cwd, "b.txt"), "b\n");
  write(path.join(cwd, "c.txt"), "c\n");
  const scope = { kind: "workspace" as const };

  // Too big to fingerprint at approval time: no grant is stored, so nothing can be reused later.
  const denied = new ApprovalLedger({ budget: 2 });
  denied.approve(approvalKey("npm test"), scope, cwd);
  assert.equal(denied.size, 0, "an incomplete fingerprint cannot be granted");
  assert.equal(denied.check(approvalKey("npm test"), scope, cwd), "missing");

  // A grant given while the folder was small stops covering it once the walk cannot finish.
  const ledger = new ApprovalLedger({ budget: 5 });
  ledger.approve(approvalKey("npm test"), scope, cwd);
  assert.equal(ledger.check(approvalKey("npm test"), scope, cwd), "valid");
  for (let index = 0; index < 4; index++) write(path.join(cwd, `extra-${index}.txt`), "x\n");
  ledger.invalidate();
  assert.equal(
    ledger.check(approvalKey("npm test"), scope, cwd),
    "stale",
    "a walk that hits its budget must re-ask, not keep the old grant",
  );
  assert.equal(ledger.size, 0);
});

test("decide: an approved change is not asked again until the content it covered changes", () => {
  const cwd = tmpDir("approve-decide");
  write(path.join(cwd, "src", "app.ts"), "one\n");
  const ledger = new ApprovalLedger();
  // A verifiable in-folder change: an opaque executor (`npm test`) never keeps a grant.
  const command = "mkdir -p build";

  assert.deepEqual(decide(command, "confirm", cwd, ledger), { action: "ask", reason: "confirm" });
  ledger.approve(approvalKey(command), approvalScope(command, undefined, cwd), cwd);
  assert.deepEqual(decide(command, "confirm", cwd, ledger), { action: "allow" });
  assert.deepEqual(decide(command, "confirm", cwd, ledger), { action: "allow" }, "an unchanged folder does not re-ask");

  rewrite(path.join(cwd, "src", "app.ts"), "two\n");
  ledger.invalidate();
  assert.deepEqual(
    decide(command, "confirm", cwd, ledger),
    { action: "ask", reason: "confirm", stale: true },
    "the changed content turns the old grant into a stale one",
  );
  assert.equal(ledger.size, 0, "the stale grant is dropped once it is reported");
  assert.deepEqual(
    decide(command, "confirm", cwd, ledger),
    { action: "ask", reason: "confirm" },
    "the next question is a plain one: the stale grant is no longer there to report",
  );
});

test("decideBuiltinTool: a write approval follows the target file", () => {
  const cwd = tmpDir("approve-tool");
  write(path.join(cwd, "a.txt"), "one\n");
  write(path.join(cwd, "b.txt"), "other\n");
  const ledger = new ApprovalLedger();
  const args = { path: "a.txt", content: "replaced" };
  const key = approvalKey("", { name: "write", args });
  const scope = approvalScope("", { name: "write", args }, cwd);

  assert.deepEqual(decideBuiltinTool("write", args, "confirm", cwd, ledger), { action: "ask", reason: "confirm" });
  ledger.approve(key, scope, cwd);
  assert.deepEqual(decideBuiltinTool("write", args, "confirm", cwd, ledger), { action: "allow" });

  write(path.join(cwd, "b.txt"), "unrelated\n");
  ledger.invalidate();
  assert.deepEqual(decideBuiltinTool("write", args, "confirm", cwd, ledger), { action: "allow" });

  rewrite(path.join(cwd, "a.txt"), "two\n");
  ledger.invalidate();
  assert.deepEqual(
    decideBuiltinTool("write", args, "confirm", cwd, ledger),
    { action: "ask", reason: "confirm", stale: true },
    "a changed target marks the new question stale",
  );

  // A mode that refuses still refuses, whatever grant is around.
  assert.deepEqual(decideBuiltinTool("write", args, "plan", cwd, ledger), { action: "deny", reason: "plan" });
});

test("decide: network and broad asks are never answered from a grant", () => {
  const cwd = tmpDir("approve-network");
  const ledger = new ApprovalLedger();
  assert.equal(rememberableReason("network"), false);
  assert.equal(rememberableReason("broad"), false);
  assert.equal(rememberableReason("confirm"), true);
  assert.equal(rememberableReason("outside"), true);

  // Even if a caller records one, the policy does not let it stand for the next request: one fetch
  // stands for every host, and one search pattern for every file it could reach.
  const network = 'fetch {"url":"https://example.invalid/data"}';
  ledger.approve(approvalKey(network), approvalScope(network, undefined, cwd), cwd);
  assert.deepEqual(decide(network, "confirm", cwd, ledger), { action: "ask", reason: "network" });

  const broad = "rg -n TODO";
  ledger.approve(approvalKey(broad), approvalScope(broad, undefined, cwd), cwd);
  assert.deepEqual(decide(broad, "confirm", cwd, ledger), { action: "ask", reason: "broad" });
});

test("approval ledger: an excluded session folder does not invalidate a grant", () => {
  const cwd = tmpDir("approve-exclude");
  const session = path.join(cwd, ".nexon", "sessions", "s1");
  write(path.join(cwd, "src", "app.ts"), "one\n");
  write(path.join(session, "transcript.json"), "[]\n");

  const ledger = new ApprovalLedger({ exclude: [session] });
  const key = approvalKey("npm test");
  const scope = { kind: "workspace" as const };
  ledger.approve(key, scope, cwd);

  write(path.join(session, "transcript.json"), "[{\"role\":\"user\"}]\n");
  ledger.invalidate();
  assert.equal(ledger.approved(key, scope, cwd), true, "the harness's own writes are excluded");
});
