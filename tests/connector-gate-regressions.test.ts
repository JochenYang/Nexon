// Regression guards for the connector review gate:
// - mail send approval fingerprints must cover attachments in added directories and refuse when a
//   complete fingerprint cannot be computed;
// - office create must re-check the directory boundary after appending an extension, so an added
//   directory root cannot become a sibling output outside it;
// - a same-target custom connector update that fails to reach disk must report failure and keep
//   the previous secret.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getStoredSecret, putStoredSecret } from "../src/providers/store.js";
import { connectorCredentialRef, upsertConnectorInstance } from "../src/connectors/store.js";
import { mailSendFingerprint } from "../src/tools/mail.js";
import { runOfficeTool } from "../src/office/index.js";
import { validateSendInput } from "../src/mail/validation.js";

function makeDir(t: { after(fn: () => void | Promise<void>): void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-${prefix}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function addMailAccount(home: string): string {
  upsertConnectorInstance(home, {
    id: "qq-mail",
    connectorId: "qq-mail",
    enabled: true,
    config: { address: "sender@example.com" },
    createdAt: Date.now(),
  });
  putStoredSecret(home, connectorCredentialRef("qq-mail"), "auth-code");
  return connectorCredentialRef("qq-mail");
}

test("mail fingerprint covers attachments in added directories and rejects unresolved attachments", (t) => {
  const home = makeDir(t, "mail-fp");
  const workdir = makeDir(t, "mail-work");
  const extra = makeDir(t, "mail-extra");
  addMailAccount(home);
  const attachment = path.join(extra, "report.txt");
  fs.writeFileSync(attachment, "first version");
  const args = {
    action: "send",
    to: ["receiver@example.com"],
    subject: "report",
    text: "body",
    attachments: [{ filename: "report.txt", path: attachment }],
  };
  const options = { home, workdir, extraDirs: [extra] };
  const before = mailSendFingerprint(args, options);
  assert.equal(before.ok, true);
  if (!before.ok) return;

  // Same size and mtime, different bytes: the content digest still changes the fingerprint.
  const stat = fs.statSync(attachment);
  fs.writeFileSync(attachment, "other version");
  fs.utimesSync(attachment, stat.atime, stat.mtime);
  const after = mailSendFingerprint(args, options);
  assert.equal(after.ok, true);
  if (after.ok) assert.notEqual(after.hash, before.hash);

  // Missing workdir, missing file, credential target and non-regular files all refuse instead
  // of folding a shared error string into a matching hash.
  const noWorkdir = mailSendFingerprint(args, { home, extraDirs: [extra] });
  assert.equal(noWorkdir.ok, false);
  const missing = mailSendFingerprint({
    ...args,
    attachments: [{ filename: "gone.txt", path: path.join(extra, "gone.txt") }],
  }, options);
  assert.equal(missing.ok, false);
  const directory = mailSendFingerprint({
    ...args,
    attachments: [{ filename: "dir", path: extra }],
  }, options);
  assert.equal(directory.ok, false);
  const credential = mailSendFingerprint({
    ...args,
    attachments: [{ filename: "credentials.json", path: path.join(home, "credentials.json") }],
  }, { home, workdir: home, extraDirs: [home] });
  assert.equal(credential.ok, false);
});

test("office create refuses an added directory root as output instead of writing next to it", async (t) => {
  const workdir = makeDir(t, "office-work");
  const extra = makeDir(t, "office-extra");
  const outcome = await runOfficeTool(
    { action: "create", format: "docx", path: extra, spec: { title: "t", sections: [{ paragraphs: ["hi"] }] } },
    { workdir, extraDirs: [extra] },
  );
  assert.equal(outcome.ok, false);
  assert.equal(fs.existsSync(`${extra}.docx`), false);
  assert.equal(fs.existsSync(path.join(path.dirname(extra), `${path.basename(extra)}.docx`)), false);
});

test("mail validation keeps the exact attachment path, including leading or trailing whitespace", () => {
  const result = validateSendInput({
    to: ["receiver@example.com"],
    subject: "report",
    text: "body",
    attachments: [{ filename: "report.txt", path: " notes/report.txt " }],
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.value.attachments?.[0]?.path, " notes/report.txt ");
});

test("same-target custom connector update reports failure and restores the old secret", async (t) => {
  const home = makeDir(t, "custom-update");
  const { addCustomConnector, updateCustomConnector } = await import("../src/connectors/service.js");
  const { getConnectorInstance } = await import("../src/connectors/store.js");
  const added = addCustomConnector(home, {
    name: "demo",
    transport: "http",
    url: "https://mcp.example.com/mcp",
    headers: { Authorization: "Bearer old-token" },
  });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const realRename = fs.renameSync.bind(fs);
  const mocked = mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).endsWith("connectors.json")) throw new Error("simulated connectors write failure");
    return realRename(from, to);
  });
  t.after(() => mocked.mock.restore());
  const updated = updateCustomConnector(home, added.instance.id, {
    name: "renamed",
    transport: "http",
    url: "https://mcp.example.com/mcp",
    headers: { Authorization: "Bearer new-token" },
  });
  mocked.mock.restore();
  assert.equal(updated.ok, false);
  const stored = getConnectorInstance(added.instance.id, home);
  assert.equal(stored?.custom?.name, "demo");
  assert.equal(getStoredSecret(home, connectorCredentialRef(added.instance.id)), JSON.stringify({ headers: { Authorization: "Bearer old-token" } }));
});

test("custom connector update clears the credential when the saved file cannot be read back", async (t) => {
  const home = makeDir(t, "custom-readback");
  const { addCustomConnector, updateCustomConnector } = await import("../src/connectors/service.js");
  const added = addCustomConnector(home, {
    name: "demo",
    transport: "http",
    url: "https://mcp.example.com/mcp",
    headers: { Authorization: "Bearer old-token" },
  });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const connectorsPath = path.join(home, "connectors.json");
  const realRename = fs.renameSync.bind(fs);
  const realRead = fs.readFileSync.bind(fs);
  let connectorsRenamed = false;
  const renameMock = mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    const result = realRename(from, to);
    if (String(to) === connectorsPath) {
      connectorsRenamed = true;
      throw new Error("simulated post-rename permission failure");
    }
    return result;
  });
  const readMock = mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (connectorsRenamed && String(args[0]) === connectorsPath) throw new Error("simulated readback failure");
    return realRead(...args);
  });
  const updated = updateCustomConnector(home, added.instance.id, {
    name: "renamed",
    transport: "http",
    url: "https://mcp.example.com/mcp",
    headers: { Authorization: "Bearer new-token" },
  });
  renameMock.mock.restore();
  readMock.mock.restore();
  assert.equal(updated.ok, false);
  if (!updated.ok) assert.match(updated.error, /无法确认连接器配置是否已写入/);
  // The new config reached disk, but the credential must not be left usable for a target whose
  // save could not be confirmed.
  assert.equal(getStoredSecret(home, connectorCredentialRef(added.instance.id)), null);
  const onDisk = JSON.parse(realRead(connectorsPath, "utf8")) as { instances: Array<{ id: string; custom?: { name?: string } }> };
  assert.equal(onDisk.instances.find((item) => item.id === added.instance.id)?.custom?.name, "renamed");
});
