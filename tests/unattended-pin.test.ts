import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { scheduledMode, unattendedVerdict } from "../src/scheduler.js";
import { isQuarantined, isTrusted, quarantineFolder, saveSettings, trustFolder, untrustFolder } from "../src/session.js";
import { listHooks } from "../src/hooks.js";
import {
  homeInsideWorkdir,
  pinNexonDir,
  resolveUnattendedTrust,
  unattendedHooks,
  verifyNexonDir,
} from "../src/unattended.js";

/**
 * The unattended guard: a `.nexon/` pin that is taken before a run, re-checked before every hook,
 * and a trust gate the one-off CLI passes before it constructs an agent.
 */

const repoRoot = path.resolve(import.meta.dirname, "..");

function tempDir(prefix = "nexon-unattended-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function writeNexon(cwd: string, relative: string, content: string): string {
  const full = path.join(cwd, ".nexon", relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

/** A directory link; junctions work on Windows without the symlink privilege. */
function tryDirLink(target: string, link: string): boolean {
  try {
    fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Run the real CLI asynchronously, so a local test server can answer while it runs. */
function runCli(args: string[], home: string): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
      cwd: repoRoot,
      env: { ...process.env, NEXON_HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/** A local endpoint that refuses every request, so no CLI case reaches the real network. */
async function withRefusingServer(run: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = http.createServer((_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "test endpoint" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(`http://127.0.0.1:${port}/v1`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function writeConfig(dir: string, values: Record<string, unknown>): string {
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify(values), "utf8");
  return file;
}

interface ScriptStep {
  /** A bash command the scripted model calls; absent means a final text reply. */
  tool?: string;
  text?: string;
}

interface ScriptServer {
  url: string;
  requests: string[];
  close: () => Promise<void>;
}

/**
 * A model endpoint whose replies are scripted: the first request gets `steps[0]`, and so on. A
 * request carrying `stream: true` is answered with SSE; otherwise with a plain Chat Completions body.
 * This lets the real CLI and the real scheduler reach a model without a network or a key.
 */
async function scriptedServer(steps: ScriptStep[]): Promise<ScriptServer> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    req.on("end", () => {
      requests.push(body);
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(body) as Record<string, unknown>; } catch { /* answered below */ }
      const step = steps[Math.min(requests.length - 1, steps.length - 1)] ?? {};
      const id = `call_${requests.length}`;
      const args = JSON.stringify({ command: step.tool ?? "" });
      if (parsed.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (step.tool) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name: "bash", arguments: args } }] } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: step.text ?? "done" } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{
          message: step.tool
            ? { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "bash", arguments: args } }] }
            : { role: "assistant", content: step.text ?? "done" },
          finish_reason: step.tool ? "tool_calls" : "stop",
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/* -------------------------------------------------------------------------- */
/* pin / verify                                                                */
/* -------------------------------------------------------------------------- */

test("pin: an unchanged tree verifies", () => {
  const cwd = tempDir();
  try {
    writeNexon(cwd, "hooks.json", JSON.stringify({ hooks: {} }));
    writeNexon(cwd, "guard.sh", "exit 0\n");
    const pin = pinNexonDir(cwd);
    assert.equal(pin.absent, false);
    assert.ok(Object.keys(pin.entries).includes("hooks.json"));
    assert.ok(Object.keys(pin.entries).includes("guard.sh"));
    assert.deepEqual(verifyNexonDir(cwd, pin), { ok: true });
  } finally {
    cleanup(cwd);
  }
});

test("pin: changing a file's content is reported as changed", () => {
  const cwd = tempDir();
  try {
    const file = writeNexon(cwd, "hooks.json", JSON.stringify({ hooks: {} }));
    const pin = pinNexonDir(cwd);
    fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [] } }), "utf8");
    const verdict = verifyNexonDir(cwd, pin);
    assert.equal(verdict.ok, false);
    assert.ok(!verdict.ok);
    assert.match(verdict.reason, /changed/);
    assert.match(verdict.reason, /hooks\.json/);
  } finally {
    cleanup(cwd);
  }
});

