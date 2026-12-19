import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_PLAN_BODY_BYTES,
  builtinToolDefinitions,
  isBuiltinTool,
  runPresentPlan,
} from "../src/tools/index.js";

test("present_plan is registered as a built-in tool gated with interactive UI sessions", () => {
  assert.equal(isBuiltinTool("present_plan"), true);
  const offNames = builtinToolDefinitions({ renderWidget: false }).map(
    (d) => (d as { function?: { name?: string } }).function?.name,
  );
  const onNames = builtinToolDefinitions({ renderWidget: true }).map(
    (d) => (d as { function?: { name?: string } }).function?.name,
  );
  assert.equal(offNames.includes("present_plan"), false);
  assert.equal(onNames.includes("present_plan"), true);
});

test("runPresentPlan validates inputs and produces a structured payload", () => {
  assert.equal(runPresentPlan({ title: "Plan", body: "x" }, { enabled: false }).ok, false);
  assert.equal(runPresentPlan({ title: "", body: "x" }).ok, false);
  assert.equal(runPresentPlan({ title: "Plan", body: "   " }).ok, false);
  assert.equal(runPresentPlan({ title: "Plan", body: "a".repeat(MAX_PLAN_BODY_BYTES + 10) }).ok, false);

  const ok = runPresentPlan({
    title: "Refactor auth",
    summary: "Keep tokens scoped and add tests.",
    body: "| Step | Area |\n|---|---|\n| 1 | session |",
    steps: ["Update schema", " ", "Add tests"],
    requestApproval: true,
  });
  assert.equal(ok.ok, true);
  assert.ok(ok.plan);
  assert.equal(ok.plan.title, "Refactor auth");
  assert.equal(ok.plan.summary, "Keep tokens scoped and add tests.");
  assert.deepEqual(ok.plan.steps, ["Update schema", "Add tests"]);
  assert.equal(ok.plan.requestApproval, true);
  assert.match(ok.plan.id, /^plan-/);

  const infoOnly = runPresentPlan({
    title: "Summary",
    body: "All checks green.",
    requestApproval: false,
  });
  assert.equal(infoOnly.ok, true);
  assert.equal(infoOnly.plan?.requestApproval, false);
});
