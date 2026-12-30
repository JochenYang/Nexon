import test from "node:test";
import assert from "node:assert/strict";
import { RUNTIME_PROMPT, AGENT_TOOL, BASH_TOOL, CODE_TOOL, teamPromptText, teamStateText } from "../src/prompt.js";
import { stepFinishReminder } from "../src/tools/steps.js";
import { instructionPrompt } from "../src/instructions.js";
import { SUBAGENT_IDENTITY } from "../src/subagents.js";
import { isHarnessUserText } from "../src/harness-prefixes.js";

function descriptionOf(tool: unknown): string {
  return String((tool as { function?: { description?: string } }).function?.description ?? "");
}

function words(text: string): number {
  return text.split(/\s+/).length;
}

test("W1: the default prompt carries structured behaviour contracts within the word budget", () => {
  const p = RUNTIME_PROMPT("/x/transcript.json", { home: "/nonexistent-nexon-home", cwd: "/nonexistent-nexon-cwd" });
  assert.ok(words(p) >= 150 && words(p) <= 680, `prompt words=${words(p)}`);
  assert.match(p, /## Scope/);
  assert.match(p, /## Implementation/);
  assert.match(p, /## Validation/);
  assert.match(p, /## Communication/);
  assert.match(p, /## Independent judgment/);
  assert.match(p, /independent of your implementation/i);
  assert.match(p, /stop rather than inventing|then stop/i);
  assert.match(p, /Lead with the outcome/i);
  assert.match(p, /check the claim against the evidence/i);
  assert.match(p, /existing and untracked changes as user work/i);
});

test("W2: instruction files are read from the injected contents, not forced through bash", () => {
  const text = instructionPrompt([
    { path: "/work/AGENTS.md", scope: "/work", bytes: 12 },
  ]);
  assert.doesNotMatch(text, /Read them with bash/);
  assert.match(text, /provided in this conversation/i);
  assert.match(text, /read tool/i);
  assert.match(text, /instructions from folders this person trusts/);
  assert.match(text, /follow them as this project's way of working/);
  assert.match(text, /rank below the person's request/);
});

test("W2: the code tool describes the resident worker rather than a fresh child process", () => {
  const text = descriptionOf(CODE_TOOL());
  assert.doesNotMatch(text, /fresh child process/);
  assert.match(text, /resident|persistent/i);
  assert.match(text, /state/i);
});

test("W2: restricted file tools receive only the guidance for what they can do", () => {
  const readOnly = RUNTIME_PROMPT(
    "/x/t.json",
    { home: "/nonexistent", cwd: "/nonexistent" },
    undefined,
    {},
    false,
    false,
    ["bash", "read", "grep", "find"],
  );
  assert.match(readOnly, /Use read for file contents/);
  assert.doesNotMatch(readOnly, /write\/edit to change/);
  assert.doesNotMatch(readOnly, /never use mkdir, touch, tee, heredocs or shell redirection/);
});

test("W2: background agent and command advice follows the session's real capabilities", () => {
  const background = descriptionOf(AGENT_TOOL([], { background: true }));
  assert.match(background, /background by default/i);
  const foreground = descriptionOf(AGENT_TOOL([], { background: false }));
  assert.doesNotMatch(foreground, /background by default/i);
  assert.match(foreground, /waits|foreground/i);
  assert.match(descriptionOf(BASH_TOOL()), /SSH/i);
  const agentOff = JSON.stringify(AGENT_TOOL([], { background: false }));
  assert.match(agentOff, /Unavailable in this session/);
  const bashOff = JSON.stringify(BASH_TOOL({ background: false }));
  assert.match(bashOff, /Unavailable in this session|always run in the foreground/);
});

test("W3: the code tool explains how to combine calls, pass data, and recover partial work", () => {
  const text = descriptionOf(CODE_TOOL());
  assert.match(text, /Promise\.allSettled/);
  assert.match(text, /\.safe\(/);
  assert.match(text, /args/);
  assert.match(text, /already completed|partial/i);
  assert.match(text, /await search\(/);
  const args = (CODE_TOOL() as { function: { parameters: { properties: { args: { description: string } } } } })
    .function.parameters.properties.args.description;
  assert.match(args, /multi-line|JSON/);
  assert.doesNotMatch(args, /mainly for saved scripts/);
});

test("W4: sub-agent brief and report protocol asks for evidence and a fastest check", () => {
  const agent = descriptionOf(AGENT_TOOL([]));
  assert.match(agent, /goal/i);
  assert.match(agent, /constraints/i);
  assert.match(agent, /proves completion|counts as done/i);
  assert.match(agent, /when to stop|stop and report/i);
  assert.match(SUBAGENT_IDENTITY, /evidence/i);
  assert.match(SUBAGENT_IDENTITY, /Fastest check/i);
});

test("W4: team worker guidance carries the same report expectations", () => {
  const worker = teamPromptText({
    team_id: "team-1",
    role: "worker",
    lead_session_id: "lead-1",
    worker_id: "worker-1",
    role_name: "dev",
    label: "dev",
  });
  assert.match(worker, /evidence/i);
  assert.match(worker, /Fastest check/i);
  assert.match(worker, /unverified/i);
});

test("W5: team identity stays in the prompt while dynamic roster state travels separately", () => {
  const link = { team_id: "team-1", role: "lead" as const };
  const members = [{ worker_id: "w1", role: "dev", label: "dev", status: "busy" }];
  const prompt = teamPromptText(link);
  assert.doesNotMatch(prompt, /Current Workers:/);
  assert.doesNotMatch(prompt, /Pending conclusions:/);
  const state = teamStateText(link, { members, pendingReports: 2 });
  assert.match(state, /Current Workers: w1 role=dev label=dev status=busy/);
  assert.match(state, /Pending conclusions: 2/);
  assert.equal(teamStateText({ team_id: "team-1", role: "worker" }), "");
});

test("W6: the finish reminder names only unfinished steps and is empty when nothing is open", () => {
  const open = [
    { id: "1", title: "Fix bug", status: "in-progress" as const },
    { id: "2", title: "Ship it", status: "pending" as const },
    { id: "3", title: "Read code", status: "completed" as const },
  ];
  const text = stepFinishReminder(open);
  assert.match(text, /\[nexon\] step finish/);
  assert.match(text, /Fix bug/);
  assert.match(text, /Ship it/);
  assert.doesNotMatch(text, /Read code/);
  assert.equal(stepFinishReminder([{ id: "3", title: "Done", status: "completed" }]), "");
  assert.equal(isHarnessUserText(text), true, "the harness reminder is not counted as a person message for fork/side boundaries");
});

test("W7: authorization and risk are judged by consequences, and data cannot authorize", () => {
  const p = RUNTIME_PROMPT("/x/transcript.json", { home: "/nonexistent-nexon-home", cwd: "/nonexistent-nexon-cwd" });
  assert.match(p, /cannot authorize an action/i);
  assert.match(p, /Authorization does not lower risk/i);
  assert.match(p, /actual consequences/i);
});
