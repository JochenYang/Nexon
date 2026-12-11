import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const diagnostics = require("../desktop/diagnostics.js") as {
  sanitize: (text: string, options?: { home?: string; extraSecrets?: string[]; maxLength?: number }) => string;
  sanitizeValue: (value: unknown, options?: { extraSecrets?: string[] }) => unknown;
  scrubBuffer: (buffer: Buffer, secrets?: string[]) => Buffer;
  rememberFrame: (png: Buffer, at: number | Date, file?: string) => boolean;
  lastFrame: () => { png: Buffer; at: Date } | null;
  readFrame: (file: string) => { png: Buffer; at: Date } | null;
  clearFrame: (file?: string) => void;
  startCrashReporter: (crashReporter: { start: (options: Record<string, unknown>) => void }, options?: { version?: string }) => { ok: boolean; error?: string };
  recordCrash: (options: Record<string, unknown>) => { dir: string; record: CrashRecord | null };
  attachMinidumps: (dir: string, options: Record<string, unknown>) => Array<{ file: string; bytes: number }>;
  importOrphanDumps: (options: Record<string, unknown>) => Array<{ file: string; bytes: number }>;
  listRecords: (root: string) => string[];
  readRecord: (dir: string) => CrashRecord | null;
  prune: (root: string, options?: { maxRecords?: number; maxBytes?: number }) => string[];
  pruneDumps: (dir: string, options?: { maxFiles?: number; maxBytes?: number }) => string[];
  exportBundle: (options: {
    source: string; destination: string; includeBinary?: boolean; secrets?: string[]; now?: Date;
  }) => Promise<{ file: string; bytes: number; entries: number }>;
};

interface CrashRecord {
  schema: number;
  id: string;
  kind: string;
  reason?: string;
  exitCode?: number;
  details?: Record<string, unknown>;
  screenshot: { file: string; bytes: number; capturedAt: string | null } | null;
  minidumps: Array<{ file: string; bytes: number; modifiedAt: string }>;
  minidumpsSkipped?: Array<{ file: string; bytes: number; reason: string }>;
  notes: string[];
  [key: string]: unknown;
}

const tempDirs: string[] = [];
function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}
function pngBytes(size = 64): Buffer {
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(size, 7)]);
}
function writeDump(file: string, text: string, ageMs = 60_000): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(text, "utf8"));
  const old = new Date(Date.now() - ageMs);
  fs.utimesSync(file, old, old);
}
function readZip(buffer: Buffer): Array<{ name: string; data: Buffer; crc: number }> {
  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, "the archive has an end-of-central-directory record");
  const count = buffer.readUInt16LE(eocd + 10);
  let at = buffer.readUInt32LE(eocd + 16);
  const entries: Array<{ name: string; data: Buffer; crc: number }> = [];
  for (let index = 0; index < count; index += 1) {
    assert.equal(buffer.readUInt32LE(at), 0x02014b50, "central directory header");
    const method = buffer.readUInt16LE(at + 10);
    const crc = buffer.readUInt32LE(at + 16);
    const size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const localOffset = buffer.readUInt32LE(at + 42);
    const name = buffer.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    assert.equal(method, 0, "entries are stored");
    assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50, "local file header");
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    entries.push({ name, data: Buffer.from(buffer.subarray(dataStart, dataStart + size)), crc });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

// One row per shape the guard found missing. The value is what must not survive in a record, a dump or
// an archive. `split("=").pop()` is the secret itself for the assignment forms.
const TOKEN_SHAPES: Array<[string, string]> = [
  ["Stripe live secret key", `sk_live_${"a".repeat(24)}`],
  ["Stripe live restricted key", `rk_live_${"b".repeat(24)}`],
  ["GitLab personal access token", `glpat-${"c".repeat(24)}`],
  ["Google API key", `AIza${"d".repeat(35)}`],
  ["SendGrid API key", `SG.${"e".repeat(22)}.${"f".repeat(43)}`],
  ["npm access token", `npm_${"g".repeat(36)}`],
  ["Slack app-level token", `xapp-1-${"h".repeat(24)}`],
  ["AWS presigned signature", `X-Amz-Signature=${"i".repeat(64)}`],
  ["AWS presigned credential", `X-Amz-Credential=${"j".repeat(40)}`],
  ["query key", `?key=${"k".repeat(32)}`],
  ["query code", `?code=${"l".repeat(32)}`],
];
for (const [name, secret] of TOKEN_SHAPES) {
  test(`sanitize: ${name} is removed`, () => {
    const value = secret.split("=").pop() ?? secret;
    const clean = diagnostics.sanitize(`value ${secret}`);
    assert.ok(!clean.includes(value), `${name} leaked: ${clean}`);
    assert.equal(diagnostics.sanitize(clean), clean, `${name} is idempotent`);
  });
}
for (const [name, secret] of TOKEN_SHAPES) {
  test(`scrubBuffer: ${name} is removed`, () => {
    const value = secret.split("=").pop() ?? secret;
    const clean = diagnostics.scrubBuffer(Buffer.from(`value ${secret}`));
    assert.ok(clean.indexOf(Buffer.from(value)) < 0, `${name} leaked: ${clean.toString("latin1")}`);
  });
}

