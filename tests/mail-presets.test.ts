import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MAIL_PRESET_IDS,
  MAIL_PRESETS,
  classifyConnectionError,
  getMailPreset,
  isMailPresetId,
  isValidEmailAddress,
  listMailPresets,
  redactSecret,
  sendMessage,
  testConnection,
  validateMailAccountConfig,
  validateMailboxName,
  validateSendInput,
  validateUid,
} from "../src/mail/index.js";
import type { MailAccountConfig } from "../src/mail/index.js";

const QQ: MailAccountConfig = {
  preset: "qq",
  address: "someone@qq.com",
  secret: "auth-code-123",
};

test("mail presets: endpoints, TLS and IMAP ID flags", () => {
  assert.deepEqual([...MAIL_PRESET_IDS], ["qq", "foxmail", "163", "gmail", "outlook"]);

  assert.equal(MAIL_PRESETS.qq.label["zh-CN"], "QQ 邮箱");
  assert.equal(MAIL_PRESETS.qq.imap.host, "imap.qq.com");
  assert.equal(MAIL_PRESETS.qq.imap.port, 993);
  assert.equal(MAIL_PRESETS.qq.imap.secure, true);
  assert.equal(MAIL_PRESETS.qq.smtp.host, "smtp.qq.com");
  assert.equal(MAIL_PRESETS.qq.smtp.port, 465);
  assert.equal(MAIL_PRESETS.qq.smtp.secure, true);
  assert.equal(MAIL_PRESETS.qq.needsImapId, false);

  assert.equal(MAIL_PRESETS.foxmail.imap.host, "imap.qq.com");
  assert.equal(MAIL_PRESETS.foxmail.smtp.host, "smtp.qq.com");
  assert.equal(MAIL_PRESETS.foxmail.imap.port, 993);
  assert.equal(MAIL_PRESETS.foxmail.smtp.port, 465);
  assert.equal(MAIL_PRESETS.foxmail.needsImapId, false);

  assert.equal(MAIL_PRESETS["163"].imap.host, "imap.163.com");
  assert.equal(MAIL_PRESETS["163"].imap.port, 993);
  assert.equal(MAIL_PRESETS["163"].imap.secure, true);
  assert.equal(MAIL_PRESETS["163"].smtp.host, "smtp.163.com");
  assert.equal(MAIL_PRESETS["163"].smtp.port, 465);
  assert.equal(MAIL_PRESETS["163"].smtp.secure, true);
  assert.equal(MAIL_PRESETS["163"].needsImapId, true);

  assert.equal(MAIL_PRESETS.gmail.label["zh-CN"], "Gmail");
  assert.equal(MAIL_PRESETS.gmail.imap.host, "imap.gmail.com");
  assert.equal(MAIL_PRESETS.gmail.imap.port, 993);
  assert.equal(MAIL_PRESETS.gmail.imap.secure, true);
  assert.equal(MAIL_PRESETS.gmail.smtp.host, "smtp.gmail.com");
  assert.equal(MAIL_PRESETS.gmail.smtp.port, 465);
  assert.equal(MAIL_PRESETS.gmail.smtp.secure, true);
  assert.equal(MAIL_PRESETS.gmail.needsImapId, false);

  assert.equal(MAIL_PRESETS.outlook.label["zh-CN"], "Outlook");
  assert.equal(MAIL_PRESETS.outlook.imap.host, "outlook.office365.com");
  assert.equal(MAIL_PRESETS.outlook.imap.port, 993);
  assert.equal(MAIL_PRESETS.outlook.imap.secure, true);
  assert.equal(MAIL_PRESETS.outlook.smtp.host, "smtp.office365.com");
  assert.equal(MAIL_PRESETS.outlook.smtp.port, 587);
  assert.equal(MAIL_PRESETS.outlook.smtp.secure, false);
  assert.equal(MAIL_PRESETS.outlook.needsImapId, false);

  assert.equal(listMailPresets().length, 5);
  assert.equal(getMailPreset("163").id, "163");
  assert.equal(isMailPresetId("qq"), true);
  assert.equal(isMailPresetId("gmail"), true);
  assert.equal(isMailPresetId("outlook"), true);
  assert.equal(isMailPresetId("unknown-preset"), false);
  assert.equal(isMailPresetId(123), false);
});

