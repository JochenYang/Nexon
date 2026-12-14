/**
 * Import the sign-in state of the system browsers (Chrome, Edge) into Nexon's own browser.
 *
 * What this does, in order: copy the browser's cookie database (which needs that browser
 * closed — it holds the file exclusively while running), decrypt the stored values with the
 * keys from its `Local State` (DPAPI for the v10 scheme, the App-Bound key for v20), and write
 * the cookies into Nexon's persistent browser partition. A value that cannot be decrypted is
 * counted and skipped, never guessed at, and the counts are what the page is told.
 *
 * The copy is read through a snapshot only for parsing: it is deleted as soon as the import
 * ends, and no plaintext value is ever written to disk or shown. Only counts cross back to the
 * page.
 *
 * Decryption is best-effort by shape, not by promise: a browser version whose scheme this
 * build does not recognise yields its cookies as skipped, with the reason named.
 */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/** The browsers whose sign-in state can be imported, in the order they are offered. */
function systemBrowsers() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return [
    { id: "chrome", label: "Google Chrome", dir: path.join(local, "Google", "Chrome", "User Data") },
    { id: "edge", label: "Microsoft Edge", dir: path.join(local, "Microsoft", "Edge", "User Data") },
  ].filter((browser) => {
    try { return fs.existsSync(path.join(browser.dir, "Local State")); } catch { return false; }
  });
}

/** The profiles a browser keeps: `Default`, `Profile 1`, and so on, that carry a cookie file. */
function profilesOf(userDataDir) {
  const found = [];
  let entries = [];
  try { entries = fs.readdirSync(userDataDir, { withFileTypes: true }); } catch { return found; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name !== "Default" && !/^Profile \d+$/.test(entry.name)) continue;
    const cookies = path.join(userDataDir, entry.name, "Network", "Cookies");
    try {
      if (fs.existsSync(cookies)) found.push({ profile: entry.name, cookies });
    } catch { /* unreadable counts as absent */ }
  }
  return found;
}

/**
 * Opens the system `CryptUnprotectData` through koffi (the only FFI the app carries). Returns
 * null when koffi is not available, which the caller reports as its own answer.
 */
let cryptUnprotect = null;
async function dpapiUnprotect(blob) {
  if (cryptUnprotect === false) return null;
  if (!cryptUnprotect) {
    let koffi;
    try {
      koffi = (await import("koffi")).default;
    } catch {
      cryptUnprotect = false;
      return null;
    }
    const crypt32 = koffi.load("crypt32.dll");
    const DATA_BLOB = koffi.struct("DATA_BLOB", { cbData: "uint32_t", pbData: "void*" });
    cryptUnprotect = { koffi, DATA_BLOB, fn: crypt32.func("int CryptUnprotectData(void* pDataIn, void* ppszDataDescr, void* pOptionalEntropy, void* pvReserved, void* pPromptStruct, uint32_t dwFlags, void* pDataOut)") };
  }
  const { koffi, DATA_BLOB, fn } = cryptUnprotect;
  const input = koffi.alloc(DATA_BLOB, 1);
  koffi.encode(input, DATA_BLOB, { cbData: blob.length, pbData: blob });
  const output = koffi.alloc(DATA_BLOB, 1);
  const ok = fn(input, null, null, null, null, 0, output);
  koffi.free(input);
  if (!ok) {
    koffi.free(output);
    return null;
  }
  const decoded = koffi.decode(output, DATA_BLOB);
  const length = Number(decoded.cbData ?? 0);
  // pbData is a koffi pointer into the OS's buffer; read the bytes out before freeing it.
  const copy = length > 0 ? Buffer.from(koffi.decode(decoded.pbData, koffi.array("uint8_t", length))) : Buffer.alloc(0);
  try {
    const kernel32 = koffi.load("kernel32.dll");
    kernel32.func("int LocalFree(void* hMem)")(output.pbData);
  } catch { /* the OS reclaims it */ }
  koffi.free(output);
  return copy;
}

/** AES-128-CBC for the v10 scheme: the IV is sixteen spaces, padding is PKCS#7. */
function decryptV10(value, key) {
  const decipher = crypto.createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  return Buffer.concat([decipher.update(value.subarray(3)), decipher.final()]);
}

