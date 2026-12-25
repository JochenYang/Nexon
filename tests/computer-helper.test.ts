import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { deflateSync, inflateSync } from "node:zlib";

import { encodePng, launchResolution, pngCrc32, settleRegion } from "../src/computer-helper.mjs";

/**
 * The helper's picture framing, without a desktop: CRC-32 over chunk type+data, BGRA rows
 * flipped to RGBA, and a PNG whose IDAT inflates back to exactly those rows.
 */

test("a guessed launch path resolves to an installed app's Start Menu target", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-launch-resolution-"));
  try {
    const shortcutDir = path.join(dir, "腾讯软件", "QQ音乐");
    fs.mkdirSync(shortcutDir, { recursive: true });
    const shortcut = path.join(shortcutDir, "QQ音乐.lnk");
    fs.writeFileSync(shortcut, "stub");
    const target = "D:\\Program Files (x86)\\Tencent\\QQMusic\\QQMusic2293.00.29.20\\QQMusic.exe";
    const seen: string[] = [];
    const runPowerShell = (shortcuts: string[]) => {
      seen.push(...shortcuts);
      return shortcuts.map((_, index) => `${index}\t${Buffer.from(target, "utf8").toString("base64")}`).join("\n");
    };
    const options = { platform: "win32", exists: () => false, startMenuDirs: [dir], runPowerShell };
    assert.equal(launchResolution("C:\\Program Files (x86)\\Tencent\\QQMusic\\QQMusic.exe", options), target);
    assert.equal(launchResolution("QQMusic.exe", options), target, "a bare app name resolves by target name");
    assert.equal(launchResolution("QQ音乐", options), target, "the shortcut's own name resolves too");
    assert.ok(seen.some((file) => file.toLowerCase().endsWith(".lnk")), "the resolver reads Start Menu shortcuts");
    assert.equal(launchResolution("C:\\Apps\\notes.exe", { ...options, exists: () => true }), "", "an existing path is used as written");
    assert.equal(launchResolution("QQMusic.exe", { ...options, platform: "linux" }), "", "only Windows shortcuts are resolved");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("launchResolution reads a real Windows shortcut target", { skip: process.platform !== "win32" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-launch-lnk-"));
  try {
    const shortcutDir = path.join(dir, "腾讯软件", "记事本");
    fs.mkdirSync(shortcutDir, { recursive: true });
    const shortcut = path.join(shortcutDir, "NotepadProbe.lnk");
    const target = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "notepad.exe");
    execFileSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      "$w=New-Object -ComObject WScript.Shell;$s=$w.CreateShortcut($env:NEXON_LNK);$s.TargetPath=$env:NEXON_TARGET;$s.Save()",
    ], { env: { ...process.env, NEXON_LNK: shortcut, NEXON_TARGET: target }, windowsHide: true, timeout: 8000 });
    const resolved = launchResolution("NotepadProbe.exe", {
      platform: "win32", exists: () => false, startMenuDirs: [dir],
    });
    assert.equal(resolved.toLowerCase(), target.toLowerCase());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("pngCrc32 matches the standard check value", () => {
  // CRC-32/ISO-HDLC of "123456789" is the canonical 0xCBF43926.
  assert.equal(pngCrc32(Buffer.from("123456789", "ascii")), 0xcbf43926);
  assert.equal(pngCrc32(Buffer.alloc(0)), 0);
});

test("encodePng frames BGRA pixels as a readable PNG", () => {
  // 2x1: red then transparent-black in BGRA.
  const pixels = Buffer.from([0, 0, 255, 255, 10, 20, 30, 40]);
  const png = encodePng(pixels, 2, 1, (buf) => buf);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], "the signature");
  // Walk the chunks: each one's CRC must verify, and IHDR must say 2x1 RGBA.
  let at = 8;
  const chunks = [];
  while (at < png.length) {
    const length = png.readUInt32BE(at);
    const type = png.toString("ascii", at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + length);
    const stored = png.readUInt32BE(at + 8 + length);
    assert.equal(stored, pngCrc32(Buffer.concat([Buffer.from(type, "ascii"), data])), `${type} crc`);
    chunks.push({ type, data });
    at += 12 + length;
  }
  assert.deepEqual(chunks.map((c) => c.type), ["IHDR", "IDAT", "IEND"]);
  const ihdr = chunks[0]!.data;
  assert.equal(ihdr.readUInt32BE(0), 2);
  assert.equal(ihdr.readUInt32BE(4), 1);
  assert.equal(ihdr[8], 8, "bit depth");
  assert.equal(ihdr[9], 6, "colour type RGBA");
  // The identity deflate leaves the raw rows: filter byte 0, then RGBA per pixel, alpha forced.
  assert.deepEqual([...chunks[1]!.data], [0, 255, 0, 0, 255, 30, 20, 10, 255]);
});

test("settleRegion centres a fixed box on the last action point and clamps it to the screen", () => {
  assert.equal(settleRegion(null, 1920, 1080), null, "no point falls back to the whole screen");
  assert.equal(settleRegion({ x: 100, y: 100 }, 400, 300), null, "a screen smaller than the box is the whole screen");
  assert.deepEqual(settleRegion({ x: 960, y: 540 }, 1920, 1080), { x: 680, y: 330, w: 560, h: 420 });
  assert.deepEqual(settleRegion({ x: 10, y: 5 }, 1920, 1080), { x: 0, y: 0, w: 560, h: 420 });
  assert.deepEqual(settleRegion({ x: 1910, y: 1070 }, 1920, 1080), { x: 1360, y: 660, w: 560, h: 420 });
});

test("encodePng output inflates to the same rows with the real deflate", () => {
  const pixels = Buffer.alloc(4 * 2 * 4);
  for (let i = 0; i < pixels.length; i += 1) pixels[i] = i;
  const png = encodePng(pixels, 4, 2, (buf) => deflateSync(buf));
  const idatAt = png.indexOf(Buffer.from("IDAT", "ascii")) + 4;
  const idatLength = png.readUInt32BE(idatAt - 8);
  const raw = inflateSync(png.subarray(idatAt, idatAt + idatLength));
  assert.equal(raw.length, 2 * (1 + 4 * 4));
  assert.equal(raw[0], 0, "first row filter");
  assert.equal(raw[1 + 16], 0, "second row filter");
});
