import assert from "node:assert/strict";
import { test } from "node:test";

import { defaultWorkerLabel, roleLabel, teamForSession, workerForSession, workerTitle } from "../desktop/renderer/src/lib/team-ui.js";
import type { TeamView } from "../desktop/renderer/src/api.js";

function team(input: Partial<TeamView> = {}): TeamView {
  return {
    id: "team-1",
    lead_session_id: "lead",
    status: "active",
    default_worker_mode: "inherit",
    created_at: 1,
    updated_at: 1,
    workers: [{
      id: "w1", session_id: "worker-session", role: "reviewer", label: "review", status: "running",
      focused: false, queued_count: 0, model: "m", provider_id: "", effort: "", mode: "confirm",
      cwd: "/tmp", worktree: false, worktree_branch: "", created_at: 1, updated_at: 1,
    }],
    ...input,
  };
}

test("team ui helpers: session membership resolves for lead and worker, not for others", () => {
  const active = team();
  assert.equal(teamForSession([active], "lead")?.id, "team-1");
  assert.equal(teamForSession([active], "worker-session")?.id, "team-1");
  assert.equal(teamForSession([active], "someone-else"), null);
  assert.equal(workerForSession([active], "worker-session")?.worker.label, "review");
  assert.equal(workerForSession([active], "lead"), null);
  assert.equal(teamForSession([{ ...active, status: "completed" }], "lead"), null, "an ended team is not active");
});

test("team ui helpers: worker titles and default labels are readable and unique", () => {
  assert.equal(workerTitle("developer", "developer"), "Worker · developer");
  assert.equal(workerTitle("reviewer", "review"), "Worker · reviewer · review");
  assert.equal(workerTitle("", ""), "Worker · developer");
  assert.equal(defaultWorkerLabel("Reviewer", []), "reviewer");
  assert.equal(defaultWorkerLabel("reviewer", ["reviewer"]), "reviewer-2");
  assert.equal(defaultWorkerLabel("UI Reviewer", ["ui-reviewer"]), "ui-reviewer-2");
  assert.equal(roleLabel("developer", (key) => key), "teamRoleDeveloper");
  assert.equal(roleLabel("custom", (key) => key), "custom");
});
