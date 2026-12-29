import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { AutomationManager, automationsFile } from "../src/automations.js";
import { Scheduler, schedulesFile } from "../src/scheduler.js";
import { mutateTeamStore, readTeamStore, teamStorePath } from "../src/team.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("teams.json: a write records schemaVersion and a legacy file migrates with a backup", () => {
  const home = tmp("nexon-team-storage-");
  try {
    const file = teamStorePath(home);
    fs.writeFileSync(file, JSON.stringify({ teams: [], saved_teams: [], reports: [] }), "utf8");
    const read = readTeamStore(home);
    assert.equal(read.error, undefined, "the legacy file is read");
    assert.equal(read.data.teams.length, 0);
    assert.ok(fs.existsSync(`${file}.v0.bak`), "the original bytes are backed up before the migration write");
    mutateTeamStore(home, () => undefined);
    const stored = JSON.parse(fs.readFileSync(file, "utf8")) as { schemaVersion?: number };
    assert.equal(stored.schemaVersion, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("teams.json: a corrupt file is preserved beside the store and refuses overwrites", () => {
  const home = tmp("nexon-team-corrupt-");
  try {
    const file = teamStorePath(home);
    fs.writeFileSync(file, "{ not json", "utf8");
    const read = readTeamStore(home);
    assert.match(read.error ?? "", /not valid JSON/);
    assert.ok(fs.existsSync(`${file}.corrupt.bak`), "the corrupt bytes have a backup");
    assert.match(read.error ?? "", /corrupt\.bak/, "the error names the backup path");
    assert.throws(() => mutateTeamStore(home, () => undefined), /refusing to overwrite/);
    assert.equal(fs.readFileSync(file, "utf8"), "{ not json", "the original file was not overwritten");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("schedules.json: saves use a versioned envelope, legacy arrays migrate, corrupt files are read-only", () => {
  const home = tmp("nexon-scheduler-storage-");
  try {
    const file = schedulesFile(home);
    fs.writeFileSync(file, "[]", "utf8");
    const scheduler = new Scheduler({ home, execute: async () => "" });
    assert.equal(scheduler.loadError, null, "a legacy array is accepted");
    assert.ok(fs.existsSync(`${file}.v0.bak`), "the legacy array was backed up when wrapped");
    const saved = scheduler.save({ prompt: "check the build", everyMinutes: 5 });
    assert.ok(saved.id);
    const stored = JSON.parse(fs.readFileSync(file, "utf8")) as { schemaVersion?: number; value?: unknown[] };
    assert.equal(stored.schemaVersion, 1);
    assert.ok(Array.isArray(stored.value) && stored.value.length === 1);

    const corruptHome = tmp("nexon-scheduler-corrupt-");
    try {
      const corrupt = schedulesFile(corruptHome);
      fs.writeFileSync(corrupt, "{ broken", "utf8");
      const broken = new Scheduler({ home: corruptHome, execute: async () => "" });
      assert.ok(broken.loadError, "the read error is surfaced");
      assert.ok(fs.existsSync(`${corrupt}.corrupt.bak`));
      assert.throws(() => broken.save({ prompt: "x", everyMinutes: 5 }), /read-only/);
      assert.equal(fs.readFileSync(corrupt, "utf8"), "{ broken");
    } finally {
      fs.rmSync(corruptHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("automations.json: saves use a versioned envelope, legacy arrays migrate, corrupt files are read-only", () => {
  const home = tmp("nexon-automation-storage-");
  try {
    const file = automationsFile(home);
    fs.writeFileSync(file, "[]", "utf8");
    const manager = new AutomationManager({ home });
    assert.equal(manager.loadError, null, "a legacy array is accepted");
    assert.ok(fs.existsSync(`${file}.v0.bak`), "the legacy array was backed up when wrapped");
    const saved = manager.save({ name: "check", trigger: "manual", steps: [{ title: "Run", prompt: "check" }] });
    assert.ok(saved.id);
    const stored = JSON.parse(fs.readFileSync(file, "utf8")) as { schemaVersion?: number; value?: unknown[] };
    assert.equal(stored.schemaVersion, 1);
    assert.ok(Array.isArray(stored.value) && stored.value.length === 1);

    const corruptHome = tmp("nexon-automation-corrupt-");
    try {
      const corrupt = automationsFile(corruptHome);
      fs.writeFileSync(corrupt, "{ broken", "utf8");
      const broken = new AutomationManager({ home: corruptHome });
      assert.ok(broken.loadError, "the read error is surfaced");
      assert.ok(fs.existsSync(`${corrupt}.corrupt.bak`), "the corrupt bytes have a backup");
      const input = { name: "x", trigger: "manual" as const, steps: [{ title: "Run", prompt: "check" }] };
      assert.throws(() => broken.save(input), /read-only/);
      assert.throws(() => broken.remove("auto-missing"), /read-only/);
      assert.equal(fs.readFileSync(corrupt, "utf8"), "{ broken", "the original file was not overwritten");
    } finally {
      fs.rmSync(corruptHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
