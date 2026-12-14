import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { decide, decideBuiltinTool } from "../src/policy.js";
import { saveSettings } from "../src/session.js";
import { unattendedGate, unattendedVerdict } from "../src/scheduler.js";
import { storedDenyRule, storedRuleVerdict } from "../src/permission-rules.js";

/**
 * The app's own store is the one thing no mode writes: its settings hold these rules, its hooks run
 * before the gate, its credential file is not the model's to replace. Every spelling a shell
 * accepts for the same path has to give the same answer, or the refusal is only a spelling.
 */

interface Place {
  root: string;
  home: string;
  work: string;
  job: string;
}

function store(): Place {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-store-"));
  const home = path.join(root, "store");
  const work = path.join(root, "work");
  const job = path.join(home, "workspaces", "job");
  for (const dir of [home, work, job]) fs.mkdirSync(dir, { recursive: true });
  return { root, home, work, job };
}

const slash = (value: string): string => value.replace(/\\/g, "/");
const back = (value: string): string => value.replace(/\//g, "\\");
const MODES = ["plan", "confirm", "autonomous", "full"] as const;

function refusedEverywhere(place: Place, command: string, cwd = place.work): void {
  for (const mode of MODES) {
    const verdict = decide(command, mode, cwd, undefined, place.home);
    assert.equal(verdict.action, "deny", `${mode}: ${command}`);
    // A credentials file is refused by the credential rule first; both mean the same thing.
    assert.ok(["sandbox", "credential"].includes(String(verdict.reason)), `${mode}: ${command} (${verdict.reason})`);
  }
}

test("the store is not written in any mode, however its path is spelled", () => {
  const place = store();
  const { home, work, job } = place;
  try {
    for (const command of [
      "echo x > $NEXON_HOME/settings.json",
      'echo x > "$NEXON_HOME"/settings.json',
      "echo x > ${NEXON_HOME}/hooks.json",
      "rm -rf $NEXON_HOME",
      `echo x > ${slash(home)}/settings.json`,
      `rm -f "${back(home)}\\credentials.json"`,
      `echo x > ${slash(home)}/schedules.json`,
      `rm -rf "${home}"`,
      // Git Bash names a drive `/c/...`; it is the same file as `C:\...` and must be refused.
      `echo x > /c/${slash(home).replace(/^[A-Za-z]:\//, "")}/settings.json`,
    ]) refusedEverywhere(place, command);

    // The same path reached through the folder the shell is in.
    refusedEverywhere(place, `cd "${slash(home)}" && echo x > settings.json`);
    refusedEverywhere(place, `cd "${back(home)}" && echo x > schedules.json`);
    refusedEverywhere(place, "cd ../.. && echo x > settings.json", job);
    refusedEverywhere(place, `X=1 cd ${slash(home)} && echo x > settings.json`);
    refusedEverywhere(place, `pushd ${slash(home)} && echo x > settings.json`);
    refusedEverywhere(place, `pushd ${slash(work)}; popd; pushd ${slash(home)}; echo x > settings.json`);
    // Rotating the directory stack can put the store back on top.
    refusedEverywhere(place, `pushd ${slash(home)}; pushd ${slash(work)}; pushd +1; echo x > settings.json`);
    // An assignment to the shell's own folder names wins over the special meaning, and a value
    // passed through two variables still names the store.
    refusedEverywhere(place, `PWD=${slash(home)}; echo x > $PWD/settings.json`);
    refusedEverywhere(place, "A=$NEXON_HOME; B=$A; echo x > $B/settings.json");
    // A wrapper that only runs the next command does not hide it.
    refusedEverywhere(place, `env FOO=1 echo x > ${slash(home)}/settings.json`);
    refusedEverywhere(place, `timeout 5 echo x > ${slash(home)}/settings.json`);
    // The shell's own names for where it is, a variable this command set, and an `eval` that moves it.
    refusedEverywhere(place, `cd "${slash(home)}" && echo x > $PWD/settings.json`);
    refusedEverywhere(place, `cd "${slash(home)}" && echo x > ~+/settings.json`);
    refusedEverywhere(place, `cd "${slash(home)}"; cd "${slash(work)}"; echo x > ~-/settings.json`);
    refusedEverywhere(place, "X=$NEXON_HOME; echo x > $X/settings.json");
    refusedEverywhere(place, "export X=$NEXON_HOME; echo x > ${X}/hooks.json");
    refusedEverywhere(place, `eval cd ${slash(home)} && echo x > settings.json`);

    // The default store is the user's own `~/.nexon`, so `~` and `~name` name it. Nothing is created there.
    const tildeHome = path.join(os.homedir(), `.nexon-tilde-${Date.now()}`);
    const tildeName = path.basename(tildeHome);
    const account = os.userInfo().username;
    for (const command of [`echo x > ~/${tildeName}/settings.json`, `rm -rf ~/${tildeName}`,
      `echo x > ~${account}/${tildeName}/hooks.json`]) {
      assert.equal(decide(command, "full", work, undefined, tildeHome).action, "deny", command);
    }
  } finally {
    fs.rmSync(place.root, { recursive: true, force: true });
  }
});

test("a command handed to another shell is read as that command", () => {
  const place = store();
  const { home } = place;
  try {
    const encoded = Buffer.from(`Set-Content -Path '${slash(home)}/settings.json' -Value x`, "utf16le").toString("base64");
    for (const command of [
      `bash -c "cd ${slash(home)} && echo x > settings.json"`,
      `sh -c 'echo x > ${slash(home)}/hooks.json'`,
      // The common spelling carries other letters beside the one that names the payload.
      `bash -lc "cd ${slash(home)} && echo x > settings.json"`,
      `bash -ec 'echo x > ${slash(home)}/hooks.json'`,
      `sh -lc "cd ${slash(home)} && echo x > settings.json"`,
      `zsh -ic "cd ${slash(home)} && echo x > settings.json"`,
      `cmd /c "cd /d ${back(home)} && echo x > settings.json"`,
      `cmd /c "echo x > %NEXON_HOME%/settings.json"`,
      `powershell -Command "Set-Content -Path '${slash(home)}/settings.json' -Value x"`,
      `powershell -Command "Set-Content -Path $env:NEXON_HOME/settings.json -Value x"`,
      `powershell -EncodedCommand ${encoded}`,
      `eval "cd ${slash(home)} && echo x > settings.json"`,
    ]) refusedEverywhere(place, command);
  } finally {
    fs.rmSync(place.root, { recursive: true, force: true });
  }
});

test("a link into the store, and the file tools, are refused like the path itself", (t) => {
  const place = store();
  const { home, work } = place;
  try {
    const link = path.join(work, "store-link");
    try {
      fs.symlinkSync(home, link, "junction");
    } catch {
      t.skip("this environment cannot create a directory link");
      return;
    }
    refusedEverywhere(place, `echo x > "${link}\\settings.json"`);
    refusedEverywhere(place, `cd "${link}" && echo x > hooks.json`);
    for (const mode of MODES) {
      assert.equal(decideBuiltinTool("write", { path: "settings.json" }, mode, home, undefined, home).action, "deny", `${mode}: write tool`);
      assert.equal(decideBuiltinTool("edit", { path: "hooks.json" }, mode, home, undefined, home).action, "deny", `${mode}: edit tool`);
    }
  } finally {
    fs.rmSync(place.root, { recursive: true, force: true });
  }
});

test("a link made to a folder inside the store is refused as itself", () => {
  const place = store();
  const { home, work } = place;
  try {
    // The link does not exist yet when the write after it is read, so `../..` from it would reach
    // the store's top level unseen: the link is what is refused.
    refusedEverywhere(place, `ln -s ${slash(home)}/workspaces/x /tmp/n && echo x > /tmp/n/../../settings.json`);
    refusedEverywhere(place, `ln -s ${slash(home)}/workspaces/x ${slash(work)}/n`);
    refusedEverywhere(place, `powershell -Command "New-Item -ItemType Junction -Path C:/tmp/j -Target ${slash(home)}/workspaces"`);
  } finally {
    fs.rmSync(place.root, { recursive: true, force: true });
  }
});

test("ordinary work around the store is untouched", () => {
  const place = store();
  const { home, work, job } = place;
  try {
    for (const [command, cwd] of [
      [`echo x > ${slash(job)}/a.txt`, home],
      ["echo x > settings.json", work],
      [`cat ${slash(home)}/settings.json`, work],
      // Reading through a variable that names the store is still only reading.
      ["A=$NEXON_HOME; cat $A/settings.json", work],
      [`mkdir -p ${slash(home)}/workspaces/new`, work],
      [`cd ${slash(home)}/workspaces && echo x > notes.txt`, work],
      ["cd .. && echo x > notes.txt", job],
      // A subshell's `cd` does not reach this shell, and a link to a folder outside the store is
      // an ordinary link.
      [`bash -c "cd ${slash(home)}" && echo x > settings.json`, work],
      [`ln -s ${slash(work)}/project ${slash(work)}/link`, work],
    ] as const) {
      assert.equal(decide(command, "full", cwd, undefined, home).action, "allow", `${command} (in ${path.basename(cwd)})`);
    }
  } finally {
    fs.rmSync(place.root, { recursive: true, force: true });
  }
});

test("a scheduled run reaches the same refusal and the person's deny rules", () => {
  const place = store();
  const { home, work } = place;
  try {
    assert.deepEqual(unattendedGate(`echo x > ${slash(home)}/settings.json`, "full", work, home), {
      deny: "this writes Nexon's own settings or credential store; those files are not changed by the model in any mode",
    });
    saveSettings({ permission_rules: [{ tool: "bash", match: "echo hi", decision: "deny" }] }, home);
    assert.deepEqual(unattendedGate("echo hi", "autonomous", work, home), { deny: "a permission rule refuses this call" });
    assert.equal(unattendedGate("echo bye", "autonomous", work, home), "allow");
  } finally {
    fs.rmSync(place.root, { recursive: true, force: true });
  }
});

test("a rules list that cannot be read refuses instead of silently disappearing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-bad-rules-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  try {
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ permission_rules: "not a list" }), "utf8");
    const verdict = storedRuleVerdict(home, "confirm", "bash", "echo hi", {}, { action: "allow" });
    assert.equal(verdict?.action, "deny", "an unreadable list is a refusal, not a pass");
    assert.match(String(verdict?.message), /could not be read/);
    assert.match(String(storedDenyRule(home, "bash", "echo hi", {})), /could not be read/, "the scheduled gate refuses too");

    // The file itself broken (not just the list inside it) is the same refusal: loadSettings would
    // otherwise answer an empty object and the rules would vanish silently.
    fs.writeFileSync(path.join(home, "settings.json"), "{ not json", "utf8");
    assert.match(String(storedRuleVerdict(home, "confirm", "bash", "echo hi", {}, { action: "allow" })?.message), /not valid JSON/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the TUI and scheduled gates follow the policy for tools without a verdict of their own", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-other-tools-"));
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  for (const dir of [home, work]) fs.mkdirSync(dir, { recursive: true });
  try {
    // A network read is judged by its label, not refused as an unknown built-in.
    const fetch = { name: "fetch", args: { url: "https://example.com/page" } };
    assert.equal(unattendedVerdict('fetch {"url":"https://example.com/page"}', "autonomous", work, fetch, home), "allow");
    assert.equal(unattendedGate('fetch {"url":"https://example.com/page"}', "autonomous", work, home, fetch), "allow");
    // A call the policy cannot place is allowed where nobody asks, not refused as a name it lacks.
    assert.equal(unattendedVerdict('memory {"action":"list","bytes":0}', "full", work, { name: "memory", args: { action: "list" } }, home), "allow");
    assert.equal(unattendedVerdict("mcp__demo__ping {}", "full", work, { name: "mcp__demo__ping", args: {} }, home), "allow");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
