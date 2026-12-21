/**
 * Ensures the bundled native search binary for every shipped target is present, matches the
 * pinned checksum in resources/native-search/manifest.json, and is executable on Unix.
 * Missing or mismatched files are downloaded from the pinned release URL and verified before
 * being written into place.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import yauzl from "yauzl";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const assetDir = path.join(root, "resources", "native-search");
const manifest = JSON.parse(fs.readFileSync(path.join(assetDir, "manifest.json"), "utf8"));
const only = process.argv.find((arg) => arg.startsWith("--target="))?.slice("--target=".length) ?? null;

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function download(url) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`download failed (${response.status}) for ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Minimal tar reader for the single regular file entry a release archive carries. */
function extractFromTarGz(archive, wantedEntry) {
  const tar = zlib.gunzipSync(archive);
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    let name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    if (prefix) name = `${prefix}/${name}`;
    const sizeText = header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim();
    const size = parseInt(sizeText || "0", 8);
    const type = String.fromCharCode(header[156] || 48);
    const dataStart = offset + 512;
    if (type === "0" && name === wantedEntry) return Buffer.from(tar.subarray(dataStart, dataStart + size));
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  throw new Error(`archive did not contain ${wantedEntry}`);
}

function extractFromZip(file, wantedEntry) {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (openError, zip) => {
      if (openError || !zip) {
        reject(openError ?? new Error("cannot open zip"));
        return;
      }
      zip.readEntry();
      zip.on("entry", (entry) => {
        if (entry.fileName !== wantedEntry) {
          zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) {
            reject(streamError ?? new Error("cannot read zip entry"));
            return;
          }
          const chunks = [];
          stream.on("data", (chunk) => chunks.push(chunk));
          stream.on("end", () => {
            zip.close();
            resolve(Buffer.concat(chunks));
          });
          stream.on("error", reject);
        });
      });
      zip.on("error", reject);
      zip.on("end", () => reject(new Error(`archive did not contain ${wantedEntry}`)));
    });
  });
}

// The zip extractor takes a path; keep a downloaded copy only while extracting it.
async function ensureWithTempZip(key, target) {
  const targetDir = path.join(assetDir, key);
  const binaryPath = path.join(targetDir, target.file);
  let current = null;
  try {
    current = fs.readFileSync(binaryPath);
  } catch {
    current = null;
  }
  if (current && sha256(current) === target.binSha256) {
    if (process.platform !== "win32") fs.chmodSync(binaryPath, 0o755);
    return;
  }
  console.log(`[native-search] fetching ${key} ${manifest.name} ${manifest.version}...`);
  const archive = await download(manifest.baseUrl + target.archive);
  if (sha256(archive) !== target.archiveSha256) {
    throw new Error(`archive checksum mismatch for ${target.archive}`);
  }
  let binary;
  if (target.archive.endsWith(".zip")) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-native-"));
    try {
      const archivePath = path.join(tempDir, target.archive);
      fs.writeFileSync(archivePath, archive);
      binary = await extractFromZip(archivePath, target.entry);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  } else {
    binary = extractFromTarGz(archive, target.entry);
  }
  if (sha256(binary) !== target.binSha256) {
    throw new Error(`binary checksum mismatch for ${key}/${target.file}`);
  }
  fs.mkdirSync(targetDir, { recursive: true });
  const staging = `${binaryPath}.tmp`;
  fs.writeFileSync(staging, binary);
  fs.renameSync(staging, binaryPath);
  if (process.platform !== "win32") fs.chmodSync(binaryPath, 0o755);
}

const targets = only ? { [only]: manifest.targets[only] } : manifest.targets;
if (only && !targets[only]) {
  console.error(`[native-search] unknown target ${only}`);
  process.exit(1);
}
for (const [key, target] of Object.entries(targets)) {
  await ensureWithTempZip(key, target);
}
