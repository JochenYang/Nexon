import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { describeSshAlias, describeSshAliases, isSshAliasName, listSshAliases, sshConfigPath } from "../src/ssh-config.js";

/**
 * The aliases of a person's `~/.ssh/config`, as OpenSSH would let them connect. Only `Host`,
 * `Match` and `Include` are read here; what an alias resolves to is asked from `ssh -G`.
 */

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-ssh-config-"));
}

const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
};

function hasSsh(): boolean {
  try {
    execFileSync("ssh", ["-V"], { stdio: "ignore", windowsHide: true, timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

test("aliases come from Host blocks: wildcards and negations are not names, a Match block names none", () => {
  const root = tmp();
  const config = path.join(root, "config");
  try {
    write(config, [
      "# a comment line",
      "Host laptop lab \"quoted host\"",
      "  HostName 10.0.0.5",
      "  User alice",
      "  Port 2222",
      "",
      "Match host backup",
      "  User bob",
      "",
      "Host *",
      "  ServerAliveInterval 60",
      "",
      "Host !skipme",
      "  ForwardAgent yes",
      "",
      "Host laptop",
      "  Port 22",
    ].join("\n"));
    assert.deepEqual(listSshAliases({ configPath: config }).map((row) => row.alias), ["laptop", "lab", "quoted host"],
      "a repeated alias is listed once, at its first block");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Include opens other files, in order, following ~ and a path beside the including file", () => {
  const root = tmp();
  const config = path.join(root, "config");
  try {
    write(config, "Host first\nInclude conf.d/*.conf\nInclude missing.conf\n");
    write(path.join(root, "conf.d", "a.conf"), "Host from-a\n");
    write(path.join(root, "conf.d", "b.conf"), "Host from-b\nInclude ../more.conf\n");
    write(path.join(root, "more.conf"), "Host deepest\n");
    assert.deepEqual(listSshAliases({ configPath: config }).map((row) => row.alias), ["first", "from-a", "from-b", "deepest"]);
    assert.equal(listSshAliases({ configPath: config })[2]?.source, path.join(root, "conf.d", "b.conf"),
      "the source is the file that declared the alias");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a config that includes itself is followed a bounded way and ends", () => {
  const root = tmp();
  const config = path.join(root, "config");
  try {
    write(config, "Host loop\nInclude config\n");
    assert.deepEqual(listSshAliases({ configPath: config }).map((row) => row.alias), ["loop"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an Include inside a Match block is conditional and is not opened for the list", () => {
  const root = tmp();
  const config = path.join(root, "config");
  try {
    write(config, "Match host x\n  Include extra.conf\nHost plain\n");
    write(path.join(root, "extra.conf"), "Host conditional\n");
    assert.deepEqual(listSshAliases({ configPath: config }).map((row) => row.alias), ["plain"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a missing config lists nothing, and the default path is the one OpenSSH reads", () => {
  const root = tmp();
  try {
    assert.deepEqual(listSshAliases({ configPath: path.join(root, "none") }), []);
    assert.equal(sshConfigPath(), path.join(os.homedir(), ".ssh", "config"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("only a name ssh would accept as a destination is asked about", () => {
  for (const name of ["laptop", "web-1", "host.example", "a_b"]) assert.equal(isSshAliasName(name), true, name);
  // An option, a path and a shell character are not aliases: they would be read as something else.
  for (const name of ["-oProxyCommand=evil", "../x", "a b", "", "host;rm", "-"]) assert.equal(isSshAliasName(name), false, name);
});

test("what an alias resolves to is asked from ssh -G, which contacts nothing", { skip: !hasSsh() }, async () => {
  const root = tmp();
  const config = path.join(root, "config");
  try {
    write(config, "Host probe\n  HostName example.test\n  Port 2222\n  User alice\n");
    const target = await describeSshAlias("probe", { configPath: config });
    assert.deepEqual(target, { alias: "probe", host: "example.test", port: 2222, user: "alice" });
    // A name with no block resolves to itself on the default port, as `ssh` would read it.
    const bare = await describeSshAlias("undefined-probe-host", { configPath: config });
    assert.equal(bare?.host, "undefined-probe-host");
    assert.equal(bare?.port, 22);
    // A name that is not an alias is refused before any process starts.
    assert.equal(await describeSshAlias("-oProxyCommand=evil", { configPath: config }), null);
    // The whole list is resolved, each with its own answer.
    const all = await describeSshAliases([{ alias: "probe", source: config }, { alias: "undefined-probe-host", source: config }], { configPath: config });
    assert.equal(all.length, 2);
    assert.equal(all[0]?.target?.host, "example.test");
    assert.equal(all[1]?.target?.port, 22);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an ssh that does not exist or does not answer is a null answer, never a hang", async () => {
  const root = tmp();
  try {
    assert.equal(await describeSshAlias("probe", { sshPath: path.join(root, "no-such-ssh") }), null);
    if (!hasSsh()) return;
    // A port of 99999 is refused by ssh itself; the answer is null rather than a half-read target.
    const config = path.join(root, "config");
    write(config, "Host bad\n  Port not-a-port\n");
    assert.equal(await describeSshAlias("bad", { configPath: config, timeoutMs: 5_000 }), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
