/**
 * Test process isolation, loaded through `--import` by the npm test scripts.
 *
 * - `NEXON_HOME` points at a fresh temporary directory, removed when the process exits, so tests
 *   never read or write the real `~/.nexon`.
 * - Proxy environment variables are cleared so local loopback stubs cannot be routed through a
 *   caller's proxy.
 * - Git global/system configuration and location overrides are isolated with an empty config file
 *   and `GIT_CONFIG_NOSYSTEM=1`.
 * - Non-loopback network access is blocked by the offline guard, except for the real-model
 *   integration test file (and runs that set `NEXON_TEST_ALLOW_NETWORK=1`).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { installNetworkGuard } from "./network-guard.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-test-home-"));
process.env.NEXON_HOME = home;
// A profile set in the developer's shell must not move every test's state into a nested folder.
delete process.env.NEXON_PROFILE;

const gitConfig = path.join(home, "gitconfig");
fs.writeFileSync(gitConfig, "", { mode: 0o600 });

const PROXY_VARIABLES = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "NODE_USE_ENV_PROXY",
];
for (const key of PROXY_VARIABLES) delete process.env[key];

const GIT_OVERRIDES = [
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
];
for (const key of GIT_OVERRIDES) delete process.env[key];
for (const key of Object.keys(process.env)) {
  if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)) delete process.env[key];
}
process.env.GIT_CONFIG_GLOBAL = gitConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";

const integrationFile = process.argv.some((arg) => /(?:^|[\\/])integration\.test\.ts$/.test(arg));
if (process.env.NEXON_TEST_ALLOW_NETWORK !== "1" && !integrationFile) {
  installNetworkGuard();
}

let cleaned = false;
function cleanup(): void {
  if (cleaned) return;
  cleaned = true;
  try {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Best effort on exit; the OS temp folder is the backstop.
  }
}

process.once("exit", cleanup);
