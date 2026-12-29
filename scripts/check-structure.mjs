#!/usr/bin/env node
/**
 * Structure rules — the executable skeleton of the codebase.
 *
 * Each rule reads source with the TypeScript parser (never plain text search) and reports an issue
 * with file, position, rule id and the direction to fix it. Rules are grouped by the layer they
 * protect (ui/, renderer/, kernel/, electron/, types/) and only scan the directories listed in
 * their scope, so a rule can be rolled out one layer at a time while keeping its matching logic
 * general.
 *
 * Usage:
 *   node scripts/check-structure.mjs [--list] [--json] [--only id1,id2] [--root dir]
 * Exit codes: 0 clean, 1 issues found, 2 usage error.
 */
import fs from "node:fs";
import path from "node:path";
import { builtinModules, createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const BUILTINS = new Set(builtinModules.map((name) => name.replace(/^node:/, "")));
const NATIVE_CONTROLS = new Set(["button", "input", "select", "textarea", "dialog", "details"]);
const COLOR_ATTRIBUTES = new Set(["className", "class", "classNames", "style"]);
const COLOR_PROPERTIES = new Set(["color", "background", "backgroundColor", "borderColor", "fill", "stroke"]);
const HEX_COLOR = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F])/;
const UNSAFE_WEB_PREFERENCES = new Map([
  ["nodeIntegration", true],
  ["contextIsolation", false],
  ["webSecurity", false],
  ["allowRunningInsecureContent", true],
  ["enableRemoteModule", true],
]);

function scriptKindFor(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function listSourceFiles(dir) {
  const files = [];
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listSourceFiles(full));
    else if (SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) files.push(full);
  }
  return files;
}