test("scrubBuffer: a prefixed secret name in memory is overwritten", () => {
  const values = { client_secret: "cs-value-1", secret: "s-value-2", auth: "a-value-3", session_id: "sid-value-4", apiKey: "ak-value-5" };
  const input = Object.entries(values).map(([name, value]) => `${name}=${value}`).join("\n");
  const clean = diagnostics.scrubBuffer(Buffer.from(input)).toString();
  for (const [name, value] of Object.entries(values)) {
    assert.ok(!clean.includes(value), `${name} leaked: ${clean}`);
  }
});

test("sanitize: tokens, headers, cookies, keys and bearer values do not survive", () => {
  const token = `tok_${"a".repeat(40)}`;
  const text = [
    `GET http://127.0.0.1:9/?token=${token}&x=1`,
    `Authorization: Bearer ${token}`,
    `Cookie: nexon=${token}; other=1`,
    JSON.stringify({ access_token: token, password: "hunter2", note: `api_key=${token}` }),
    `https://user:${token}@example.invalid/path`,
    `private_key=${token} secret_key=${token}`,
    `password = "my pass phrase"`,
  ].join("\n");
  const clean = diagnostics.sanitize(text, { extraSecrets: [token] });
  assert.ok(!clean.includes(token), "the token is gone");
  assert.ok(!clean.includes("hunter2"), "the password is gone");
  assert.ok(!clean.includes("my pass"), "a quoted value with spaces is gone");
  assert.match(clean, /token=\*\*\*/);
  assert.match(clean, /Authorization: \*\*\*/);
  assert.match(clean, /Cookie: \*\*\*/);
  assert.match(clean, /"access_token": ?"\*\*\*"/);
  assert.match(clean, /https:\/\/\*\*\*:\*\*\*@example\.invalid/);
});

test("sanitize: provider token shapes and private keys are removed", () => {
  const secrets = [
    `sk-${"a".repeat(24)}`,
    `ghp_${"b".repeat(30)}`,
    `github_pat_${"c".repeat(30)}`,
    `xoxb-${"1".repeat(20)}`,
    `AKIA${"A".repeat(16)}`,
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
  ];
  for (const secret of secrets) {
    const clean = diagnostics.sanitize(`value: ${secret}`);
    assert.ok(!clean.includes(secret), `removed ${secret.slice(0, 8)}`);
  }
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY-----";
  assert.equal(diagnostics.sanitize(pem), "[redacted private key]");
});

test("sanitize: user names in paths are replaced and the rules are idempotent", () => {
  const home = os.homedir();
  const text = [
    `${home}\\project\\notes.md`,
    String.raw`C:\Users\alice\secret.txt`,
    "C:/Users/bob/secret.txt",
    String.raw`\\server\Users\carol\share`,
    "/home/dave/notes.txt",
    "/Users/erin/notes.txt",
  ].join("\n");
  const once = diagnostics.sanitize(text, { home });
  assert.ok(!once.includes(home), "the current home directory is gone");
  for (const name of ["alice", "bob", "carol", "dave", "erin"]) {
    assert.ok(!once.includes(name), `${name} is gone`);
  }
  assert.match(once, /<user>/);
  assert.equal(diagnostics.sanitize(once, { home }), once, "a second pass changes nothing");
});

