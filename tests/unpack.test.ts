import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { deflateRawSync } from "node:zlib";

import { fileURLToPath } from "node:url";

import { PLUGIN_LIMITS, PluginError, previewPlugin } from "../src/plugins.js";
import { unpackArchive, UnpackError, type UnpackLimits } from "../src/unpack.js";

const LIMITS: UnpackLimits = { maxFiles: 5, maxFileBytes: 1000, maxTotalBytes: 2000 };
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

interface Member {
  name: Buffer;
  data?: Buffer;
  /** Unix mode in the entry's attributes, as a package made on a Unix system carries it. */
  mode?: number;
  /** General purpose flags. */
  flags?: number;
  /** 0 stored, 8 deflated, anything else a method this host does not read. */
  method?: number;
  /** What the entry claims about its size; a package can lie here. */
  size?: number;
}

/**
 * A zip written byte by byte. The tests need entries no packager will produce on request: links,
 * repeated names, names that leave the package, sizes that are not true.
 */
function zip(members: Member[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const member of members) {
    const data = member.data ?? Buffer.alloc(0);
    const packed = member.method === 8 ? deflateRawSync(data) : data;
    const size = member.size ?? data.length;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(member.flags ?? 0, 6);
    head.writeUInt16LE(member.method ?? 0, 8);
    // The check sum is left at zero: the reader judges sizes, not check sums.
    head.writeUInt32LE(packed.length, 18);
    head.writeUInt32LE(size, 22);
    head.writeUInt16LE(member.name.length, 26);
    local.push(head, member.name, packed);

    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    // Made by a Unix system (3), so the mode in the attributes is the kind of file this is.
    record.writeUInt16LE((3 << 8) | 20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(member.flags ?? 0, 8);
    record.writeUInt16LE(member.method ?? 0, 10);
    record.writeUInt32LE(packed.length, 20);
    record.writeUInt32LE(size, 24);
    record.writeUInt16LE(member.name.length, 28);
    record.writeUInt32LE(((member.mode ?? 0o100644) << 16) >>> 0, 38);
    record.writeUInt32LE(offset, 42);
    central.push(record, member.name);
    offset += head.length + member.name.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

const FILE = 0o100644;
const FOLDER = 0o040755;
const LINK = 0o120777;

function file(name: string | Buffer, data: string | Buffer = "", extra: Partial<Member> = {}): Member {
  return { name: Buffer.isBuffer(name) ? name : Buffer.from(name), data: Buffer.from(data), mode: FILE, ...extra };
}

function folder(name: string, extra: Partial<Member> = {}): Member {
  return { name: Buffer.from(`${name}/`), mode: FOLDER, ...extra };
}

const roots: string[] = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

/** A package and an empty folder to unpack it into, both under a folder of their own. */
function stage(bytes: Buffer): { root: string; out: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-unpack-"));
  roots.push(root);
  fs.writeFileSync(path.join(root, "package.zip"), bytes);
  const out = path.join(root, "out");
  fs.mkdirSync(out);
  return { root, out };
}

function tree(dir: string, rel = ""): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      return entry.isDirectory() ? [child, ...tree(path.join(dir, entry.name), child)] : [child];
    })
    .sort();
}

/** Nothing in the folder and nothing next to it: a refusal came before the first write. */
function assertNothingWritten(out: string): void {
  assert.deepEqual(fs.readdirSync(out), []);
  assert.deepEqual(fs.readdirSync(path.dirname(out)).sort(), ["out", "package.zip"]);
}

async function refused(members: Member[], pattern: RegExp, limits = LIMITS): Promise<string> {
  const { out } = stage(zip(members));
  let message = "";
  await assert.rejects(unpackArchive(path.join(path.dirname(out), "package.zip"), out, limits), (err: unknown) => {
    assert.ok(err instanceof UnpackError, `an UnpackError, got ${String(err)}`);
    message = err.message;
    return true;
  });
  assert.match(message, pattern);
  assertNothingWritten(out);
  return message;
}

