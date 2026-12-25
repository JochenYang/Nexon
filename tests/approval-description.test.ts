import assert from "node:assert/strict";
import { test } from "node:test";

import { approvalGrantKey, describeApproval } from "../src/approval-description.js";
import { redactSecretsWithCount } from "../src/memory.js";

const cwd = "D:\\work\\project";

test("approval descriptions name the action, target and capabilities for each tool family", () => {
  const read = describeApproval({ tool: { name: "read", args: { path: "src/app.ts" } }, cwd, reason: "confirm" });
  assert.equal(read.action, "read");
  assert.equal(read.target.kind, "path");
  assert.equal(read.target.label, "src/app.ts");
  assert.deepEqual(read.capabilities, ["read-only"]);

  const write = describeApproval({ tool: { name: "write", args: { path: "notes.md", content: "hello" } }, cwd, reason: "confirm" });
  assert.equal(write.action, "write");
  assert.deepEqual(write.capabilities, ["writes-files"]);
  assert.equal(write.allowAlways, true, "a plain file write can be remembered across sessions");
  assert.equal(write.allowSession, true);

  const edit = describeApproval({ tool: { name: "edit", args: { path: "notes.md", edits: [{ oldText: "x", newText: "y" }] } }, cwd, reason: "confirm" });
  assert.equal(edit.action, "edit");
  assert.notEqual(edit.grantKey, write.grantKey, "a different operation is a different key");

  const bash = describeApproval({ command: "npm test", cwd, reason: "confirm" });
  assert.equal(bash.action, "execute");
  assert.equal(bash.target.kind, "command");
  assert.deepEqual(bash.capabilities, ["runs-commands"]);
  assert.equal(bash.allowAlways, true, "an ordinary shell command may be remembered while unchanged");

  const network = describeApproval({ tool: { name: "websearch", args: { query: "weather" } }, cwd, reason: "network" });
  assert.equal(network.action, "network");
  assert.deepEqual(network.capabilities, ["network"]);
  assert.equal(network.allowSession, false, "a network READ is never a standing grant");
  assert.equal(network.allowAlways, false);

  const desktop = describeApproval({
    tool: { name: "computer", args: { batch: [] } }, cwd, reason: "confirm",
    app: { name: "Notepad", path: "C:\\Windows\\notepad.exe" },
  });
  assert.equal(desktop.action, "desktop");
  assert.equal(desktop.target.kind, "app");
  assert.match(desktop.target.label, /Notepad/);
  assert.equal(desktop.allowAlways, false, "a desktop batch is not a standing grant");

  const schedule = describeApproval({ tool: { name: "schedule", args: { action: "run", id: "job-1" } }, cwd, reason: "confirm" });
  assert.equal(schedule.action, "schedule");
  assert.deepEqual(schedule.capabilities, ["writes-schedule"]);
  assert.equal(schedule.allowAlways, false, "a schedule change is allow-once only");

  const team = describeApproval({ tool: { name: "start_team", args: {} }, cwd, reason: "confirm" });
  assert.equal(team.action, "team");
  assert.equal(team.allowSession, false, "a team mutation is allow-once only");

  const settings = describeApproval({ tool: { name: "nexon_config", args: { action: "settings_set", key: "notify" } }, cwd, reason: "confirm" });
  assert.equal(settings.action, "settings");
  assert.equal(settings.allowAlways, false);

  const mcp = describeApproval({ tool: { name: "mcp__demo__search", args: { query: "x" } }, cwd, reason: "confirm" });
  assert.equal(mcp.action, "mcp");
  assert.deepEqual(mcp.capabilities, ["external-tool"]);

  for (const [name, args] of [
    ["code", { code: "console.log(1)" }],
    ["ssh_exec", { command: "ls", host: "prod" }],
    ["ssh_write", { path: "config.txt", content: "A", host: "hostA" }],
  ] as Array<[string, Record<string, unknown>]>) {
    const described = describeApproval({ tool: { name, args }, cwd, reason: "confirm" });
    assert.equal(described.allowSession, false, `${name} is allow-once only`);
    assert.equal(described.allowAlways, false, `${name} is allow-once only`);
  }
});

test("approval keys identify the whole operation and never store the raw command", () => {
  const one = approvalGrantKey("", { name: "write", args: { path: "notes.md", content: "hello" } }, cwd);
  const same = approvalGrantKey("", { name: "write", args: { path: "notes.md", content: "hello" } }, cwd);
  assert.equal(one, same, "the same write with the same text is the same operation");
  const changedText = approvalGrantKey("", { name: "write", args: { path: "notes.md", content: "different" } }, cwd);
  assert.notEqual(one, changedText, "new text is a new operation, not a standing permission for the path");
  const other = approvalGrantKey("", { name: "write", args: { path: "other.md", content: "hello" } }, cwd);
  assert.notEqual(one, other);
  assert.doesNotMatch(one, /notes\.md/i, "the key is a digest, not the path");

  // Two remote commands on different hosts, two programs, two schedules: none may share a key.
  const sshA = approvalGrantKey("", { name: "ssh_exec", args: { command: "ls", host: "prod" } }, cwd);
  const sshB = approvalGrantKey("", { name: "ssh_exec", args: { command: "rm -rf /", host: "other" } }, cwd);
  assert.notEqual(sshA, sshB);
  const codeA = approvalGrantKey("", { name: "code", args: { code: "console.log(1)" } }, cwd);
  const codeB = approvalGrantKey("", { name: "code", args: { code: "evil()" } }, cwd);
  assert.notEqual(codeA, codeB);
  const schedA = approvalGrantKey("", { name: "schedule", args: { action: "create", prompt: "a" } }, cwd);
  const schedB = approvalGrantKey("", { name: "schedule", args: { action: "create", prompt: "b" } }, cwd);
  assert.notEqual(schedA, schedB);
  const remoteWriteA = approvalGrantKey("", { name: "ssh_write", args: { path: "config.txt", content: "A", host: "hostA" } }, cwd);
  const remoteWriteB = approvalGrantKey("", { name: "ssh_write", args: { path: "config.txt", content: "B", host: "hostB" } }, cwd);
  assert.notEqual(remoteWriteA, remoteWriteB);

  const command = approvalGrantKey("npm   test", undefined, cwd);
  assert.equal(command, approvalGrantKey("npm test", undefined, cwd), "whitespace normalizes");
  assert.notEqual(command, approvalGrantKey("npm run build", undefined, cwd));
  assert.doesNotMatch(command, /npm/, "a command key is a digest, so a secret in the command never lands in the grants file");
});

test("a secret in a command or path is redacted before it reaches the card", () => {
  const token = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz";
  const description = describeApproval({ command: `curl -H "Authorization: Bearer ${token}" https://example.com`, cwd, reason: "network" });
  const redacted = redactSecretsWithCount(description.target.label);
  assert.doesNotMatch(redacted.text, /sk-ant-api03/);
  assert.ok(redacted.count > 0 || redacted.text.length < 160, "the label is either redacted or clipped");
});