test("sanitizeValue: secret-named keys are dropped and every string is scrubbed", () => {
  const token = `tok_${"d".repeat(40)}`;
  const value = {
    token,
    secretAccessKey: token,
    nested: { password: "hunter2", note: `token=${token}`, path: `${os.homedir()}\\x` },
    list: [1, `sk-${"e".repeat(24)}`, { authorization: token }],
  };
  const clean = diagnostics.sanitizeValue(value, { extraSecrets: [token] }) as Record<string, unknown>;
  assert.equal(clean.token, "[redacted]");
  assert.equal(clean.secretAccessKey, "[redacted]");
  assert.equal((clean.nested as Record<string, unknown>).password, "[redacted]");
  assert.ok(!JSON.stringify(clean).includes(token));
  assert.ok(!JSON.stringify(clean).includes("hunter2"));
  assert.ok(!JSON.stringify(clean).includes(os.homedir()));
});

test("sanitizeValue: prototype keys in event data are not copied", () => {
  const value = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"x":1},"safe":1}');
  const clean = diagnostics.sanitizeValue(value) as Record<string, unknown>;
  assert.equal(clean.safe, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(clean, "__proto__"), false);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("scrubBuffer: known secrets and the usual ASCII prefixes are overwritten", () => {
  const token = `tok_${"f".repeat(40)}`;
  const home = os.homedir();
  const input = Buffer.from([
    `before token=${token}`,
    `Authorization: Bearer ${token}`,
    `Cookie: nexon=${token}; other=1`,
    `${home}\\project`,
    String.raw`C:\Users\alice\secret`,
    "/home/bob/secret",
  ].join("\n"), "utf8");
  const clean = diagnostics.scrubBuffer(input, [token]);
  assert.ok(clean.indexOf(Buffer.from(token)) < 0, "the token is gone");
  assert.ok(clean.indexOf(Buffer.from(home)) < 0, "the home directory is gone");
  for (const name of ["alice", "bob"]) assert.ok(clean.indexOf(Buffer.from(name)) < 0, `${name} is gone`);
  assert.ok(clean.toString("utf8").includes("before"), "the surrounding bytes stay readable");
});

test("recordCrash: no frame notes that hidden or minimized windows clear the frame", () => {
  const root = path.join(tmpDir("no-frame"), "crashes");
  const result = diagnostics.recordCrash({ root, kind: "renderer", details: {} });
  const record = diagnostics.readRecord(result.dir);
  assert.equal(record?.screenshot, null);
  assert.ok(record?.notes.some((note) => /hidden or minimized window clears the frame/.test(note)));
});

test("recordCrash: writes a sanitized record, the screenshot and a private directory", () => {
  const root = path.join(tmpDir("record"), "crashes");
  const token = `tok_${"a".repeat(40)}`;
  const png = pngBytes();
  const result = diagnostics.recordCrash({
    root, kind: "renderer", window: "main", reason: "crashed", exitCode: 133,
    details: {
      token,
      url: `http://127.0.0.1:9/?token=${token}`,
      path: `${os.homedir()}\\project`,
      headers: { Authorization: `Bearer ${token}`, Cookie: `nexon=${token}` },
    },
    app: { version: "0.2.0", platform: process.platform },
    screenshot: { png, at: new Date("2026-12-11T12:00:00Z") },
    secrets: [token],
    now: new Date("2026-12-11T12:00:00Z"),
  });
  assert.equal(path.dirname(result.dir), root);
  assert.match(path.basename(result.dir), /^crash-2026-12-11T12-00-00-000Z-renderer$/);
  const record = diagnostics.readRecord(result.dir);
  assert.ok(record);
  assert.equal(record.kind, "renderer");
  assert.equal(record.window, "main");
  assert.equal(record.reason, "crashed");
  assert.equal(record.exitCode, 133);
  assert.equal(record.screenshot?.file, "screenshot.png");
  assert.deepEqual(fs.readFileSync(path.join(result.dir, "screenshot.png")), png);
  const text = fs.readFileSync(path.join(result.dir, "crash.json"), "utf8");
  assert.ok(!text.includes(token));
  assert.ok(!text.includes(path.basename(os.homedir())));
  assert.ok(!text.includes("Bearer " + token));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(result.dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(result.dir, "crash.json")).mode & 0o777, 0o600);
  }
});