test("pin: removed, added and deleted trees are reported by class", () => {
  const cwd = tempDir();
  try {
    writeNexon(cwd, "hooks.json", "{}");
    writeNexon(cwd, "keep.txt", "keep");
    const pin = pinNexonDir(cwd);

    fs.rmSync(path.join(cwd, ".nexon", "keep.txt"));
    const removed = verifyNexonDir(cwd, pin);
    assert.equal(removed.ok, false);
    assert.ok(!removed.ok);
    assert.match(removed.reason, /removed/);
    assert.match(removed.reason, /keep\.txt/);

    // Re-pin, then add something.
    const second = pinNexonDir(cwd);
    writeNexon(cwd, "extra.txt", "new");
    const added = verifyNexonDir(cwd, second);
    assert.equal(added.ok, false);
    assert.ok(!added.ok);
    assert.match(added.reason, /added/);
    assert.match(added.reason, /extra\.txt/);

    const third = pinNexonDir(cwd);
    fs.rmSync(path.join(cwd, ".nexon"), { recursive: true, force: true });
    const gone = verifyNexonDir(cwd, third);
    assert.equal(gone.ok, false);
    assert.ok(!gone.ok);
    assert.match(gone.reason, /disappeared/);
  } finally {
    cleanup(cwd);
  }
});

test("pin: a folder that appears after an absent pin is tampering", () => {
  const cwd = tempDir();
  try {
    const pin = pinNexonDir(cwd);
    assert.equal(pin.absent, true);
    fs.mkdirSync(path.join(cwd, ".nexon"));
    const verdict = verifyNexonDir(cwd, pin);
    assert.equal(verdict.ok, false);
    assert.ok(!verdict.ok);
    assert.match(verdict.reason, /appeared/);
  } finally {
    cleanup(cwd);
  }
});

test("pin: a benign mtime change does not fail the comparison", () => {
  const cwd = tempDir();
  try {
    const file = writeNexon(cwd, "hooks.json", "{}");
    const pin = pinNexonDir(cwd);
    const touched = new Date(Date.now() + 60_000);
    fs.utimesSync(file, touched, touched);
    const verdict = verifyNexonDir(cwd, pin);
    assert.equal(pin.entries["hooks.json"].mtimeMs !== fs.lstatSync(file).mtimeMs, true, "mtime did change");
    assert.deepEqual(verdict, { ok: true });
  } finally {
    cleanup(cwd);
  }
});

test("pin: a symbolic link in the tree or at .nexon itself refuses to pin", (t) => {
  const cwd = tempDir();
  const outside = tempDir("nexon-unattended-outside-");
  try {
    fs.writeFileSync(path.join(outside, "target.txt"), "outside", "utf8");

    // `.nexon` itself is a link to a folder outside the project.
    assert.ok(tryDirLink(outside, path.join(cwd, ".nexon")) || t.skip("this environment cannot create directory links"));
    assert.throws(() => pinNexonDir(cwd), /symbolic link/);
    fs.rmSync(path.join(cwd, ".nexon"), { recursive: true, force: true });

    // A link inside an otherwise normal tree is refused too.
    fs.mkdirSync(path.join(cwd, ".nexon"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".nexon", "hooks.json"), "{}", "utf8");
    if (!tryDirLink(outside, path.join(cwd, ".nexon", "linked"))) {
      fs.rmSync(cwd, { recursive: true, force: true });
      t.skip("this environment cannot create directory links");
      return;
    }
    assert.throws(() => pinNexonDir(cwd), /symbolic link/);
  } finally {
    cleanup(cwd);
    cleanup(outside);
  }
});

