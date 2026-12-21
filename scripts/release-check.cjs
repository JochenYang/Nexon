// Checks a packaged build before it is published: the shell's CommonJS marker, the licence notice, the
// page and every module the shell loads to come up must all be inside app.asar, or a build that looks
// fine ships six-day-old code — or fails on its first require.
// Usage: node scripts/release-check.cjs <unpacked-dir>
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { startupChain } = require("./startup-chain.cjs");

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Matches a Windows PE ProductVersion string against package.json version.
 * electron-builder formats Windows ProductVersion in 4-part form (`X.Y.Z.build`, e.g. `1.0.1.0`)
 * and strips prerelease suffixes (`1.1.0-beta.1` -> `1.1.0.0`).
 */
function matchesExeProductVersion(exeVersion, pkgVersion) {
  const actual = String(exeVersion ?? "").trim();
  const declared = String(pkgVersion ?? "").trim();
  if (!actual || !declared) return false;
  const pkgCore = declared.split(/[-+]/)[0];
  if (actual === declared || actual === pkgCore) return true;
  if (!pkgCore) return false;
  return new RegExp(`^${escapeRegExp(pkgCore)}\\.\\d+$`).test(actual);
}

function main() {
  const unpacked = path.resolve(process.argv[2] || "release/win-unpacked");
  const asar = path.join(unpacked, "resources", "app.asar");
  const failures = [];
  const check = (ok, message) => {
    if (!ok) failures.push(message);
    console.log(`${ok ? "PASS" : "FAIL"}  ${message}`);
  };

  check(fs.existsSync(asar), `app.asar exists: ${asar}`);
  if (fs.existsSync(asar)) {
    const asarBin = path.join(__dirname, "..", "node_modules", ".bin", process.platform === "win32" ? "asar.cmd" : "asar");
    const listing = execFileSync(asarBin, ["list", asar], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, shell: true });
    check(/\\desktop\\package\.json|desktop\/package\.json/.test(listing), "desktop/package.json (CommonJS marker) is packaged");
    check(/NOTICE\.md/.test(listing), "desktop/NOTICE.md (font attribution) is packaged");
    check(/renderer[\\/]dist[\\/]assets[\\/]index-[^\\/]+\.js/.test(listing), "the built page is packaged");
    check(/desktop[\\/]main\.js/.test(listing), "the shell entry is packaged");
    // The packaging list names files one by one, so a module added to the shell and not to the list is
    // left out: the packaged app then fails before any window appears.
    const listed = new Set(listing.split(/\r?\n/).map((line) => line.replace(/\\/g, "/").replace(/^\//, "")));
    const missing = startupChain(path.join(__dirname, "..")).filter((file) => !listed.has(file));
    check(missing.length === 0, missing.length === 0
      ? "every module on the shell's startup chain is packaged"
      : `modules on the shell's startup chain are missing from the package: ${missing.join(", ")}`);
  }

  const exe = fs.existsSync(path.join(unpacked, "Nexon.exe")) ? path.join(unpacked, "Nexon.exe") : null;
  check(Boolean(exe), "Nexon.exe exists");
  const searchBinary = path.join(unpacked, "resources", "native-search", process.platform === "win32" ? "rg.exe" : "rg");
  check(fs.existsSync(searchBinary), `the native search engine is packaged: ${searchBinary}`);
  for (const license of ["LICENSE-MIT", "UNLICENSE"]) {
    const file = path.join(unpacked, "resources", "native-search", license);
    check(fs.existsSync(file), `the search engine licence text is packaged: ${file}`);
  }
  if (exe) {
    const pkgVersion = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).version || "";
    const version = execFileSync("powershell", ["-NoProfile", "-Command",
      `(Get-Item '${exe.replace(/'/g, "''")}').VersionInfo.ProductVersion`], { encoding: "utf8" }).trim();
    check(version.length > 0, `the exe carries a product version: ${version || "(none)"}`);
    if (version.length > 0 && pkgVersion) {
      check(
        matchesExeProductVersion(version, pkgVersion),
        `the exe product version (${version}) matches package.json (${pkgVersion})`,
      );
    }
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall checks passed");
}

if (require.main === module) {
  main();
}

module.exports = { matchesExeProductVersion };