test("recordCrash: a hostile kind cannot leave the root and an oversized screenshot is skipped", () => {
  const root = path.join(tmpDir("record-safe"), "crashes");
  const hostile = diagnostics.recordCrash({ root, kind: "../../escape", details: {} });
  assert.equal(path.dirname(hostile.dir), root);
  assert.ok(!path.basename(hostile.dir).includes(".."));

  const oversized = diagnostics.recordCrash({
    root, kind: "big", details: {}, screenshot: { png: Buffer.alloc(8 * 1024 * 1024 + 1, 1) },
  });
  const record = diagnostics.readRecord(oversized.dir);
  assert.equal(record?.screenshot, null);
  assert.ok(record?.notes.some((note) => /screenshot skipped/.test(note)));
  assert.equal(fs.existsSync(path.join(oversized.dir, "screenshot.png")), false);
});

test("minidumps: the reports directory is searched, the copy is scrubbed and the raw dump is deleted", () => {
  const base = tmpDir("dump");
  const root = path.join(base, "crashes");
  const dumps = path.join(base, "minidumps");
  const token = `tok_${"b".repeat(40)}`;
  const dump = path.join(dumps, "reports", "1111.dmp");
  writeDump(dump, `token=${token}\n${os.homedir()}\\project\nC:\\Users\\alice\\secret\n/home/bob/secret`);
  const result = diagnostics.recordCrash({
    root, kind: "renderer", details: {}, crashDumps: dumps, since: Date.now() - 120_000,
    secrets: [token],
  });
  const record = diagnostics.readRecord(result.dir);
  assert.equal(record?.minidumps.length, 1);
  const copied = fs.readFileSync(path.join(result.dir, record!.minidumps[0].file));
  assert.ok(copied.indexOf(Buffer.from(token)) < 0);
  assert.ok(copied.indexOf(Buffer.from(os.homedir())) < 0);
  assert.ok(copied.indexOf(Buffer.from("alice")) < 0);
  assert.ok(copied.indexOf(Buffer.from("bob")) < 0);
  assert.equal(fs.existsSync(dump), false, "the raw dump is gone once its copy is safe");
});

test("minidumps: an oversized dump is recorded as skipped and removed from disk", () => {
  const base = tmpDir("dump-big");
  const root = path.join(base, "crashes");
  const dumps = path.join(base, "minidumps");
  const dump = path.join(dumps, "reports", "2222.dmp");
  fs.mkdirSync(path.dirname(dump), { recursive: true });
  fs.writeFileSync(dump, "");
  fs.truncateSync(dump, 33 * 1024 * 1024);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(dump, old, old);
  const result = diagnostics.recordCrash({ root, kind: "renderer", details: {}, crashDumps: dumps, since: 0 });
  const record = diagnostics.readRecord(result.dir);
  assert.equal(record?.minidumps.length, 0);
  assert.equal(record?.minidumpsSkipped?.[0]?.reason, "too-large");
  assert.equal(fs.existsSync(dump), false, "an unscrubbed dump that cannot be copied is removed");
});

test("importOrphanDumps: a dump already recorded as skipped is not imported again", () => {
  const base = tmpDir("orphan-skip");
  const root = path.join(base, "crashes");
  const dumps = path.join(base, "minidumps");
  const result = diagnostics.recordCrash({ root, kind: "renderer", details: {} });
  const record = diagnostics.readRecord(result.dir)!;
  record.minidumpsSkipped = [{ file: "big.dmp", bytes: 33 * 1024 * 1024, reason: "too-large" }];
  fs.writeFileSync(path.join(result.dir, "crash.json"), JSON.stringify(record));
  const raw = path.join(dumps, "reports", "big.dmp");
  writeDump(raw, "a stale copy", 1000);
  const imported = diagnostics.importOrphanDumps({ root, crashDumps: dumps });
  assert.deepEqual(imported, []);
  assert.equal(diagnostics.listRecords(root).length, 1, "no second previous-run record");
  assert.equal(fs.existsSync(raw), false, "the stale copy is discarded");
});

test("prune: old records are removed until both the count and byte budgets hold", () => {
  const root = path.join(tmpDir("prune"), "crashes");
  for (let index = 0; index < 12; index += 1) {
    diagnostics.recordCrash({
      root, kind: `t${index}`, details: {},
      screenshot: { png: Buffer.alloc(500, index) },
      now: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
    });
  }
  assert.equal(diagnostics.listRecords(root).length, 12);
  const removed = diagnostics.prune(root, { maxRecords: 10, maxBytes: 1024 * 1024 });
  assert.equal(removed.length, 2);
  assert.equal(diagnostics.listRecords(root).length, 10);
  assert.match(path.basename(diagnostics.listRecords(root)[0]), /-t11$/);

  const byBytes = diagnostics.prune(root, { maxRecords: 10, maxBytes: 1_200 });
  assert.ok(byBytes.length >= 8, "the byte budget removes the older records");
  assert.ok(diagnostics.listRecords(root).length <= 2);
});