test("email address validation accepts normal addresses and rejects malformed ones", () => {
  for (const good of [
    "a@b.co",
    "someone@qq.com",
    "first.last+tag@sub.example.org",
    "user_1-2@my-domain.cn",
  ]) {
    assert.equal(isValidEmailAddress(good), true, good);
  }
  for (const bad of [
    "",
    "plain",
    "@example.com",
    "user@",
    "user@localhost",
    "user@@example.com",
    "user name@example.com",
    "user@exa mple.com",
    ".user@example.com",
    "user.@example.com",
    "us..er@example.com",
    "user@example",
    "user@example..com",
    "user@-example.com",
    "user@example-.com",
    "<user@example.com>",
    "a".repeat(65) + "@example.com",
  ]) {
    assert.equal(isValidEmailAddress(bad), false, bad);
  }
});

test("account config validation checks preset, address and secret without echoing the secret", () => {
  for (const preset of MAIL_PRESET_IDS) {
    const result = validateMailAccountConfig({
      preset,
      address: "  someone@example.com  ",
      secret: "abc123",
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.value.preset, preset);
      assert.equal(result.value.address, "someone@example.com");
      assert.equal(result.value.secret, "abc123");
    }
  }

  const badPreset = validateMailAccountConfig({ preset: "unknown-preset", address: "a@b.co", secret: "x" });
  assert.equal(badPreset.ok, false);

  const badAddress = validateMailAccountConfig({ preset: "qq", address: "not-an-email", secret: "x" });
  assert.equal(badAddress.ok, false);
  if (!badAddress.ok) assert.match(badAddress.error, /email address/i);

  const emptySecret = validateMailAccountConfig({ preset: "qq", address: "a@b.co", secret: "   " });
  assert.equal(emptySecret.ok, false);

  const controlSecret = validateMailAccountConfig({ preset: "qq", address: "a@b.co", secret: "line1\nline2" });
  assert.equal(controlSecret.ok, false);

  const leakySecret = "super-secret-auth-code";
  const nonObject = validateMailAccountConfig({
    preset: "qq",
    address: "a@b.co",
    secret: leakySecret,
    toJSON() {
      return leakySecret;
    },
  });
  assert.equal(nonObject.ok, true);
  const invalid = validateMailAccountConfig(null);
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.error.includes(leakySecret), false);
});

