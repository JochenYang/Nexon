// Repeatable checks for the crash diagnostics (see `desktop/diagnostics.js`).
//
//   node desktop/scripts/diagnostics-probe.js
//
// The probe works in a temporary directory and calls the same record and export functions the shell
// uses. It patches every network entry point in this process before loading the module, so a call that
// tried to leave the machine would fail the run instead of being silently allowed.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const dns = require("node:dns");
const { spawnSync } = require("node:child_process");

let failures = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  [${detail}]` : ""}`);
  if (!ok) failures += 1;
}

// Trap the ways this process could reach the network. The diagnostics module has no network code, and
// the probe fails if one appears later.
let networkCalls = 0;
const trap = (name) => () => { networkCalls += 1; throw new Error(`network call: ${name}`); };
http.request = trap("http.request");
http.get = trap("http.get");
https.request = trap("https.request");
https.get = trap("https.get");
net.Socket.prototype.connect = trap("net.connect");
dns.lookup = trap("dns.lookup");
dns.resolve = trap("dns.resolve");
global.fetch = trap("fetch");

const diagnostics = require("../diagnostics");

function zipNames(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) return [];
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const names = [];
  for (let index = 0; index < count; index += 1) {
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    names.push(buffer.subarray(at + 46, at + 46 + nameLength).toString("utf8"));
    at += 46 + nameLength + extraLength + commentLength;
  }
  return names;
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-diagnostics-probe-"));
const crashes = path.join(root, "crashes");
const dumps = path.join(root, "minidumps");
fs.mkdirSync(path.join(dumps, "reports"), { recursive: true });

const token = `tok_${"a".repeat(40)}`;
const home = os.homedir();
const userName = path.basename(home);
const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(512, 3)]);
const dumpFile = path.join(dumps, "reports", "probe.dmp");
fs.writeFileSync(dumpFile, Buffer.from(
  `token=${token}\nAuthorization: Bearer ${token}\nCookie: nexon=${token}\n`
  + `${home}\\project\\notes.txt\nC:\\Users\\probe-user\\secret\n/home/probe-user/secret\n`, "utf8"));
const past = new Date(Date.now() - 60_000);
fs.utimesSync(dumpFile, past, past);

const result = diagnostics.recordCrash({
  root: crashes,
  kind: "renderer",
  window: "main",
  reason: "crashed",
  exitCode: 133,
  details: {
    token,
    url: `http://127.0.0.1:9/?token=${token}`,
    path: `${home}\\project`,
    headers: { Authorization: `Bearer ${token}`, Cookie: `nexon=${token}` },
  },
  app: { version: "0.2.0", platform: process.platform },
  screenshot: { png, at: new Date() },
  crashDumps: dumps,
  since: Date.now() - 120_000,
  secrets: [token],
});
const record = diagnostics.readRecord(result.dir);
const recordText = JSON.stringify(record);
check("a crash record is written", Boolean(record), result.dir);
check("the record has no service token", !recordText.includes(token));
check("the record has no user name", !recordText.includes(userName) && !recordText.includes("probe-user"));
check("the record has no bearer or cookie value", !recordText.includes(`Bearer ${token}`) && !recordText.includes(`nexon=${token}`));
check("the screenshot is stored", record?.screenshot?.file === "screenshot.png"
  && fs.existsSync(path.join(result.dir, "screenshot.png")));
check("the minidump is copied from reports/", record?.minidumps?.length === 1,
  String(record?.minidumps?.length ?? 0));
const firstDump = record?.minidumps?.[0];
const copied = firstDump ? fs.readFileSync(path.join(result.dir, firstDump.file)) : Buffer.alloc(0);
check("the copied dump has no token", copied.indexOf(Buffer.from(token)) < 0);
check("the copied dump has no home path", copied.indexOf(Buffer.from(home)) < 0);
check("the copied dump has no other user name", copied.indexOf(Buffer.from("probe-user")) < 0);
check("the raw dump is removed after copying", !fs.existsSync(dumpFile));
check("the record directory is private", process.platform === "win32"
  || (fs.statSync(result.dir).mode & 0o777) === 0o700);
check("the record file is private", process.platform === "win32"
  || (fs.statSync(path.join(result.dir, "crash.json")).mode & 0o777) === 0o600);