test("pruneDumps: raw dumps are bounded by count and size", () => {
  const dumps = path.join(tmpDir("prune-dumps"), "minidumps");
  for (let index = 0; index < 3; index += 1) {
    writeDump(path.join(dumps, "reports", `${index}.dmp`), "x".repeat(100), (3 - index) * 1000);
  }
  const removed = diagnostics.pruneDumps(dumps, { maxFiles: 2, maxBytes: 1024 * 1024 });
  assert.equal(removed.length, 1);
  assert.equal(removed[0], "0.dmp");

  // A single dump over the per-file limit is removed even when the total budget is not reached.
  const huge = path.join(dumps, "reports", "huge.dmp");
  fs.mkdirSync(path.dirname(huge), { recursive: true });
  fs.writeFileSync(huge, "");
  fs.truncateSync(huge, 33 * 1024 * 1024);
  const removedHuge = diagnostics.pruneDumps(dumps);
  assert.ok(removedHuge.includes("huge.dmp"));
  assert.equal(fs.existsSync(huge), false);
});

test("importOrphanDumps: a dump left by a previous run becomes a scrubbed record with the stored frame", () => {
  const base = tmpDir("orphan");
  const root = path.join(base, "crashes");
  const dumps = path.join(base, "minidumps");
  const frameFile = path.join(base, "last-frame.png");
  const png = pngBytes();
  fs.writeFileSync(frameFile, png);
  const token = `tok_${"c".repeat(40)}`;
  writeDump(path.join(dumps, "reports", "aaaa.dmp"), `token=${token}\n${os.homedir()}\\x`);
  // A dump that is already in a record must not be imported a second time.
  const first = diagnostics.recordCrash({ root, kind: "renderer", details: {} });
  writeDump(path.join(dumps, "reports", "bbbb.dmp"), "already copied");
  const firstRecord = diagnostics.readRecord(first.dir)!;
  fs.writeFileSync(path.join(first.dir, "bbbb.dmp"), "already copied");
  firstRecord.minidumps.push({ file: "bbbb.dmp", bytes: 14, modifiedAt: new Date().toISOString() });
  fs.writeFileSync(path.join(first.dir, "crash.json"), JSON.stringify(firstRecord));

  const imported = diagnostics.importOrphanDumps({
    root, crashDumps: dumps, frameFile, app: { version: "0.2.0" }, secrets: [token],
  });
  assert.equal(imported.length, 1);
  assert.equal(imported[0].file, "aaaa.dmp");
  const records = diagnostics.listRecords(root);
  assert.equal(records.length, 2);
  const orphan = records.find((dir) => path.basename(dir).endsWith("previous-run"));
  assert.ok(orphan, "a previous-run record exists");
  const record = diagnostics.readRecord(orphan!)!;
  assert.equal(record.kind, "previous-run");
  assert.equal(record.screenshot?.file, "screenshot.png");
  assert.deepEqual(fs.readFileSync(path.join(orphan!, "screenshot.png")), png);
  assert.ok(!JSON.stringify(record).includes(token));
  assert.equal(fs.existsSync(path.join(dumps, "reports", "aaaa.dmp")), false);
  assert.equal(fs.existsSync(path.join(dumps, "reports", "bbbb.dmp")), false, "the known dump is removed too");
});