test("validateSendInput accepts a minimal message and normalizes fields", () => {
  const result = validateSendInput({
    to: ["  Someone@Example.com "],
    cc: ["cc@example.com"],
    bcc: ["bcc@example.com"],
    subject: "  Hello  ",
    text: "body",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value.to, ["Someone@Example.com"]);
  assert.deepEqual(result.value.cc, ["cc@example.com"]);
  assert.deepEqual(result.value.bcc, ["bcc@example.com"]);
  assert.equal(result.value.subject, "Hello");
  assert.equal(result.value.text, "body");
  assert.equal(result.value.html, undefined);
});

test("validateSendInput rejects missing recipients, bad addresses and empty bodies", () => {
  const base = { to: ["a@b.co"], subject: "hi", text: "body" };

  for (const [label, input] of [
    ["missing to", { ...base, to: undefined }],
    ["empty to", { ...base, to: [] }],
    ["bad to", { ...base, to: ["not-an-email"] }],
    ["bad cc", { ...base, cc: ["bad"] }],
    ["bad bcc", { ...base, bcc: ["bad"] }],
    ["missing subject", { ...base, subject: undefined }],
    ["blank subject", { ...base, subject: "   " }],
    ["crlf subject", { ...base, subject: "hi\r\nBcc: victim@example.com" }],
    ["no body", { to: ["a@b.co"], subject: "hi" }],
    ["empty text and html", { ...base, text: "", html: "" }],
    ["non-string text", { ...base, text: 123 }],
    ["non-string html", { ...base, html: 123 }],
    ["non-array cc", { ...base, cc: "a@b.co" }],
  ] as const) {
    const result = validateSendInput(input);
    assert.equal(result.ok, false, label);
  }

  const htmlOnly = validateSendInput({ to: ["a@b.co"], subject: "hi", html: "<p>hi</p>" });
  assert.equal(htmlOnly.ok, true);
});

test("validateSendInput validates attachments", () => {
  const base = { to: ["a@b.co"], subject: "hi", text: "body" };

  const byPath = validateSendInput({
    ...base,
    attachments: [{ filename: "report.pdf", path: "C:/tmp/report.pdf", contentType: "application/pdf" }],
  });
  assert.equal(byPath.ok, true);
  if (byPath.ok) {
    assert.equal(byPath.value.attachments?.length, 1);
    assert.equal(byPath.value.attachments?.[0].path, "C:/tmp/report.pdf");
  }

  const byContent = validateSendInput({
    ...base,
    attachments: [{ filename: "note.txt", content: "aGVsbG8=" }],
  });
  assert.equal(byContent.ok, true);
  if (byContent.ok) assert.equal(byContent.value.attachments?.[0].content, "aGVsbG8=");

  const bad = [
    [{ filename: "a.txt" }],
    [{ filename: "a.txt", path: "p", content: "aGVsbG8=" }],
    [{ filename: "../evil.txt", content: "aGVsbG8=" }],
    [{ filename: "dir/evil.txt", content: "aGVsbG8=" }],
    [{ filename: "", content: "aGVsbG8=" }],
    [{ filename: "a.txt", content: "not base64!" }],
    [{ filename: "a.txt", content: "aGVsbG8=", contentType: "bad type" }],
    [{ filename: "a.txt", path: "" }],
    "not-an-array",
  ] as const;
  for (const attachments of bad) {
    const result = validateSendInput({ ...base, attachments });
    assert.equal(result.ok, false, JSON.stringify(attachments));
  }
});

test("mailbox and uid validation", () => {
  assert.deepEqual(validateMailboxName(undefined), { ok: true, value: "INBOX" });
  assert.deepEqual(validateMailboxName("  Sent  "), { ok: true, value: "Sent" });
  assert.equal(validateMailboxName("bad\u0000name").ok, false);
  assert.equal(validateMailboxName(42).ok, false);

  assert.deepEqual(validateUid(1), { ok: true, value: 1 });
  assert.equal(validateUid(0).ok, false);
  assert.equal(validateUid(-1).ok, false);
  assert.equal(validateUid(1.5).ok, false);
  assert.equal(validateUid("1").ok, false);
});

test("error classification names auth, IMAP disabled, network and TLS failures and redacts secrets", () => {
  const secret = "top-secret-code";

  const auth = classifyConnectionError(
    Object.assign(new Error(`LOGIN failed for ${secret}`), { authenticationFailed: true }),
    secret,
  );
  assert.match(auth, /授权码或密码无效/);
  assert.equal(auth.includes(secret), false);
  assert.equal(auth.includes("***"), true);

  const smtpAuth = classifyConnectionError(
    Object.assign(new Error("Invalid login: 535 Authentication failed"), { code: "EAUTH", responseCode: 535 }),
  );
  assert.match(smtpAuth, /授权码或密码无效/);

  const imapOff = classifyConnectionError(new Error("IMAP is not enabled for this account"));
  assert.match(imapOff, /IMAP 服务未开启/);

  const network = classifyConnectionError(Object.assign(new Error("connect ECONNREFUSED 1.2.3.4:993"), { code: "ECONNREFUSED" }));
  assert.match(network, /网络不通/);

  const timeout = classifyConnectionError(Object.assign(new Error("Connection timed out"), { code: "CONNECT_TIMEOUT" }));
  assert.match(timeout, /网络不通/);

  const tls = classifyConnectionError(Object.assign(new Error("self-signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }));
  assert.match(tls, /TLS\/SSL/);

  const fallback = classifyConnectionError(new Error("something odd"));
  assert.match(fallback, /连接邮件服务器失败/);
});

test("redactSecret removes raw and URL-encoded forms", () => {
  const secret = "a b/c+d";
  const text = `raw=${secret} enc=${encodeURIComponent(secret)}`;
  const redacted = redactSecret(text, secret);
  assert.equal(redacted.includes(secret), false);
  assert.equal(redacted.includes(encodeURIComponent(secret)), false);
  assert.equal(redacted.includes("***"), true);
  assert.equal(redactSecret("nothing here", "secret"), "nothing here");
});

test("testConnection and sendMessage fail fast on invalid input without touching the network", async () => {
  const badConfig = { preset: "qq", address: "broken", secret: "code" } as MailAccountConfig;
  const connection = await testConnection(badConfig);
  assert.equal(connection.ok, false);
  if (!connection.ok) assert.match(connection.error, /email address/i);

  const sent = await sendMessage(QQ, { to: [], subject: "", text: "" });
  assert.equal(sent.ok, false);
});