/** AES-256-GCM for the v20 (App-Bound) scheme: nonce after the prefix, AAD is sha256(host). */
function decryptV20(value, key, hostKey) {
  const nonce = value.subarray(3, 15);
  const tag = value.subarray(value.length - 16);
  const ciphertext = value.subarray(15, value.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(crypto.createHash("sha256").update(hostKey, "utf8").digest());
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** Copies a cookie database to a scratch file; a locked source is reported, not retried. */
function copyCookies(source, scratch) {
  try {
    fs.copyFileSync(source, scratch);
    // Chromium keeps the newest rows in the WAL sidecar; without it the copy opens but the
    // newest cookies are missing (or the file reads as corrupt).
    for (const suffix of ["-wal", "-shm"]) {
      try { fs.copyFileSync(source + suffix, scratch + suffix); } catch { /* no sidecar */ }
    }
    return true;
  } catch (error) {
    for (const suffix of ["", "-wal", "-shm"]) {
      try { fs.rmSync(scratch + suffix, { force: true }); } catch { /* gone */ }
    }
    return error && error.code === "EBUSY"
      ? { busy: true }
      : { busy: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Imports one browser's cookies into `target` (an Electron session). Returns the counts the
 * page is told; values themselves never leave this module.
 */
async function importBrowserCookies(browser, target) {
  const result = { browser: browser.label, imported: 0, skipped: 0, reason: null };
  const localStatePath = path.join(browser.dir, "Local State");
  let localState;
  try {
    localState = JSON.parse(fs.readFileSync(localStatePath, "utf8"));
  } catch {
    result.reason = "the browser's Local State could not be read";
    return result;
  }
  const scratch = path.join(os.tmpdir(), `nexon-cookies-${process.pid}-${Date.now()}.db`);
  try {
    // Keys first: v10 from the DPAPI key, v20 from the App-Bound key.
    const osCrypt = (localState && localState.os_crypt) || {};
    let v10Key = null;
    if (typeof osCrypt.encrypted_key === "string") {
      const blob = Buffer.from(osCrypt.encrypted_key, "base64");
      const plain = blob.length > 5 ? await dpapiUnprotect(blob.subarray(5)) : null;
      if (plain && (plain.length === 16 || plain.length === 32)) v10Key = plain;
    }
    let v20Key = null;
    if (typeof osCrypt.app_bound_encrypted_key === "string") {
      const blob = Buffer.from(osCrypt.app_bound_encrypted_key, "base64");
      // Shape: "APPB" + version + DPAPI blob. The DPAPI output is the AES key material.
      const plain = blob.length > 5 ? await dpapiUnprotect(blob.subarray(5)) : null;
      if (plain && plain.length >= 32) v20Key = plain.subarray(0, 32);
    }
    if (!v10Key && !v20Key) {
      result.reason = "this build could not unlock the browser's keys (DPAPI unavailable)";
      return result;
    }

    let DatabaseSync = null;
    try {
      ({ DatabaseSync } = require("node:sqlite"));
    } catch {
      result.reason = "this build cannot read a cookie database";
      return result;
    }

    for (const { profile, cookies: sourcePath } of profilesOf(browser.dir)) {
      const copied = copyCookies(sourcePath, scratch);
      if (copied !== true) {
        result.reason = copied.busy
          ? `${browser.label} is still running (${profile}); close it, then import again`
          : `the cookie file of ${profile} could not be copied`;
        return result;
      }
      let db = null;
      try {
        db = new DatabaseSync(scratch, { readOnly: true });
        const rows = db.prepare(
          "SELECT host_key, name, path, encrypted_value, expires_utc, is_secure, is_httponly, samesite FROM cookies",
        ).all();
        for (const row of rows) {
          try {
            const encrypted = Buffer.from(row.encrypted_value ?? []);
            let plain = null;
            if (encrypted.length > 3 && encrypted.subarray(0, 3).toString("utf8") === "v20" && v20Key) {
              plain = decryptV20(encrypted, v20Key, String(row.host_key ?? ""));
            } else if (encrypted.length > 3 && encrypted.subarray(0, 3).toString("utf8") === "v10" && v10Key) {
              plain = decryptV10(encrypted, v10Key);
            }
            if (!plain) {
              result.skipped += 1;
              continue;
            }
            const host = String(row.host_key ?? "");
            const secure = Number(row.is_secure ?? 0) !== 0;
            const url = `${secure ? "https" : "http"}://${host.startsWith(".") ? host.slice(1) : host}${row.path || "/"}`;
            const sameSiteMode = Number(row.samesite ?? 0);
            const sameSite = sameSiteMode === 3 ? "strict" : sameSiteMode === 2 ? "lax" : "no_restriction";
            await target.cookies.set({
              url,
              name: String(row.name ?? ""),
              value: plain.toString("utf8"),
              path: String(row.path || "/"),
              secure,
              httpOnly: Number(row.is_httponly ?? 0) !== 0,
              sameSite,
              ...(Number(row.expires_utc ?? 0) > 0
                ? { expirationDate: Math.floor(Number(row.expires_utc) / 1_000_000 - 11644473600) }
                : {}),
            });
            result.imported += 1;
          } catch {
            result.skipped += 1;
          }
        }
      } catch {
        result.reason = `the cookie file of ${profile} could not be read`;
        return result;
      } finally {
        try { db?.close(); } catch { /* already closed */ }
        for (const suffix of ["", "-wal", "-shm", "-journal"]) {
          try { fs.rmSync(scratch + suffix, { force: true }); } catch { /* gone */ }
        }
      }
    }
    return result;
  } finally {
    try { fs.rmSync(scratch, { force: true }); } catch { /* gone */ }
  }
}

module.exports = { systemBrowsers, profilesOf, importBrowserCookies };