function matchesScope(rel, scope) {
  const ext = path.posix.extname(rel);
  if (scope.extensions && !scope.extensions.includes(ext)) return false;
  if (scope.exclude && scope.exclude.some((prefix) => rel === prefix || rel.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`))) {
    return false;
  }
  return scope.dirs.some((dir) => rel === dir || rel.startsWith(`${dir}/`));
}

function positionOf(sourceFile, node) {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return { line: line + 1, column: character + 1 };
}

function tagNameOf(node) {
  const name = node.tagName;
  return ts.isIdentifier(name) ? name.text : "";
}

function isUnsafeInitializer(node, expected) {
  if (!node) return false;
  if (expected === true) return node.kind === ts.SyntaxKind.TrueKeyword;
  return node.kind === ts.SyntaxKind.FalseKeyword;
}

/** Collect every module specifier a file imports, exports from, requires or dynamically imports. */
function importSpecifiers(sourceFile) {
  const found = [];
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && node.moduleSpecifier
      && ts.isStringLiteral(node.moduleSpecifier)
    ) {
      found.push({ specifier: node.moduleSpecifier.text, node: node.moduleSpecifier });
    } else if (
      ts.isImportEqualsDeclaration(node)
      && ts.isExternalModuleReference(node.moduleReference)
      && node.moduleReference.expression
      && ts.isStringLiteral(node.moduleReference.expression)
    ) {
      found.push({ specifier: node.moduleReference.expression.text, node: node.moduleReference.expression });
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if ((isDynamicImport || isRequire) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0])) {
        found.push({ specifier: node.arguments[0].text, node: node.arguments[0] });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function attrNameOf(attribute) {
  return ts.isIdentifier(attribute.name) ? attribute.name.text : "";
}

function isColorContext(node) {
  let current = node.parent;
  for (let depth = 0; current && depth < 8; depth += 1, current = current.parent) {
    if (ts.isJsxAttribute(current)) return COLOR_ATTRIBUTES.has(attrNameOf(current));
    if (ts.isPropertyAssignment(current)) {
      const name = current.name;
      return ts.isIdentifier(name) || ts.isStringLiteral(name) ? COLOR_PROPERTIES.has(name.text) : false;
    }
    if (ts.isStatement(current) || ts.isSourceFile(current)) return false;
  }
  return false;
}

export const RULES = Object.freeze([
  {
    id: "ui/no-native-control",
    description: "Page-layer JSX must use beUI components instead of native interactive controls",
    severity: "error",
    scope: { dirs: ["desktop/renderer/src/panels"], extensions: [".tsx"] },
    check({ sourceFile, report }) {
      const visit = (node) => {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          const tag = tagNameOf(node);
          if (NATIVE_CONTROLS.has(tag)) {
            report(node.tagName, `native <${tag}> control; use the matching beUI component`, "Use Button / Input / Select / Textarea / Dialog from @/components/motion.");
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    },
  },
  {
    id: "ui/no-hardcoded-color",
    description: "Page-layer JSX must use semantic color tokens instead of hex colors",
    severity: "error",
    scope: { dirs: ["desktop/renderer/src/panels"], extensions: [".tsx"] },
    check({ sourceFile, report }) {
      const visit = (node) => {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
          const match = HEX_COLOR.exec(node.text);
          if (match && isColorContext(node)) {
            report(node, `hardcoded color "${match[0]}"; use a semantic token class or variable`, "Use the semantic utilities (bg-primary, text-foreground, border-border…) or a design token.");
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    },
  },
  {
    id: "ui/no-native-tooltip",
    description: "Intrinsic HTML elements must not use the native title attribute as a tooltip",
    severity: "error",
    scope: {
      dirs: ["desktop/renderer/src"],
      extensions: [".tsx"],
      exclude: ["desktop/renderer/src/components/motion", "desktop/renderer/src/components/ui"],
    },
    check({ sourceFile, report }) {
      const visit = (node) => {
        if (ts.isJsxAttribute(node) && attrNameOf(node) === "title" && node.parent && node.parent.parent) {
          const element = node.parent.parent;
          const tag = tagNameOf(element);
          if (tag && /^[a-z]/.test(tag) && tag !== "iframe") {
            report(node.name, `native title attribute on <${tag}>; use the beUI Tooltip`, "Wrap the control in <Tooltip>/<TooltipTrigger> instead of a native title attribute.");
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    },
  },
  {
    id: "renderer/no-node-import",
    description: "Renderer code must not import Node or Electron builtins; go through the preload API bridge",
    severity: "error",
    scope: { dirs: ["desktop/renderer/src"], extensions: [".ts", ".tsx"] },
    check({ sourceFile, report }) {
      for (const { specifier, node } of importSpecifiers(sourceFile)) {
        const isElectron = specifier === "electron" || specifier.startsWith("electron/");
        const isNode = specifier.startsWith("node:") || BUILTINS.has(specifier.split("/")[0]);
        if (isElectron || isNode) {
          report(node, `renderer imports "${specifier}"; use the preload/API bridge`, "Expose the capability through desktop/preload.js instead of importing a Node or Electron module in the renderer.");
        }
      }
    },
  },
  {
    id: "renderer/single-fetch",
    description: "Renderer network calls must go through the shared api bridge (api.ts)",
    severity: "error",
    scope: {
      dirs: ["desktop/renderer/src"],
      extensions: [".ts", ".tsx"],
      exclude: ["desktop/renderer/src/api.ts"],
    },
    check({ sourceFile, report }) {
      const visit = (node) => {
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          const name = ts.isIdentifier(callee)
            ? callee.text
            : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name)
              ? callee.name.text
              : "";
          const receiver = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
            ? callee.expression.text
            : "";
          if (name === "fetch" && (ts.isIdentifier(callee) || receiver === "window" || receiver === "globalThis")) {
            report(callee, "direct fetch call outside the api bridge", "Add the request to desktop/renderer/src/api.ts and call it through api.");
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    },
  },
  {
    id: "kernel/no-electron",
    description: "Kernel code must stay Electron-free",
    severity: "error",
    scope: { dirs: ["src"], extensions: [".ts", ".mts", ".cts"] },
    check({ sourceFile, report }) {
      for (const { specifier, node } of importSpecifiers(sourceFile)) {
        if (specifier === "electron" || specifier.startsWith("electron/")) {
          report(node, "kernel imports Electron; keep Electron inside the desktop shell", "Move the Electron-specific work into desktop/ and call it from the shell, not the kernel.");
        }
      }
    },
  },
  {
    id: "electron/no-unsafe-webpreferences",
    description: "Desktop BrowserWindow/webview preferences must keep the sandbox and isolation on",
    severity: "error",
    scope: { dirs: ["desktop"], extensions: [".js"] },
    check({ sourceFile, report }) {
      const visit = (node) => {
        if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
          const name = node.name.text;
          if (UNSAFE_WEB_PREFERENCES.has(name) && isUnsafeInitializer(node.initializer, UNSAFE_WEB_PREFERENCES.get(name))) {
            report(node.name, `unsafe webPreferences ${name}: ${String(UNSAFE_WEB_PREFERENCES.get(name))}`, `Keep the hardened webPreferences: set ${name} to ${String(!UNSAFE_WEB_PREFERENCES.get(name))}.`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    },
  },
  {
    id: "types/no-explicit-any",
    description: "Source code must not use the explicit any type",
    severity: "error",
    scope: {
      dirs: ["src", "desktop/renderer/src"],
      extensions: [".ts", ".tsx", ".mts"],
    },
    check({ sourceFile, report }) {
      const visit = (node) => {
        if (node.kind === ts.SyntaxKind.AnyKeyword) {
          report(node, "explicit any type", "Use a concrete type, unknown plus narrowing, or a documented boundary interface instead of any.");
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    },
  },
]);

/**
 * Scan the project with every rule (or the selected ones). Returns issues sorted by file position.
 * A file that cannot be read or parsed throws — the gate must never report a pass it did not verify.
 */
export function checkStructure(root = rootDir, options = {}) {
  const selected = options.rules?.length
    ? RULES.filter((rule) => options.rules.includes(rule.id))
    : RULES;
  const issues = [];
  const seen = new Set();

  for (const rule of selected) {
    for (const dir of rule.scope.dirs) {
      for (const file of listSourceFiles(path.join(root, dir))) {
        const rel = path.relative(root, file).split(path.sep).join("/");
        if (!matchesScope(rel, rule.scope)) continue;
        const text = fs.readFileSync(file, "utf8");
        const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindFor(file));
        const report = (node, message, hint) => {
          const { line, column } = positionOf(sourceFile, node);
          const key = `${rule.id}|${rel}|${line}|${column}`;
          if (seen.has(key)) return;
          seen.add(key);
          issues.push({ ruleId: rule.id, file: rel, line, column, message, hint });
        };
        rule.check({ sourceFile, rel, text, report });
      }
    }
  }

  issues.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column || a.ruleId.localeCompare(b.ruleId));
  return issues;
}

function parseArgs(argv) {
  const options = { list: false, json: false, only: [], root: rootDir };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--list") options.list = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--only") {
      const value = argv[++i];
      if (!value) throw new Error("--only requires one or more comma-separated rule ids");
      options.only.push(...value.split(",").map((name) => name.trim()).filter(Boolean));
    } else if (arg === "--root") {
      const value = argv[++i];
      if (!value) throw new Error("--root requires a directory");
      options.root = path.resolve(value);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }

  if (options.list) {
    if (options.json) {
      console.log(JSON.stringify(RULES.map((rule) => ({ id: rule.id, description: rule.description })), null, 2));
    } else {
      for (const rule of RULES) console.log(`${rule.id}\t${rule.description}`);
    }
    return 0;
  }

  const unknown = options.only.filter((id) => !RULES.some((rule) => rule.id === id));
  if (unknown.length > 0) {
    console.error(`Unknown rule${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}. Available: ${RULES.map((rule) => rule.id).join(", ")}`);
    return 2;
  }

  let issues;
  try {
    issues = checkStructure(options.root, { rules: options.only });
  } catch (error) {
    console.error(`structure: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  if (options.json) {
    console.log(JSON.stringify({ ok: issues.length === 0, issues }, null, 2));
  } else if (issues.length === 0) {
    console.log(`PASS  structure rules (${RULES.length} rules, ${options.only.length ? options.only.join(", ") : "all"})`);
  } else {
    for (const issue of issues) {
      const hint = issue.hint ? ` — ${issue.hint}` : "";
      console.error(`${issue.file}:${issue.line}:${issue.column} ${issue.ruleId}: ${issue.message}${hint}`);
    }
    console.error(`FAIL  structure rules: ${issues.length} issue${issues.length === 1 ? "" : "s"}`);
  }
  return issues.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  }
}