// Export. The archive is stored, so a secret left in a copied dump would be visible in the raw bytes.
const destination = path.join(root, "out", "nexon-diagnostics.zip");
(async () => {
  const exported = await diagnostics.exportBundle({ source: crashes, destination, secrets: [token] });
  const zip = fs.readFileSync(destination);
  check("the export writes a zip", exported.entries >= 2 && exported.bytes === zip.length, String(exported.bytes));
  check("the zip starts with a local file header", zip.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])));
  check("the zip has no service token", zip.indexOf(Buffer.from(token)) < 0);
  check("the zip has no user name", zip.indexOf(Buffer.from(userName)) < 0
    && zip.indexOf(Buffer.from("probe-user")) < 0);
  check("the zip carries a manifest", zip.indexOf(Buffer.from("manifest.json")) >= 0);
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  check("the zip has an end-of-central-directory record", end >= 0
    && zip.readUInt16LE(end + 10) === exported.entries, String(end));

  // A second, text-only export leaves the screenshot and dumps out.
  const textOnly = path.join(root, "out", "text-only.zip");
  await diagnostics.exportBundle({ source: crashes, destination: textOnly, includeBinary: false });
  const textZip = fs.readFileSync(textOnly);
  const textNames = zipNames(textZip);
  check("the text-only export omits binary files",
    textNames.length > 0 && !textNames.some((name) => /\.(?:png|dmp(?:\.gz)?)$/i.test(name)), textNames.join(","));

  // Let an external reader open the archive, so the format is not only self-consistent.
  if (process.platform === "win32") {
    const expanded = path.join(root, "expanded");
    const quote = (value) => `'${value.replace(/'/g, "''")}'`;
    const run = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command",
      `Expand-Archive -LiteralPath ${quote(destination)} -DestinationPath ${quote(expanded)} -Force`],
    { encoding: "utf8", timeout: 30000 });
    check("Windows can expand the archive", run.status === 0,
      String(run.stderr || run.stdout || "").trim().slice(0, 200));
    check("the expanded archive has the manifest", fs.existsSync(path.join(expanded, "manifest.json")));
    check("the expanded archive has a crash record",
      fs.existsSync(path.join(expanded, path.basename(result.dir), "crash.json")));
  } else {
    const run = spawnSync("unzip", ["-t", destination], { encoding: "utf8", timeout: 30000 });
    if (run.error) {
      console.log("SKIP  no external unzip on this machine");
    } else {
      check("unzip can test the archive", run.status === 0, String(run.stderr || run.stdout).trim().slice(0, 200));
    }
  }

  // A hostile kind cannot escape the records root.
  const hostile = diagnostics.recordCrash({ root: crashes, kind: "../../escape", details: {} });
  check("a hostile kind stays inside the root", path.dirname(hostile.dir) === crashes
    && !path.basename(hostile.dir).includes(".."), path.basename(hostile.dir));

  // An oversized screenshot is skipped, and the record says why.
  const oversized = diagnostics.recordCrash({
    root: crashes, kind: "big", details: {}, screenshot: { png: Buffer.alloc(8 * 1024 * 1024 + 1, 1) },
  });
  const oversizedRecord = diagnostics.readRecord(oversized.dir);
  check("an oversized screenshot is not written",
    !fs.existsSync(path.join(oversized.dir, "screenshot.png"))
    && (oversizedRecord?.notes || []).some((note) => /screenshot skipped/.test(note)));

  // Pruning keeps the newest ten records.
  const beforePrune = diagnostics.listRecords(crashes).length;
  for (let index = 0; index < 12; index += 1) {
    diagnostics.recordCrash({
      root: crashes, kind: `prune-${index}`, details: {},
      now: new Date(Date.now() + index * 1000),
    });
  }
  const removed = diagnostics.prune(crashes, { maxRecords: 10 });
  check("pruning removes the oldest records", removed.length === beforePrune + 12 - 10
    && diagnostics.listRecords(crashes).length === 10, String(removed.length));

  check("no network entry point was called", networkCalls === 0, String(networkCalls));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  console.log(failures ? `${failures} check(s) failed` : "all checks passed");
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error(`FAIL  the probe threw: ${error?.stack || error}`);
  process.exit(1);
});
