import test from "node:test";
import assert from "node:assert/strict";
import {
  groupFileApplications,
  computeRelativeFilePath,
  resolvePrimaryOpen,
  FILE_APP_DIRECT_LIMIT,
} from "../desktop/renderer/src/lib/open-file-menu-model.js";

test("groupFileApplications: default first, identity dedup, top 3 direct and disjoint overflow", () => {
  assert.equal(FILE_APP_DIRECT_LIMIT, 3);

  const empty = groupFileApplications([]);
  assert.deepEqual(empty, { direct: [], overflow: [], defaultApp: null });

  const one = groupFileApplications([
    { id: "a", name: "App A", iconDataUrl: null, isDefault: false },
  ]);
  assert.equal(one.direct.length, 1);
  assert.equal(one.overflow.length, 0);
  assert.equal(one.defaultApp, null);

  const three = groupFileApplications([
    { id: "a", name: "A", iconDataUrl: null, isDefault: false },
    { id: "b", name: "B", iconDataUrl: null, isDefault: true },
    { id: "c", name: "C", iconDataUrl: null, isDefault: false },
  ]);
  assert.equal(three.defaultApp?.id, "b");
  assert.deepEqual(three.direct.map((a) => a.id), ["b", "a", "c"]);
  assert.equal(three.overflow.length, 0);

  const many = groupFileApplications([
    { id: "x1", name: "Same Name", iconDataUrl: null, isDefault: false },
    { id: "x2", name: "Same Name", iconDataUrl: null, isDefault: false },
    { id: "d", name: "Default", iconDataUrl: null, isDefault: true },
    { id: "x3", name: "Other", iconDataUrl: null, isDefault: false },
    { id: "d", name: "Default", iconDataUrl: null, isDefault: false },
    { id: "x4", name: "Fourth", iconDataUrl: null, isDefault: false },
  ]);
  assert.deepEqual(many.direct.map((a) => a.id), ["d", "x1", "x2"]);
  assert.deepEqual(many.overflow.map((a) => a.id), ["x3", "x4"], "overflow excludes direct rows and duplicate ids");
  // Same display name with different identities must NOT be merged.
  assert.ok(many.direct.some((a) => a.id === "x1") && many.direct.some((a) => a.id === "x2"));
});

test("computeRelativeFilePath: normalizes separators and refuses paths outside root", () => {
  assert.equal(
    computeRelativeFilePath("D:\\a\\b", "D:\\a\\b\\.devflow\\tmp\\x y.png"),
    ".devflow/tmp/x y.png",
  );
  assert.equal(computeRelativeFilePath("d:/a/b/", "d:\\a\\b\\sub\\file.ts"), "sub/file.ts");
  assert.equal(computeRelativeFilePath("/home/u/proj", "/home/u/proj/src/a.ts"), "src/a.ts");
  assert.equal(computeRelativeFilePath("D:\\a\\b", "D:\\a\\b"), "");
  // Outside cwd must never return a path joined to `../` or an absolute fake.
  assert.equal(computeRelativeFilePath("D:\\a\\b", "D:\\a\\other\\secret.txt"), null);
  assert.equal(computeRelativeFilePath("D:\\a\\b", "D:\\a\\b2\\sibling.txt"), null);
});

test("resolvePrimaryOpen: honours Settings default opener without letting menu picks mutate it", () => {
  const apps = [
    { id: "photos", name: "照片查看器", iconDataUrl: "data:image/png;base64,AAA", isDefault: true },
    { id: "paint", name: "画图", iconDataUrl: null, isDefault: false },
  ];
  // Preference "system" -> open OS default association for this file, show its icon & name in tooltip.
  const sys = resolvePrimaryOpen("system", apps, "C:\\a\\b\\pic.png", null);
  assert.equal(sys.kind, "system");
  assert.equal(sys.iconDataUrl, "data:image/png;base64,AAA");
  assert.equal(sys.appName, "照片查看器");

  // Preference "explorer" -> reveal in file manager.
  const exp = resolvePrimaryOpen("explorer", apps, "C:\\a\\b\\pic.png", null);
  assert.equal(exp.kind, "reveal");

  // Preference "code" (an installed editor) or custom -> open with that editor preference.
  const code = resolvePrimaryOpen("code", apps, "C:\\a\\b\\pic.png", null);
  assert.equal(code.kind, "editor");
  assert.equal(code.editor, "code");

  const custom = resolvePrimaryOpen("custom", apps, "C:\\a\\b\\pic.png", "C:\\Tools\\editor.exe");
  assert.equal(custom.kind, "editor");
  assert.equal(custom.editor, "custom");
});