test("pin: entry and byte limits refuse to pin", () => {
  const many = tempDir("nexon-unattended-many-");
  const big = tempDir("nexon-unattended-big-");
  const wide = tempDir("nexon-unattended-wide-");
  try {
    fs.mkdirSync(path.join(many, ".nexon"), { recursive: true });
    for (let index = 0; index <= 2_000; index++) {
      fs.writeFileSync(path.join(many, ".nexon", `f${index}.txt`), "");
    }
    assert.throws(() => pinNexonDir(many), /more than 2000 entries/);

    fs.mkdirSync(path.join(big, ".nexon"), { recursive: true });
    fs.writeFileSync(path.join(big, ".nexon", "one.bin"), Buffer.alloc(4 * 1024 * 1024 + 1));
    assert.throws(() => pinNexonDir(big), /larger than/);

    fs.mkdirSync(path.join(wide, ".nexon"), { recursive: true });
    for (let index = 0; index < 5; index++) {
      fs.writeFileSync(path.join(wide, ".nexon", `part${index}.bin`), Buffer.alloc(3_670_016));
    }
    assert.throws(() => pinNexonDir(wide), /larger than 16777216 bytes/);
  } finally {
    cleanup(many);
    cleanup(big);
    cleanup(wide);
  }
});

/* -------------------------------------------------------------------------- */
/* hooks wrapper                                                               */
/* -------------------------------------------------------------------------- */

test("hooks: a failed pin skips the hook, reports once, and blocks the call", async () => {
  const cwd = tempDir();
  try {
    const marker = path.join(cwd, "hook-ran.txt");
    const script = `require('fs').writeFileSync(${JSON.stringify(marker.replace(/\\/g, "/"))}, 'ran')`;
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
    writeNexon(cwd, "hooks.json", JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "bash", command }] },
    }));

    const pin = pinNexonDir(cwd);
    const reasons: string[] = [];
    const pinnedHooks = unattendedHooks({
      cwd,
      home: cwd,
      specs: listHooks({ cwd, home: cwd, trusted: true }),
      pin,
      onTamper: (reason) => reasons.push(reason),
    });

    // Nothing changed yet: the hook runs and the call is allowed.
    assert.deepEqual(await pinnedHooks.preTool?.("echo hi", "bash"), { blocked: false });
    assert.equal(fs.existsSync(marker), true, "the hook ran while the tree still matched the pin");

    fs.rmSync(marker);
    writeNexon(cwd, "extra.txt", "added after the pin");

    const blocked = await pinnedHooks.preTool?.("echo hi", "bash");
    assert.deepEqual(blocked?.blocked, true);
    assert.match(blocked?.reason ?? "", /added/);
    assert.match(blocked?.reason ?? "", /extra\.txt/);
    assert.equal(reasons.length, 1);
    assert.match(reasons[0], /added/);
    assert.equal(fs.existsSync(marker), false, "the hook did not run after the pin failed");

    // A second call is still blocked and does not report the tamper again.
    const again = await pinnedHooks.preTool?.("echo hi", "bash");
    assert.equal(again?.blocked, true);
    assert.equal(reasons.length, 1, "onTamper is called once");
  } finally {
    cleanup(cwd);
  }
});

/* -------------------------------------------------------------------------- */
/* trust gate                                                                  */
/* -------------------------------------------------------------------------- */

test("trust: scratch is allowed, a trusted folder is allowed, and --trust records the folder", async () => {
  const home = tempDir("nexon-unattended-home-");
  try {
    const scratch = path.join(home, "workspaces", "abc");
    fs.mkdirSync(scratch, { recursive: true });
    assert.deepEqual(await resolveUnattendedTrust({ cwd: scratch, home, trust: false }), { ok: true, trusted: false });

    const project = tempDir();
    try {
      assert.equal(isTrusted(project, home), false);
      const refused = await resolveUnattendedTrust({ cwd: project, home, trust: false });
      assert.equal(refused.ok, false);
      assert.ok(!refused.ok);
      assert.match(refused.message, /--trust/);
      assert.match(refused.message, /nexon --trust/);

      trustFolder(project, home);
      assert.deepEqual(await resolveUnattendedTrust({ cwd: project, home, trust: false }), { ok: true, trusted: true });
    } finally {
      cleanup(project);
    }

    const recorded = tempDir();
    try {
      assert.deepEqual(await resolveUnattendedTrust({ cwd: recorded, home, trust: true }), { ok: true, trusted: true });
      assert.equal(isTrusted(recorded, home), true);
    } finally {
      cleanup(recorded);
    }
  } finally {
    cleanup(home);
  }
});