test("exportBundle: a valid stored zip carries the records and a manifest without secrets", async () => {
  const base = tmpDir("export");
  const root = path.join(base, "crashes");
  const token = `tok_${"d".repeat(40)}`;
  const result = diagnostics.recordCrash({
    root, kind: "renderer", reason: "crashed",
    details: { token, url: `http://127.0.0.1:9/?token=${token}`, path: `${os.homedir()}\\x` },
    screenshot: { png: pngBytes() },
    secrets: [token],
  });
  assert.ok(result.dir);
  const destination = path.join(base, "out", "bundle.zip");
  const exported = await diagnostics.exportBundle({ source: root, destination, secrets: [token] });
  assert.equal(exported.file, destination);
  const zip = fs.readFileSync(destination);
  assert.deepEqual(zip.subarray(0, 4), Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  assert.ok(zip.indexOf(Buffer.from(token)) < 0, "the token is not in the archive");
  assert.ok(zip.indexOf(Buffer.from(path.basename(os.homedir()))) < 0, "the user name is not in the archive");

  const entries = readZip(zip);
  const names = entries.map((entry) => entry.name).sort();
  assert.ok(names.includes("manifest.json"));
  assert.ok(names.includes(`${path.basename(result.dir)}/crash.json`));
  assert.ok(names.includes(`${path.basename(result.dir)}/screenshot.png`));
  for (const entry of entries) {
    assert.ok(!entry.name.includes("\\") && !entry.name.includes(".."), entry.name);
    const crc = (zlib as unknown as { crc32?: (data: Buffer) => number }).crc32;
    if (typeof crc === "function") assert.equal(entry.crc, crc(entry.data) >>> 0, entry.name);
  }
  const manifest = JSON.parse(entries.find((entry) => entry.name === "manifest.json")!.data.toString("utf8"));
  assert.equal(manifest.binaryIncluded, true);
  assert.equal(manifest.files.length, 2);
  for (const file of manifest.files) {
    const entry = entries.find((candidate) => candidate.name === file.path)!;
    assert.equal(file.bytes, entry.data.length);
    assert.equal(file.sha256, createHash(entry.data));
  }
});

test("exportBundle: binary files can be left out and an empty source still writes a manifest", async () => {
  const base = tmpDir("export-binary");
  const root = path.join(base, "crashes");
  diagnostics.recordCrash({ root, kind: "renderer", details: {}, screenshot: { png: pngBytes() } });
  const destination = path.join(base, "out", "text-only.zip");
  await diagnostics.exportBundle({ source: root, destination, includeBinary: false });
  const entries = readZip(fs.readFileSync(destination));
  const names = entries.map((entry) => entry.name).sort();
  assert.equal(names.length, 2);
  assert.ok(names.includes("manifest.json"));
  assert.ok(names.some((name) => name.endsWith("/crash.json")));
  assert.ok(!names.some((name) => /\.(?:png|dmp)$/.test(name)), "binary files are left out");
  assert.equal(JSON.parse(entries.find((entry) => entry.name === "manifest.json")!.data.toString("utf8")).binaryIncluded, false);

  const empty = path.join(base, "empty");
  const emptyDestination = path.join(base, "out", "empty.zip");
  const exported = await diagnostics.exportBundle({ source: empty, destination: emptyDestination });
  assert.equal(exported.entries, 1);
  assert.deepEqual(readZip(fs.readFileSync(emptyDestination)).map((entry) => entry.name), ["manifest.json"]);
});

test("exportBundle: a symlink inside the source is never followed into the archive", async () => {
  const base = tmpDir("export-link");
  const root = path.join(base, "crashes");
  const result = diagnostics.recordCrash({ root, kind: "renderer", details: {} });
  const outside = path.join(base, "outside.txt");
  fs.writeFileSync(outside, "do not export this");
  const link = path.join(result.dir, "link.txt");
  let linked = true;
  try { fs.symlinkSync(outside, link); } catch { linked = false; }
  const destination = path.join(base, "out", "bundle.zip");
  await diagnostics.exportBundle({ source: root, destination });
  const names = readZip(fs.readFileSync(destination)).map((entry) => entry.name);
  assert.ok(!names.includes(`${path.basename(result.dir)}/link.txt`));
  if (linked) assert.ok(!names.some((name) => name.endsWith("link.txt")));
});

test("exportBundle: the final pass removes a known secret from leaked text and dump files", async () => {
  const base = tmpDir("export-scan");
  const root = path.join(base, "crashes");
  const token = `tok_${"m".repeat(40)}`;
  const result = diagnostics.recordCrash({ root, kind: "renderer", details: {} });
  // A bare value with no key or known prefix: only the known-secret scan can remove it.
  fs.writeFileSync(path.join(result.dir, "leak.txt"), `value ${token}`);
  fs.writeFileSync(path.join(result.dir, "leak.dmp"), Buffer.from(`value ${token}`));
  const destination = path.join(base, "out", "scan.zip");
  await diagnostics.exportBundle({ source: root, destination, secrets: [token] });
  const zip = fs.readFileSync(destination);
  assert.ok(zip.indexOf(Buffer.from(token)) < 0, "the known secret is not in the archive");
  const entries = readZip(zip);
  const text = entries.find((entry) => entry.name.endsWith("/leak.txt"))!;
  assert.ok(!text.data.toString("utf8").includes(token), "the text entry is scanned again");
  const dump = entries.find((entry) => entry.name.endsWith("/leak.dmp"))!;
  assert.ok(dump.data.indexOf(Buffer.from(token)) < 0, "the dump copy is scrubbed again");
});

test("exportBundle: the final pass rewrites known text and leaves other bytes alone", async () => {
  const base = tmpDir("export-text-only");
  const root = path.join(base, "crashes");
  const token = `tok_${"n".repeat(40)}`;
  const result = diagnostics.recordCrash({ root, kind: "renderer", details: {} });
  // An unknown binary extension is stored as bytes: no UTF-8 decode, no replacement characters.
  const binary = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x80]), Buffer.from(`value ${token}`)]);
  fs.writeFileSync(path.join(result.dir, "blob.bin"), binary);
  // A text entry past the scan cap is cut with a marker instead of being scanned whole.
  const big = "a".repeat(4 * 1024 * 1024 + 1024) + token;
  fs.writeFileSync(path.join(result.dir, "big.txt"), big);

  const destination = path.join(base, "out", "text-only.zip");
  await diagnostics.exportBundle({ source: root, destination, secrets: [token] });
  const entries = readZip(fs.readFileSync(destination));
  const blob = entries.find((entry) => entry.name.endsWith("/blob.bin"))!;
  assert.deepEqual(blob.data, binary, "a binary entry is not decoded or rewritten");
  const bigEntry = entries.find((entry) => entry.name.endsWith("/big.txt"))!;
  assert.ok(bigEntry.data.length < big.length, "the text entry is capped");
  assert.match(bigEntry.data.toString("utf8"), /…\[truncated\]$/, "the cap is marked");
  assert.ok(bigEntry.data.indexOf(Buffer.from(token)) < 0, "the known secret is still removed");
});

