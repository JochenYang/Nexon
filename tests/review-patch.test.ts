import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hunkPatch,
  parseFilePatch,
  patchCounts,
  splitPatch,
} from "../desktop/renderer/src/lib/review-patch";

const TWO_FILES = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,5 @@
 const one = 1;
-const two = 2;
+const two = 3;
+const three = 4;
 const end = 5;
@@ -20,3 +21,3 @@ export function later() {
 keep();
-drop();
+drop(1);
diff --git a/notes.txt b/notes.txt
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/notes.txt
@@ -0,0 +1,2 @@
+first line
+second line
`;

test("a patch of two files is split into two files, in order", () => {
  const files = splitPatch(TWO_FILES);
  assert.deepEqual(files.map((file) => file.path), ["src/a.ts", "notes.txt"]);
  assert.equal(files[0].from, "");
  assert.equal(files[1].from, "");
  assert.equal(files[1].binary, false);
});

test("hunks carry their line numbers, their gap and their counts", () => {
  const [first] = splitPatch(TWO_FILES);
  assert.equal(first.hunks.length, 2);
  const [one, two] = first.hunks;
  assert.deepEqual(one.lines.map((line) => line.type), ["ctx", "del", "add", "add", "ctx"]);
  assert.deepEqual(one.lines.map((line) => [line.oldNo, line.newNo]), [
    [1, 1], [2, null], [null, 2], [null, 3], [3, 4],
  ]);
  assert.equal(one.added, 2);
  assert.equal(one.removed, 1);
  assert.equal(one.gapBefore, 0);
  // The second hunk starts at new line 21; the first ended at 1 + 5 = 6.
  assert.equal(two.gapBefore, 15);
  assert.deepEqual(patchCounts(first), { added: 3, removed: 2 });
});

test("a hunk's own patch is the file header and that hunk alone", () => {
  const [first] = splitPatch(TWO_FILES);
  const patch = hunkPatch(first, 1);
  assert.ok(patch.startsWith("diff --git a/src/a.ts b/src/a.ts\n"), "the header comes first");
  assert.ok(patch.includes("@@ -20,3 +21,3 @@"));
  assert.ok(!patch.includes("@@ -1,4 +1,5 @@"), "the other hunk is not in it");
  assert.ok(patch.endsWith("\n"), "git apply wants a trailing newline");
  assert.equal(hunkPatch(first, 9), "");
});

test("a new file keeps its /dev/null side and its added lines", () => {
  const [, notes] = splitPatch(TWO_FILES);
  assert.equal(notes.path, "notes.txt");
  assert.deepEqual(patchCounts(notes), { added: 2, removed: 0 });
  assert.ok(notes.header.includes("new file mode 100644"));
});

test("a removal, a rename and a binary file are read as they are", () => {
  const patch = `diff --git a/gone.txt b/gone.txt
deleted file mode 100644
index 4444444..0000000
--- a/gone.txt
+++ /dev/null
@@ -1,2 +0,0 @@
-was here
-and here
diff --git a/old/name.ts b/new/name.ts
similarity index 90%
rename from old/name.ts
rename to new/name.ts
index 5555555..6666666 100644
--- a/old/name.ts
+++ b/new/name.ts
@@ -1 +1 @@
-old
+new
diff --git a/logo.png b/logo.png
index 7777777..8888888 100644
Binary files a/logo.png and b/logo.png differ
`;
  const files = splitPatch(patch);
  assert.deepEqual(files.map((file) => file.path), ["gone.txt", "new/name.ts", "logo.png"]);
  assert.deepEqual(patchCounts(files[0]), { added: 0, removed: 2 });
  assert.equal(files[1].from, "old/name.ts");
  assert.equal(files[2].binary, true);
  assert.equal(files[2].hunks.length, 0);
});

test("a removed line whose text starts with -- does not open a new file", () => {
  const patch = `diff --git a/a.md b/a.md
--- a/a.md
+++ b/a.md
@@ -1,2 +1,2 @@
--- a heading
+## a heading
`;
  const files = splitPatch(patch);
  assert.equal(files.length, 1);
  assert.deepEqual(files[0].hunks[0].lines.map((line) => line.text), ["-- a heading", "## a heading"]);
});

test("the marker for a missing final newline stays in the hunk and adds no line", () => {
  const patch = `diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1 +1 @@
-old
\\ No newline at end of file
+new
\\ No newline at end of file
`;
  const [file] = splitPatch(patch);
  assert.equal(file.hunks[0].lines.length, 2);
  assert.ok(file.hunks[0].raw.includes("\\ No newline at end of file"));
});

test("an empty patch is a file with nothing to show", () => {
  const file = parseFilePatch("");
  assert.deepEqual(file, { path: "", from: "", header: "", hunks: [], binary: false });
});

test("a hosted per-file patch without a file header parses from its first hunk", () => {
  const patch = "@@ -1,2 +1,3 @@\n context\n+added\n-removed";
  const file = parseFilePatch(patch);
  assert.equal(file.path, "");
  assert.equal(file.header, "");
  assert.equal(file.hunks.length, 1);
  assert.deepEqual(file.hunks[0].lines.map((line) => [line.type, line.text]), [
    ["ctx", "context"],
    ["add", "added"],
    ["del", "removed"],
  ]);
  assert.equal(file.hunks[0].head, "@@ -1,2 +1,3 @@");
});

test("a removed line beginning with -- in a headerless patch stays a diff line", () => {
  const patch = "@@ -1,4 +1,3 @@\n select 1;\n--- old comment\n select 2;\n select 3;\n";
  const file = parseFilePatch(patch);
  assert.equal(file.path, "");
  assert.equal(file.hunks.length, 1);
  assert.deepEqual(file.hunks[0].lines.map((line) => [line.type, line.text]), [
    ["ctx", "select 1;"],
    ["del", "-- old comment"],
    ["ctx", "select 2;"],
    ["ctx", "select 3;"],
  ]);
});

test("a headerless patch ending with a newline does not gain an empty context line", () => {
  const file = parseFilePatch("@@ -1 +1,2 @@\n context\n+added\n");
  assert.equal(file.hunks.length, 1);
  assert.deepEqual(file.hunks[0].lines.map((line) => [line.type, line.text]), [
    ["ctx", "context"],
    ["add", "added"],
  ]);
});