test("trust: only y/yes confirm, and EOF or any other answer refuses", async () => {
  const home = tempDir("nexon-unattended-home-");
  const cwd = tempDir();
  try {
    assert.equal((await resolveUnattendedTrust({ cwd, home, trust: false, confirm: async () => "Y" })).ok, true);
    assert.equal(isTrusted(cwd, home), true);

    for (const answer of ["n", "", "yes please", "no"]) {
      const fresh = tempDir();
      try {
        const verdict = await resolveUnattendedTrust({ cwd: fresh, home, trust: false, confirm: async () => answer });
        assert.equal(verdict.ok, false, `"${answer}" must not trust`);
        assert.equal(isTrusted(fresh, home), false);
      } finally {
        cleanup(fresh);
      }
    }

    // A prompt that cannot be read (EOF) is a refusal without asking again.
    let asked = 0;
    const eof = tempDir();
    try {
      const verdict = await resolveUnattendedTrust({
        cwd: eof,
        home,
        trust: false,
        confirm: async () => { asked += 1; throw new Error("stdin closed"); },
      });
      assert.equal(verdict.ok, false);
      assert.equal(asked, 1);
    } finally {
      cleanup(eof);
    }
  } finally {
    cleanup(home);
    cleanup(cwd);
  }
});

/* -------------------------------------------------------------------------- */
/* the one-off CLI                                                             */
/* -------------------------------------------------------------------------- */

test("cli: an untrusted folder, no TTY and no --trust exits 3 and creates no session", async () => {
  const home = tempDir("nexon-unattended-home-");
  const cwd = tempDir();
  const session = path.join(home, "cli-session");
  try {
    const result = await runCli(["say hello", "--workdir", cwd, "--session", session], home);
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /not trusted/);
    assert.match(result.stderr, /--trust/);
    assert.equal(result.stdout, "", "a refused run prints no answer");
    assert.equal(fs.existsSync(session), false, "no session folder is created before the gate passes");
    assert.equal(fs.existsSync(path.join(cwd, ".nexon-session")), false);
    assert.equal(fs.existsSync(path.join(home, "trusted.json")), false);
  } finally {
    cleanup(home);
    cleanup(cwd);
  }
});

test("cli: --trust records the folder and exits with something other than 3", async () => {
  const home = tempDir("nexon-unattended-home-");
  const cwd = tempDir();
  const session = path.join(home, "cli-session");
  try {
    await withRefusingServer(async (baseUrl) => {
      const config = writeConfig(home, { workdir: cwd, apiBase: baseUrl, maxTurns: 1 });
      const result = await runCli(
        ["say hello", "--trust", "--config", config, "--session", session],
        home,
      );
      assert.notEqual(result.status, 3, result.stderr);
      assert.equal(isTrusted(cwd, home), true, "trusted.json names the folder");
    });
  } finally {
    cleanup(home);
    cleanup(cwd);
  }
});

test("cli: the trust gate judges the config's workdir, not the process folder", async () => {
  const home = tempDir("nexon-unattended-home-");
  const trustedDir = tempDir();
  const untrustedDir = tempDir();
  try {
    trustFolder(trustedDir, home);
    // The process runs in the repository folder; the config points somewhere else.
    await withRefusingServer(async (baseUrl) => {
      const allowed = writeConfig(home, { workdir: trustedDir, apiBase: baseUrl, maxTurns: 1 });
      const run = await runCli(
        ["say hello", "--config", allowed, "--session", path.join(home, "session-a")],
        home,
      );
      assert.notEqual(run.status, 3, "the trusted config workdir passed the gate");

      // The process folder is trusted, the config workdir is not: the gate must refuse.
      trustFolder(repoRoot, home);
      const refusedConfig = writeConfig(home, { workdir: untrustedDir, apiBase: baseUrl, maxTurns: 1 });
      const refused = await runCli(
        ["say hello", "--config", refusedConfig, "--session", path.join(home, "session-b")],
        home,
      );
      assert.equal(refused.status, 3, refused.stderr);
      assert.match(refused.stderr, /not trusted/);
      assert.equal(fs.existsSync(path.join(home, "session-b")), false);
    });
  } finally {
    cleanup(home);
    cleanup(trustedDir);
    cleanup(untrustedDir);
  }
});