test("unpack: a plain package comes out as it went in", async () => {
  const readme = Buffer.from("# demo\n");
  const { out } = stage(
    zip([
      folder("demo"),
      file("demo/plugin.json", '{"name":"demo"}'),
      folder("demo/skills"),
      folder("demo/skills/hello", { method: 8, data: "" }),
      file("demo/skills/hello/SKILL.md", "# hello\n", { method: 8 }),
      file("demo/说明.md", readme, { mode: 0 }),
      // Folders with no entry of their own are still folders.
      file("demo/deep/nested/notes.txt", "stored", { method: 8 }),
      // A folder listed after the files it holds is the same folder.
      folder("demo/deep/nested"),
      // The joiner a script uses inside a word is a character of the name, like any other.
      file("demo/توسط\u200cنامه.md", "joined"),
    ]),
  );
  await unpackArchive(path.join(path.dirname(out), "package.zip"), out, LIMITS);
  assert.deepEqual(tree(out), [
    "demo",
    "demo/deep",
    "demo/deep/nested",
    "demo/deep/nested/notes.txt",
    "demo/plugin.json",
    "demo/skills",
    "demo/skills/hello",
    "demo/skills/hello/SKILL.md",
    "demo/توسط\u200cنامه.md",
    "demo/说明.md",
  ]);
  assert.equal(fs.readFileSync(path.join(out, "demo", "plugin.json"), "utf8"), '{"name":"demo"}');
  assert.equal(fs.readFileSync(path.join(out, "demo", "skills", "hello", "SKILL.md"), "utf8"), "# hello\n");
  assert.equal(fs.readFileSync(path.join(out, "demo", "deep", "nested", "notes.txt"), "utf8"), "stored");
  assert.equal(fs.readFileSync(path.join(out, "demo", "توسط\u200cنامه.md"), "utf8"), "joined");
  assert.deepEqual(fs.readFileSync(path.join(out, "demo", "说明.md")), readme);
});

test("unpack: the packages the other tests ship with unpack as they are", async () => {
  const shipped: [string, string][] = [
    ["plugin-community-layout.zip", "demo/.claude-plugin/plugin.json"],
    ["plugin-with-hooks.zip", "hooksdemo/.zcode-plugin/plugin.json"],
  ];
  for (const [name, manifest] of shipped) {
    const { out } = stage(fs.readFileSync(path.join(FIXTURES, name)));
    await unpackArchive(path.join(path.dirname(out), "package.zip"), out, PLUGIN_LIMITS);
    assert.equal(fs.existsSync(path.join(out, ...manifest.split("/"))), true, `${name}: ${manifest}`);
  }
});

test("unpack: an entry that is not a plain file or a folder refuses the whole package", async () => {
  // The link's target is never read, and the valid entry before it is not written either.
  for (const mode of [LINK, 0o140777, 0o010644, 0o020644, 0o060644]) {
    const message = await refused(
      [file("demo/plugin.json", "{}"), { name: Buffer.from("demo/escape"), data: Buffer.from("../../elsewhere"), mode }],
      /entry 2 \("demo\/escape"\) is not a plain file or a folder/,
    );
    assert.match(message, /^the package was not unpacked: /);
  }
});

test("unpack: no entry name can leave the package", async () => {
  for (const name of [
    "../escape.txt",
    "demo/../../escape.txt",
    "/escape.txt",
    "C:/escape.txt",
    "C:\\escape.txt",
    "..\\escape.txt",
    "demo\\..\\..\\escape.txt",
    "demo//escape.txt",
    "demo/./escape.txt",
    "demo/../escape.txt",
    "//server/share/escape.txt",
    "\\\\server\\share\\escape.txt",
    "/",
    "demo/..",
  ]) {
    await refused([file(name, "gone")], /does not name a location inside the package|character no file system takes in a name|has an empty name/);
  }
});

