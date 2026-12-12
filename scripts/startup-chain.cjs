// The desktop files the shell loads to come up. Electron loads `main.js`, which runs `app-main.js`
// through the V8 code cache (a file path, not a require), and from there every relative require is
// followed; a few files are loaded by path instead of by require, and are named below. The
// packaging test checks this chain against the packaging list before a build, and the release check
// checks it against the packed asar after one: a file missing from the list fails the packaged app
// on its first load, while development (which reads the folder as it is) and every other test keep
// passing.
const fs = require("node:fs");
const path = require("node:path");

/** Loaded by path, not by require: the preloads, the notification window's page and its script, the icon. */
const LOADED_BY_PATH = [
  "desktop/preload.js",
  "desktop/notice-preload.js",
  "desktop/notice.html",
  "desktop/notice-sound.js",
  "desktop/build/icon.png",
];

/** `root` is the repository root; the returned paths are relative to it with forward slashes. */
function startupChain(root) {
  const files = [];
  const seen = new Set();
  const add = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    files.push(file);
  };
  const visit = (file) => {
    add(file);
    const source = fs.readFileSync(path.join(root, file), "utf8");
    for (const match of source.matchAll(/require\(\s*["']\.\/([^"']+)["']\s*\)/g)) {
      const target = `desktop/${match[1].endsWith(".js") ? match[1] : `${match[1]}.js`}`;
      // The scripted walks under `scripts/` run only when a development switch asks for them.
      if (target.startsWith("desktop/scripts/")) continue;
      visit(target);
    }
  };
  visit("desktop/main.js");
  visit("desktop/app-main.js");
  for (const file of LOADED_BY_PATH) add(file);
  return files;
}

module.exports = { startupChain };