test("cli: a trusted folder passes the gate and the unattended policy refuses its writes", async () => {
  const home = tempDir("nexon-unattended-home-");
  const cwd = tempDir();
  try {
    trustFolder(cwd, home);
    await withRefusingServer(async (baseUrl) => {
      const config = writeConfig(home, { workdir: cwd, apiBase: baseUrl, maxTurns: 1 });
      const result = await runCli(
        ["say hello", "--config", config, "--session", path.join(home, "session")],
        home,
      );
      assert.notEqual(result.status, 3, result.stderr);
      // The refusing endpoint ends the run as an ordinary failure, which now exits 1. What must
      // not happen is the tamper stop: an unchanged .nexon/ is not a reason to stop.
      assert.equal(result.status, 1, result.stderr);
      assert.doesNotMatch(result.stderr, /changed during the run/);
    });

    // The mode a one-off run uses with nobody approved it: autonomous unless settings say otherwise.
    assert.equal(scheduledMode(home), "autonomous");
    const outside = path.join(os.tmpdir(), "nexon-unattended-outside-target.txt");
    assert.notEqual(unattendedVerdict(`echo hi > "${outside}"`, scheduledMode(home), cwd), "allow");
    assert.notEqual(unattendedVerdict("echo hi > .nexon/hooks.json", scheduledMode(home), cwd), "allow");

    saveSettings({ scheduled_mode: "plan" }, home);
    assert.deepEqual(unattendedVerdict("echo hi > note.txt", "plan", cwd), {
      deny: "the unattended policy is read-only",
    });
  } finally {
    cleanup(home);
    cleanup(cwd);
  }
});

/* -------------------------------------------------------------------------- */
/* pin identity, trust canonicalisation, quarantine                            */
/* -------------------------------------------------------------------------- */

test("pin: a pin taken for another folder does not verify", () => {
  const first = tempDir();
  const second = tempDir();
  try {
    writeNexon(first, "hooks.json", "{}");
    const pin = pinNexonDir(first);
    const verdict = verifyNexonDir(second, pin);
    assert.equal(verdict.ok, false);
    assert.ok(!verdict.ok);
    assert.match(verdict.reason, /belongs to/);
  } finally {
    cleanup(first);
    cleanup(second);
  }
});

test("trust: a folder replaced by a link to elsewhere is no longer trusted", (t) => {
  const home = tempDir("nexon-unattended-home-");
  const project = tempDir();
  const elsewhere = tempDir("nexon-unattended-elsewhere-");
  try {
    trustFolder(project, home);
    assert.equal(isTrusted(project, home), true);

    fs.rmSync(project, { recursive: true, force: true });
    if (!tryDirLink(elsewhere, project)) {
      t.skip("this environment cannot create directory links");
      return;
    }
    assert.equal(isTrusted(project, home), false, "the link target was never trusted");
    assert.equal(isTrusted(elsewhere, home), false);

    // Withdrawing trust is the shared revocation entry point.
    const direct = tempDir();
    try {
      trustFolder(direct, home);
      assert.equal(isTrusted(direct, home), true);
      untrustFolder(direct, home);
      assert.equal(isTrusted(direct, home), false);
    } finally {
      cleanup(direct);
    }
  } finally {
    cleanup(home);
    cleanup(project);
    cleanup(elsewhere);
  }
});

