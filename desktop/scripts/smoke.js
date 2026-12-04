// Load the page in a hidden window, print one JSON line about it, quit. For checking a build.
const { spawn } = require("node:child_process");
const path = require("node:path");

const electron = require("electron");
const shot = process.env.NEXON_DESKTOP_SHOT;
const child = spawn(electron, [path.join(__dirname, "..")], {
  env: { ...process.env, NEXON_DESKTOP_SMOKE: "1", ...(shot ? { NEXON_DESKTOP_SHOT: shot } : {}) },
  stdio: "inherit",
});
child.on("exit", (code) => process.exit(code ?? 1));
