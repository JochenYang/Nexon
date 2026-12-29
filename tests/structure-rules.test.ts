import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const checkStructurePath = path.join(repoRoot, "scripts", "check-structure.mjs");
const checker = await import(pathToFileURL(checkStructurePath).href) as {
  RULES: Array<{ id: string; description: string }>;
  checkStructure: (root?: string, options?: { rules?: string[] }) => Array<{
    ruleId: string;
    file: string;
    line: number;
    column: number;
    message: string;
  }>;
};

interface Case {
  path: string;
  text: string;
}

function makeRoot(cases: Case[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-structure-"));
  for (const { path: rel, text } of cases) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return root;
}

function inspect(ruleId: string, cases: Case[]) {
  const root = makeRoot(cases);
  try {
    return checker.checkStructure(root, { rules: [ruleId] }).map((issue) => ({
      ruleId: issue.ruleId,
      file: issue.file,
      line: issue.line,
    }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const PANEL = "desktop/renderer/src/panels/fixture.tsx";

test("rule list is stable and every rule carries an id and description", () => {
  assert.deepEqual(
    checker.RULES.map((rule) => rule.id),
    [
      "ui/no-native-control",
      "ui/no-hardcoded-color",
      "ui/no-native-tooltip",
      "renderer/no-node-import",
      "renderer/single-fetch",
      "kernel/no-electron",
      "electron/no-unsafe-webpreferences",
      "types/no-explicit-any",
    ],
  );
  assert.ok(checker.RULES.every((rule) => rule.description.length > 0));
});

test("ui/no-native-control flags native controls and accepts beUI components", () => {
  const issues = inspect("ui/no-native-control", [
    {
      path: PANEL,
      text: [
        'export const View = () => (<div><button type="button">x</button><Button variant="ghost">ok</Button><input /></div>);',
      ].join("\n"),
    },
  ]);
  assert.deepEqual(issues.map((issue) => issue.line), [1, 1]);
  assert.ok(issues.every((issue) => issue.ruleId === "ui/no-native-control"));
});

test("ui/no-hardcoded-color flags hex colors in JSX color contexts only", () => {
  const issues = inspect("ui/no-hardcoded-color", [
    {
      path: PANEL,
      text: [
        'const note = "#fff";',
        'export const View = () => (<div className="bg-[#2563eb] text-primary" style={{ color: "#fff" }} data-note="#abc">{note}</div>);',
      ].join("\n"),
    },
  ]);
  assert.deepEqual(issues.map((issue) => issue.line), [2, 2]);
  assert.equal(issues.length, 2);
});

test("ui/no-native-tooltip flags intrinsic title attributes but allows components and iframes", () => {
  const issues = inspect("ui/no-native-tooltip", [
    {
      path: PANEL,
      text: [
        'export const View = () => (',
        '  <div>',
        '    <span title="tip">a</span>',
        '    <span title={label}>b</span>',
        '    <Button title="component prop">c</Button>',
        '    <iframe title="accessible frame" />',
        '  </div>',
        ');',
      ].join("\n"),
    },
  ]);
  assert.deepEqual(issues.map((issue) => issue.line), [3, 4]);
});

test("renderer/no-node-import flags node and electron imports in the renderer", () => {
  const issues = inspect("renderer/no-node-import", [
    {
      path: PANEL,
      text: [
        'import fs from "node:fs";',
        'import path from "path";',
        'import { Button } from "@/components/motion/button";',
        'import { x } from "./local";',
        'const electron = require("electron");',
        "export { fs, path, Button, x, electron };",
      ].join("\n"),
    },
  ]);
  assert.deepEqual(issues.map((issue) => issue.line), [1, 2, 5]);
});

test("renderer/single-fetch allows fetch only inside api.ts", () => {
  const issues = inspect("renderer/single-fetch", [
    {
      path: "desktop/renderer/src/panels/fixture.ts",
      text: 'export const load = () => fetch("/api/state");\nexport const again = () => window.fetch("/api/state");\nexport const viaApi = () => api.state();',
    },
    {
      path: "desktop/renderer/src/api.ts",
      text: 'export const request = () => fetch("/api/state");',
    },
  ]);
  assert.deepEqual(issues.map((issue) => issue.file), [
    "desktop/renderer/src/panels/fixture.ts",
    "desktop/renderer/src/panels/fixture.ts",
  ]);
});

test("kernel/no-electron flags Electron imports in src and ignores Node builtins", () => {
  const issues = inspect("kernel/no-electron", [
    {
      path: "src/fixture.ts",
      text: 'import { ipcMain } from "electron";\nimport fs from "node:fs";\nexport { ipcMain, fs };',
    },
  ]);
  assert.deepEqual(issues.map((issue) => issue.line), [1]);
});

test("electron/no-unsafe-webpreferences flags unsafe Electron flags only", () => {
  const issues = inspect("electron/no-unsafe-webpreferences", [
    {
      path: "desktop/fixture.js",
      text: [
        "module.exports = [",
        "  { webPreferences: { nodeIntegration: true, contextIsolation: false } },",
        "  { webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } },",
        "];",
      ].join("\n"),
    },
  ]);
  assert.deepEqual(issues.map((issue) => issue.line), [2, 2]);
});

test("types/no-explicit-any flags explicit any in kernel and renderer sources", () => {
  const issues = inspect("types/no-explicit-any", [
    {
      path: "src/fixture.ts",
      text: "export const x: any = 1;\nexport const y: unknown = 1;\n",
    },
    {
      path: PANEL,
      text: "export const value = {} as any;\n",
    },
  ]);
  assert.deepEqual(
    issues.map((issue) => issue.file),
    ["desktop/renderer/src/panels/fixture.tsx", "src/fixture.ts"],
  );
});

test("the repository itself passes every structure rule", () => {
  assert.deepEqual(checker.checkStructure(repoRoot), []);
});