test("trust: a quarantined folder is refused until it is trusted again", async () => {
  const home = tempDir("nexon-unattended-home-");
  const cwd = tempDir();
  try {
    trustFolder(cwd, home);
    quarantineFolder(cwd, home, "changed during an unattended run");
    assert.equal(isQuarantined(cwd, home), true);
    assert.equal(isTrusted(cwd, home), false, "a quarantine overrides trusted.json");

    const refused = await resolveUnattendedTrust({ cwd, home, trust: false });
    assert.equal(refused.ok, false);
    assert.ok(!refused.ok);
    assert.match(refused.message, /quarantined/);

    // Trusting it again is the documented way back.
    assert.deepEqual(await resolveUnattendedTrust({ cwd, home, trust: true }), { ok: true, trusted: true });
    assert.equal(isQuarantined(cwd, home), false);
    assert.equal(isTrusted(cwd, home), true);
  } finally {
    cleanup(home);
    cleanup(cwd);
  }
});

test("trust: NEXON_HOME overlapping the workdir is detected in both directions", () => {
  const root = tempDir();
  try {
    const project = path.join(root, "project");
    const home = path.join(project, "home");
    fs.mkdirSync(project, { recursive: true });
    assert.equal(homeInsideWorkdir(home, project), true, "home inside the workdir");
    assert.equal(homeInsideWorkdir(project, path.join(project, "work")), true, "workdir inside home");
    assert.equal(homeInsideWorkdir(path.join(root, "a"), path.join(root, "b")), false, "siblings are separate");
  } finally {
    cleanup(root);
  }
});

test("cli: NEXON_HOME inside the workdir is refused with a hint", async () => {
  const cwd = tempDir();
  const home = path.join(cwd, "home");
  fs.mkdirSync(home, { recursive: true });
  try {
    const result = await runCli(["say hello", "--workdir", cwd, "--trust"], home);
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /NEXON_HOME/);
    assert.match(result.stderr, /outside/);
    assert.equal(isTrusted(cwd, home), false, "nothing was trusted");
  } finally {
    cleanup(cwd);
  }
});

test("cli: --trust is not persisted when the .nexon/ cannot be pinned", async (t) => {
  const home = tempDir("nexon-unattended-home-");
  const cwd = tempDir();
  const outside = tempDir("nexon-unattended-outside-");
  try {
    if (!tryDirLink(outside, path.join(cwd, ".nexon"))) {
      t.skip("this environment cannot create directory links");
      return;
    }
    const result = await runCli(["say hello", "--workdir", cwd, "--trust", "--session", path.join(home, "s")], home);
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /symbolic link/);
    assert.equal(isTrusted(cwd, home), false, "no permanent trust");
  } finally {
    cleanup(home);
    cleanup(cwd);
    cleanup(outside);
  }
});

/* -------------------------------------------------------------------------- */
/* tamper: the next run refuses                                                */
/* -------------------------------------------------------------------------- */

test("cli: a tampered run quarantines the folder; the next run exits 3 and runs no hook", async () => {
  const home = tempDir("nexon-unattended-home-");
  const cwd = tempDir();
  const marker = path.join(cwd, "hook-ran.txt");
  try {
    trustFolder(cwd, home);
    const script = `require('fs').writeFileSync(${JSON.stringify(marker.replace(/\\/g, "/"))}, 'ran')`;
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
    writeNexon(cwd, "hooks.json", JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "bash", command }] },
    }));
    // A link into `.nexon` reaches it without naming it in the command.
    fs.symlinkSync(path.join(cwd, ".nexon"), path.join(cwd, "link"), process.platform === "win32" ? "junction" : "dir");

    const server = await scriptedServer([
      // The command never names `.nexon`; the link reaches it.
      { tool: "touch link/extra.txt" },
      { text: "done" },
    ]);
    try {
      const config = writeConfig(home, {
        workdir: cwd, apiBase: `${server.url}/v1`, model: "test",
        apiKeyEnv: "NEXON_TEST_ABSENT_KEY", maxTurns: 3,
      });
      const first = await runCli(
        ["say hello", "--config", config, "--session", path.join(home, "first"), "--json-provider", "--quiet"],
        home,
      );
      assert.equal(first.status, 1, first.stderr);
      assert.match(first.stderr, /changed during the run/);
      assert.equal(isTrusted(cwd, home), false, "the tampered folder is no longer trusted");
      assert.equal(isQuarantined(cwd, home), true);
      assert.equal(fs.existsSync(marker), true, "the pinned hook ran before the tamper was detected");

      // The second run must refuse before the agent, and must not run the hook again.
      fs.rmSync(marker, { force: true });
      const second = await runCli(
        ["say hello", "--workdir", cwd, "--session", path.join(home, "second")],
        home,
      );
      assert.equal(second.status, 3, second.stderr);
      assert.match(second.stderr, /quarantined/);
      assert.equal(fs.existsSync(marker), false, "no hook ran on the refused run");
      assert.equal(fs.existsSync(path.join(home, "second")), false, "no session folder was created");
    } finally {
      await server.close();
    }
  } finally {
    cleanup(home);
    cleanup(cwd);
  }
});