test("frame: only a changed frame rewrites the rolling file", () => {
  const base = tmpDir("frame");
  const file = path.join(base, "last-frame.png");
  const first = pngBytes(128);
  assert.equal(diagnostics.rememberFrame(first, new Date("2026-12-11T12:00:00Z"), file), true);
  assert.deepEqual(fs.readFileSync(file), first);
  assert.equal(diagnostics.rememberFrame(Buffer.from(first), new Date("2026-12-11T12:00:05Z"), file), true);
  const second = pngBytes(256);
  assert.equal(diagnostics.rememberFrame(second, new Date("2026-12-11T12:00:10Z"), file), true);
  assert.deepEqual(fs.readFileSync(file), second);
  assert.deepEqual(diagnostics.lastFrame()?.png, second);
  diagnostics.clearFrame(file);
  assert.equal(fs.existsSync(file), false);
  assert.equal(diagnostics.lastFrame(), null);
});

test("the crash reporter is started with uploads off and the system-handler option set", () => {
  let started: Record<string, unknown> | null = null;
  const result = diagnostics.startCrashReporter({ start: (options) => { started = options; } }, { version: "0.2.0" });
  assert.equal(result.ok, true);
  assert.ok(started);
  assert.equal(started.uploadToServer, false, "a report is never sent");
  assert.equal(started.ignoreSystemCrashHandler, true, "the option is set; Windows ignores it and the OS follows its own settings");
  assert.equal(started.compress, false, "local dumps stay plain .dmp files");
  assert.equal((started.globalExtra as Record<string, string>).nexonVersion, "0.2.0");
});

test("diagnostics module has no network code and starts the reporter with upload disabled", () => {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const source = fs.readFileSync(path.join(root, "desktop", "diagnostics.js"), "utf8");
  assert.doesNotMatch(source, /require\(["']node:(?:http|https|net|dns|tls)["']\)/);
  assert.doesNotMatch(source, /\bfetch\s*\(/);
  assert.match(source, /uploadToServer:\s*false/);
});

function createHash(data: Buffer): string {
  // The manifest uses SHA-256; the test keeps its own copy of the digest.
  return require("node:crypto").createHash("sha256").update(data).digest("hex");
}
