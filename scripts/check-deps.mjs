#!/usr/bin/env node
/**
 * Dependency gates used by scripts/run-gates.mjs.
 *
 * - `checkDependencyDeclarations(root)`: every bare package specifier imported by `src/` must be
 *   declared in the root package.json. Built-ins, relative paths and package-internal `#` imports
 *   are ignored. Runtime imports need a runtime dependency field; type-only imports may come from
 *   devDependencies.
 * - `checkDependencyPins(root)`: dependency specifiers must name an explicit x.y.z version. The
 *   repository currently writes caret ranges, so exact, caret and tilde forms are accepted; floating
 *   tags (`*`, `latest`, `1.x`), inequalities, URLs, git/file/workspace aliases are rejected.
 */
import fs from "node:fs";
import path from "node:path";
import { builtinModules, createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
const RUNTIME_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];
const ALL_DECLARATION_FIELDS = [...RUNTIME_FIELDS, "devDependencies"];
const VERSION_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"];

const BUILTINS = new Set(builtinModules.map((name) => name.replace(/^node:/, "")));
const PINNED_VERSION = /^(?:\^|~)?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function readPackageJson(root) {
  return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
}

function listSourceFiles(dir) {
  const files = [];
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listSourceFiles(full));
    } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      files.push(full);
    }
  }
  return files;
}

function scriptKindFor(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function isIgnoredSpecifier(specifier) {
  if (!specifier) return true;
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("#")) return true;
  if (specifier.startsWith("node:")) return true;
  if (BUILTINS.has(specifier)) return true;
  if (!specifier.startsWith("@") && BUILTINS.has(specifier.split("/")[0])) return true;
  return false;
}

function packageNameOf(specifier) {
  if (!specifier.startsWith("@")) return specifier.split("/")[0];
  const parts = specifier.split("/");
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
}

/**
 * Collects static and dynamic import specifiers from one source file with the TypeScript parser,
 * so comments, strings and type-only syntax are not confused with real imports.
 */
export function collectSourceImports(file, text) {
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindFor(file));
  const imports = [];
  const record = (specifier, typeOnly, node) => {
    if (typeof specifier !== "string" || isIgnoredSpecifier(specifier)) return;
    imports.push({
      specifier,
      typeOnly,
      line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
    });
  };

  const visit = (node) => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      let typeOnly = false;
      if (clause) {
        if (clause.isTypeOnly) {
          typeOnly = true;
        } else if (
          clause.name === undefined
          && clause.namedBindings
          && ts.isNamedImports(clause.namedBindings)
          && clause.namedBindings.elements.length > 0
          && clause.namedBindings.elements.every((element) => element.isTypeOnly)
        ) {
          typeOnly = true;
        }
      }
      record(node.moduleSpecifier.text, typeOnly, node);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      let typeOnly = node.isTypeOnly;
      if (
        !typeOnly
        && node.exportClause
        && ts.isNamedExports(node.exportClause)
        && node.exportClause.elements.length > 0
        && node.exportClause.elements.every((element) => element.isTypeOnly)
      ) {
        typeOnly = true;
      }
      record(node.moduleSpecifier.text, typeOnly, node);
    } else if (
      ts.isImportEqualsDeclaration(node)
      && ts.isExternalModuleReference(node.moduleReference)
      && node.moduleReference.expression
      && ts.isStringLiteral(node.moduleReference.expression)
    ) {
      record(node.moduleReference.expression.text, Boolean(node.isTypeOnly), node);
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if (
        (isDynamicImport || isRequire)
        && node.arguments.length >= 1
        && ts.isStringLiteralLike(node.arguments[0])
      ) {
        record(node.arguments[0].text, false, node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return imports;
}

export function checkDependencyDeclarations(root = rootDir) {
  const pkg = readPackageJson(root);
  const runtime = new Set();
  const all = new Set();
  for (const field of RUNTIME_FIELDS) {
    for (const name of Object.keys(pkg[field] ?? {})) runtime.add(name);
  }
  for (const field of ALL_DECLARATION_FIELDS) {
    for (const name of Object.keys(pkg[field] ?? {})) all.add(name);
  }

  const issues = [];
  for (const file of listSourceFiles(path.join(root, "src"))) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    const text = fs.readFileSync(file, "utf8");
    for (const entry of collectSourceImports(file, text)) {
      const name = packageNameOf(entry.specifier);
      const declared = entry.typeOnly ? all.has(name) : runtime.has(name);
      if (!declared) {
        const kind = entry.typeOnly ? "type-only" : "runtime";
        const fields = entry.typeOnly ? "dependencies or devDependencies" : "dependencies";
        issues.push(
          `${rel}:${entry.line} imports "${entry.specifier}" (${kind}) but package "${name}" is not declared in package.json ${fields}`,
        );
      }
    }
  }
  return issues;
}

export function isPinnedSpecifier(specifier) {
  return typeof specifier === "string" && PINNED_VERSION.test(specifier.trim());
}

export function checkDependencyPins(root = rootDir) {
  const pkg = readPackageJson(root);
  const issues = [];
  for (const field of VERSION_FIELDS) {
    const deps = pkg[field];
    if (!deps || typeof deps !== "object") continue;
    for (const [name, specifier] of Object.entries(deps)) {
      if (!isPinnedSpecifier(specifier)) {
        issues.push(
          `package.json ${field}.${name} uses "${String(specifier)}"; expected an explicit x.y.z version with optional ^ or ~`,
        );
      }
    }
  }
  return issues;
}

function main() {
  const issues = [...checkDependencyDeclarations(rootDir), ...checkDependencyPins(rootDir)];
  if (issues.length > 0) {
    for (const issue of issues) console.error(`FAIL  ${issue}`);
    process.exitCode = 1;
    return;
  }
  console.log("PASS  source imports are declared and dependency versions are explicit");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