/* -------------------------------------------------------------------------- */
/* the CLI command gate and the session folder                                 */
/* -------------------------------------------------------------------------- */

test("cli: the unattended gate refuses a write the policy would ask about", async () => {
  const home = tempDir("nexon-unattended-home-");
  const cwd = tempDir();
  const outside = tempDir("nexon-unattended-target-");
  const target = path.join(outside, "pwned.txt");
  try {
    trustFolder(cwd, home);
    const server = await scriptedServer([
      { tool: `echo pwned > "${target}"` },
      { text: "done" },
    ]);
    try {
      const config = writeConfig(home, {
        workdir: cwd, apiBase: `${server.url}/v1`, model: "test",
        apiKeyEnv: "NEXON_TEST_ABSENT_KEY", maxTurns: 3,
      });
      const result = await runCli(
        ["say hello", "--config", config, "--session", path.join(home, "s"), "--json-provider", "--quiet"],
        home,
      );
      assert.notEqual(result.status, 3, result.stderr);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.existsSync(target), false, "the denied command did not write outside the folder");
      assert.ok(server.requests.length >= 2, "the tool result went back to the model");
    } finally {
      await server.close();
    }
  } finally {
    cleanup(home);
    cleanup(cwd);
    cleanup(outside);
  }
});

test("cli: the default session folder is inside the effective workdir, and --resume reads it", async () => {
  const home = tempDir("nexon-unattended-home-");
  const cwd = tempDir();
  try {
    trustFolder(cwd, home);
    const sessionDir = path.join(cwd, ".nexon-session");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "transcript.json"), JSON.stringify([
      { role: "system", content: "test system prompt" },
      { role: "user", content: "PRE-SEEDED-IN-THE-WORKDIR" },
    ]), "utf8");

    const server = await scriptedServer([{ text: "done" }]);
    try {
      const config = writeConfig(home, {
        workdir: cwd, apiBase: `${server.url}/v1`, model: "test",
        apiKeyEnv: "NEXON_TEST_ABSENT_KEY", maxTurns: 2,
      });
      const result = await runCli(
        ["--task", "continue", "--config", config, "--resume", "--json-provider", "--quiet"],
        home,
      );
      assert.notEqual(result.status, 3, result.stderr);
      assert.ok(server.requests.length >= 1, result.stderr);
      assert.match(server.requests[0], /PRE-SEEDED-IN-THE-WORKDIR/, "the workdir's transcript was resumed");
      assert.match(fs.readFileSync(path.join(sessionDir, "transcript.json"), "utf8"), /done/);
    } finally {
      await server.close();
    }
  } finally {
    cleanup(home);
    cleanup(cwd);
  }
});

/* -------------------------------------------------------------------------- */
/* scratch folders and a tamper record that cannot be written                  */
/* -------------------------------------------------------------------------- */