test("unpack: names Windows would rewrite or keep for itself are refused", async () => {
  for (const name of [
    "demo/NUL.txt",
    "demo/con",
    "demo/COM1.log",
    "demo/lpt9",
    "demo/aux.md",
    "demo/conin$",
    "demo/a:b",
    "demo/b./c.md",
    "demo/trailing.",
    "demo/trailing ",
    "demo/a?.txt",
    "demo/a<b>c",
    "demo/a|b",
    "demo/a*b",
    'demo/a"b',
    "demo/a\u0001b",
    "demo/a\u007fb",
    "demo/a\u001f:",
    // Characters that hide or reorder what follows once the name is shown in a list.
    "demo/a\u0085b",
    "demo/a\u009bb",
    "demo/\u202Etxt.md",
    "demo/a\u2066b",
    "demo/a\u200bb",
    "demo/\ufeffreadme.md",
  ]) {
    await refused([file(name, "x")], /character no file system takes|dot or a space|device Windows keeps for itself/);
  }
  // The same names are refused with a separator written the Windows way.
  await refused([file("demo\\NUL.txt", "x")], /device Windows keeps for itself/);
});

test("unpack: two entries never become one path", async () => {
  const repeat = /repeats a name an earlier entry already has/;
  const clash = /is a file where an earlier entry has a folder, or the other way round/;
  const below = /sits below a file/;
  await refused([file("demo/a.md"), file("demo/a.md")], repeat);
  await refused([file("demo/A.md"), file("demo/a.md")], repeat);
  // Two spellings the file system reads as one name although neither is the other's case.
  await refused([file("demo/K.md"), file("demo/k.md")], repeat);
  await refused([file("demo/a/b.md"), file("demo/a\\b.md")], repeat);
  await refused([folder("demo/x"), file("demo/x")], clash);
  await refused([file("demo/x"), folder("demo/x")], clash);
  await refused([file("demo/x"), file("demo/x/y.md")], below);
  await refused([file("demo/x"), folder("demo/x/y")], below);
  // The folder has no entry of its own, and a file still cannot take its place, whichever comes first.
  await refused([file("demo/x/y.md"), file("demo/x")], below);
  await refused([folder("demo/x/y"), file("demo/x")], below);
});

test("unpack: a name may not go deeper than a plugin has folders", async () => {
  const deep = (folders: number): string => `demo/${Array.from({ length: folders }, (_unused, index) => `f${index}`).join("/")}/x.md`;
  // Every folder a file names is made, so the depth bounds what a package can bring into being.
  await unpack([file(deep(30), "x")], LIMITS);
  await refused([file(deep(31), "x")], /goes more than 32 folders deep/);
});

test("unpack: the limits are judged from the whole package before anything is written", async () => {
  await refused([file("demo/a", "a"), file("demo/big", "b".repeat(1001))], /entry 2 \("demo\/big"\) is larger than 1000 bytes/);
  await refused(
    [file("demo/a", "a".repeat(800)), file("demo/b", "b".repeat(800)), file("demo/c", "c".repeat(800))],
    /larger than 2000 bytes in total/,
  );
  // Stored entries carry their size on their face even when they would compress well.
  await refused([file("demo/a", "a".repeat(1500), { method: 8 })], /is larger than 1000 bytes/);
  await refused(Array.from({ length: 6 }, (_unused, index) => file(`demo/${index}.md`, "x")), /more than 5 files/);
  // Folders are not files: five files under any number of folders pass, twice the count in entries does not.
  await unpack(
    [
      ...Array.from({ length: 4 }, (_unused, index) => file(`demo/${index}/SKILL.md`, "x")),
      folder("demo/0"),
      // A folder named twice, before and after its file, is still one folder.
      folder("demo/1"),
      folder("demo/1"),
      folder("demo/2"),
      folder("demo/3"),
    ],
    LIMITS,
  );
  await refused(Array.from({ length: 11 }, (_unused, index) => folder(`demo/${index}`)), /more than 10 entries/);
});

