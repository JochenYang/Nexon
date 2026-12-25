import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  approvalGrantsFile, findApprovalGrant, newApprovalGrant, pruneApprovalGrants,
  revokeAllApprovalGrants, revokeApprovalGrant, saveApprovalGrants, storedApprovalGrants,
  upsertApprovalGrant, type ApprovalGrant,
} from "../src/approval-grants.js";

function tmpHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexon-grants-"));
}

function grant(overrides: Partial<ApprovalGrant> = {}): ApprovalGrant {
  return newApprovalGrant({
    tool: "write",
    label: "Write a file — notes.md",
    grantKey: "tool:write:path:d:\\work\\notes.md",
    scope: "always",
    fingerprint: "abcdef0123456789",
    cwd: "D:\\work",
    expiresAt: null,
    ...overrides,
  });
}

test("always grants persist and survive a new read; session grants are not written", () => {
  const home = tmpHome();
  try {
    const always = grant();
    upsertApprovalGrant(home, always);
    upsertApprovalGrant(home, grant({ scope: "session", sessionId: "sess-1", expiresAt: Date.now() + 60_000 }));
    const stored = storedApprovalGrants(home);
    assert.equal(stored.error, null);
    assert.equal(stored.grants.length, 1, "only the always grant is on disk");
    assert.equal(stored.grants[0].id, always.id);
    const raw = fs.readFileSync(approvalGrantsFile(home), "utf8");
    assert.doesNotMatch(raw, /sess-1/, "session grants are memory-only");
    assert.equal(fs.existsSync(approvalGrantsFile(home)), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("revoking one or all grants removes them from disk and the next lookup misses", () => {
  const home = tmpHome();
  try {
    const a = grant();
    const b = grant({ tool: "edit", label: "Edit a file — a.ts", grantKey: "tool:edit:path:d:\\work\\a.ts", fingerprint: "0123456789abcdef" });
    upsertApprovalGrant(home, a);
    upsertApprovalGrant(home, b);
    assert.equal(findApprovalGrant(storedApprovalGrants(home).grants, { grantKey: a.grantKey, cwd: a.cwd })?.id, a.id);
    assert.equal(revokeApprovalGrant(home, a.id), true);
    assert.equal(findApprovalGrant(storedApprovalGrants(home).grants, { grantKey: a.grantKey, cwd: a.cwd }), null);
    assert.equal(findApprovalGrant(storedApprovalGrants(home).grants, { grantKey: b.grantKey, cwd: b.cwd })?.id, b.id);
    assert.equal(revokeAllApprovalGrants(home), 1);
    assert.equal(storedApprovalGrants(home).grants.length, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("expired grants are pruned and never match", () => {
  const now = 1_000_000;
  const expired = grant({ expiresAt: now - 1 });
  const live = grant({ expiresAt: now + 1000 });
  assert.deepEqual(pruneApprovalGrants([expired, live], now).map((row) => row.id), [live.id]);
  assert.equal(findApprovalGrant([expired, live], { grantKey: expired.grantKey, cwd: expired.cwd }, now)?.id, live.id);
});

test("a session grant only matches its own session, and the cwd comparison ignores case on Windows", () => {
  const session = grant({ scope: "session", sessionId: "sess-1", expiresAt: Date.now() + 60_000, fingerprint: "1111222233334444" });
  const match = { grantKey: session.grantKey, cwd: "d:\\WORK" };
  assert.equal(findApprovalGrant([session], { ...match, sessionId: "sess-1" })?.id, session.id);
  assert.equal(findApprovalGrant([session], { ...match, sessionId: "sess-2" }), null);
  assert.equal(findApprovalGrant([session], match), null, "a session grant with no session context does not answer");
});

test("a malformed file fails closed and is reported, not trusted", () => {
  const home = tmpHome();
  try {
    fs.writeFileSync(approvalGrantsFile(home), "{ not json", "utf8");
    const broken = storedApprovalGrants(home);
    assert.equal(broken.grants.length, 0);
    assert.ok(broken.error);
    fs.writeFileSync(approvalGrantsFile(home), JSON.stringify({ version: 1, grants: [{ id: "x", tool: "write" }] }), "utf8");
    const partial = storedApprovalGrants(home);
    assert.equal(partial.grants.length, 0, "a record with missing fields is not loaded");
    assert.equal(partial.error, null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("saving filters session entries and caps the list without dropping the newest", () => {
  const home = tmpHome();
  try {
    const rows = Array.from({ length: 210 }, (_, index) => grant({
      grantKey: `tool:write:path:${index}`,
      label: `Write ${index}`,
      fingerprint: `abcdef0123456${String(index).padStart(3, "0")}`,
    }));
    saveApprovalGrants(home, rows);
    const stored = storedApprovalGrants(home).grants;
    assert.equal(stored.length, 200);
    assert.equal(stored[stored.length - 1].grantKey, "tool:write:path:209");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