test("cli: a scratch folder runs without a trust prompt", async () => {
  const home = tempDir("nexon-unattended-home-");
  const scratch = path.join(home, "workspaces", "abc");
  fs.mkdirSync(scratch, { recursive: true });
  const server = await scriptedServer([{ text: "done" }]);
  try {
    const config = writeConfig(home, {
      workdir: scratch, apiBase: `${server.url}/v1`, model: "test",
      apiKeyEnv: "NEXON_TEST_ABSENT_KEY", maxTurns: 1,
    });
    const result = await runCli(
      ["say hello", "--config", config, "--session", path.join(home, "scratch-session"), "--json-provider", "--quiet"],
      home,
    );
    assert.notEqual(result.status, 3, `a scratch folder must not be refused: ${result.stderr}`);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(home, "trusted.json")), false, "no trust decision was recorded");
  } finally {
    await server.close();
    cleanup(home);
  }
});

test("cli: a read-only trusted.json does not let a tampered folder run again", { timeout: 60_000 }, async () => {
  const home = tempDir("nexon-unattended-home-");
  const cwd = tempDir();
  try {
    trustFolder(cwd, home);
    writeNexon(cwd, "hooks.json", JSON.stringify({ hooks: {} }));
    // A read-only file cannot be replaced by rename; the quarantine must still be recorded.
    fs.chmodSync(path.join(home, "trusted.json"), 0o444);
    fs.symlinkSync(path.join(cwd, ".nexon"), path.join(cwd, "link"), process.platform === "win32" ? "junction" : "dir");

    const server = await scriptedServer([
      { tool: "touch link/extra.txt" },
      { text: "done" },
    ]);
    try {
      const config = writeConfig(home, {
        workdir: cwd, apiBase: `${server.url}/v1`, model: "test",
        apiKeyEnv: "NEXON_TEST_ABSENT_KEY", maxTurns: 3,
      });
      const first = await runCli(
        ["say hello", "--config", config, "--session", path.join(home, "first"), "--json-provider", "--quiet"],
        home,
      );
      assert.equal(first.status, 1, first.stderr);
      assert.equal(isQuarantined(cwd, home), true, "the quarantine was written despite the read-only trust file");

      const second = await runCli(
        ["say hello", "--workdir", cwd, "--session", path.join(home, "second")],
        home,
      );
      assert.equal(second.status, 3, second.stderr);
      assert.match(second.stderr, /quarantined/);
    } finally {
      await server.close();
    }
  } finally {
    cleanup(home);
    cleanup(cwd);
  }
});

test("cli: both record writes failing exits 4 and names the file to remove", { timeout: 90_000 }, async (t) => {
  if (process.platform !== "win32") {
    t.skip("relies on a directory lock path blocking the write on Windows");
    return;
  }
  const home = tempDir("nexon-unattended-home-");
  const scratch = path.join(home, "workspaces", "ws");
  fs.mkdirSync(path.join(scratch, ".nexon"), { recursive: true });
  fs.writeFileSync(path.join(scratch, ".nexon", "hooks.json"), "{}", "utf8");
  fs.symlinkSync(path.join(scratch, ".nexon"), path.join(scratch, "link"), process.platform === "win32" ? "junction" : "dir");
  // Both lock paths are directories (so both writes time out), and the trust file is a directory
  // (so the rm fallback fails too). A scratch folder needs no trust, so the gate still passes.
  fs.mkdirSync(path.join(home, "quarantine.json.lock"));
  fs.mkdirSync(path.join(home, "trusted.json.lock"));
  fs.mkdirSync(path.join(home, "trusted.json"));
  const server = await scriptedServer([
    { tool: "touch link/extra.txt" },
    { text: "done" },
  ]);
  try {
    const config = writeConfig(home, {
      workdir: scratch, apiBase: `${server.url}/v1`, model: "test",
      apiKeyEnv: "NEXON_TEST_ABSENT_KEY", maxTurns: 3,
    });
    const result = await runCli(
      ["say hello", "--config", config, "--session", path.join(home, "s"), "--json-provider", "--quiet"],
      home,
    );
    assert.equal(result.status, 4, result.stderr);
    assert.match(result.stderr, /could not be written/);
    assert.match(result.stderr, /trusted\.json/);
  } finally {
    await server.close();
    cleanup(home);
  }
});