test("unpack: an entry that lies about its size is refused", async () => {
  // A stored entry's size is on its face: the package is refused before anything is written, and
  // it is let go of at once, so the caller can remove it.
  const judged = stage(zip([file("demo/a.md", "abc", { size: 5 })]));
  await assert.rejects(unpackArchive(path.join(judged.root, "package.zip"), judged.out, LIMITS), UnpackError);
  assert.deepEqual(fs.readdirSync(judged.out), []);
  fs.rmSync(judged.root, { recursive: true });
  assert.equal(fs.existsSync(judged.root), false);
  roots.splice(roots.indexOf(judged.root), 1);

  // A deflated entry's size is only known while it streams, which is after the first write. What
  // was written stays for the caller to remove; the package itself is no longer held open.
  const { root, out } = stage(zip([file("demo/a.md", "a".repeat(500), { method: 8, size: 1 })]));
  await assert.rejects(unpackArchive(path.join(root, "package.zip"), out, LIMITS), UnpackError);
  fs.rmSync(root, { recursive: true });
  assert.equal(fs.existsSync(root), false);
  roots.splice(roots.indexOf(root), 1);
});

test("unpack: entries this host cannot read are refused", async () => {
  await refused([file("demo/a.md", "abc", { flags: 0x1, method: 8 })], /is encrypted/);
  for (const method of [12, 14, 93, 99]) {
    await refused([file("demo/a.md", "abc", { method })], new RegExp(`compression method ${method}`));
  }
  await refused([folder("demo", { data: Buffer.from("not a folder") })], /folder that carries data/);
});

test("unpack: a name that is not UTF-8 text is refused rather than guessed at", async () => {
  // A name in a Chinese encoding, and an overlong encoding of "..": both read as nothing here.
  await refused([file(Buffer.from([0x64, 0x65, 0x6d, 0x6f, 0x2f, 0xd6, 0xd0, 0x2e, 0x74, 0x78, 0x74]), "x")], /not UTF-8 text/);
  await refused([file(Buffer.concat([Buffer.from("demo/"), Buffer.from([0xc0, 0xae, 0xc0, 0xae, 0x2f, 0x61])]), "x")], /not UTF-8 text/);
  await refused([file(Buffer.from([0x64, 0x65, 0x6d, 0x6f, 0x2f, 0xc0, 0xaf, 0x61]), "x")], /not UTF-8 text/);
  await refused([file(`demo/${"a".repeat(2000)}.md`, "x")], /name longer than 1024 bytes/);
  await refused([file("", "x")], /empty name/);
});

test("unpack: nothing already in the folder is replaced", async () => {
  const { root, out } = stage(zip([file("a.md", "new"), file("demo/x.md", "new")]));
  fs.writeFileSync(path.join(out, "a.md"), "keep");
  fs.writeFileSync(path.join(out, "demo"), "keep");
  await assert.rejects(unpackArchive(path.join(root, "package.zip"), out, LIMITS), UnpackError);
  assert.equal(fs.readFileSync(path.join(out, "a.md"), "utf8"), "keep");
  assert.equal(fs.readFileSync(path.join(out, "demo"), "utf8"), "keep");
  assert.deepEqual(fs.readdirSync(out), ["a.md", "demo"]);
});

test("plugins: a package with a link entry is refused whole before anything is installed", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-unpack-home-"));
  roots.push(home);
  const bytes = zip([
    folder("demo"),
    file("demo/plugin.json", '{"name":"demo"}'),
    { name: Buffer.from("demo/link"), data: Buffer.from("../../elsewhere"), mode: LINK },
  ]);
  const archive = { url: "https://catalogue.example.test/demo/1.0.0/plugin.zip", sha256: createHash("sha256").update(bytes).digest("hex"), path: "demo" };
  await assert.rejects(
    previewPlugin(archive.url, { home, archive, download: async () => bytes, revision: () => null }),
    (err: unknown) => err instanceof PluginError && err.status === 400 && /entry 3 \("demo\/link"\) is not a plain file or a folder/.test(err.message),
  );
  assert.equal(fs.existsSync(path.join(home, "plugins")), false);
  assert.deepEqual(fs.readdirSync(home), []);
});

async function unpack(members: Member[], limits: UnpackLimits): Promise<void> {
  const { root, out } = stage(zip(members));
  await unpackArchive(path.join(root, "package.zip"), out, limits);
}
