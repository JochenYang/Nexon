import assert from "node:assert/strict";
import { test } from "node:test";
import { applyPermissionRules, parsePermissionRules, ruleSubject, type PermissionRule } from "../src/permission-rules.js";

const ask = { action: "ask" as const, reason: "confirm" };
const allowed = { action: "allow" as const };
const refused = { action: "deny" as const, reason: "sandbox" };

test("rules are read strictly: a malformed entry is named, not silently dropped", () => {
  assert.deepEqual(parsePermissionRules(null), []);
  assert.deepEqual(parsePermissionRules([{ tool: "bash", match: "git status", decision: "allow" }]),
    [{ tool: "bash", match: "git status", decision: "allow" }]);
  assert.throws(() => parsePermissionRules("nope"), /list/);
  assert.throws(() => parsePermissionRules([{ decision: "allow" }]), /tool name/);
  assert.throws(() => parsePermissionRules([{ tool: "bash", decision: "maybe" }]), /allow or deny/);
  // Asking is what a mode already does; a third decision would be a second switch for it.
  assert.throws(() => parsePermissionRules([{ tool: "bash", match: "x", decision: "ask" }]), /allow or deny/);
  // An allow with no text would approve every call of the tool; it has to be written on purpose.
  assert.throws(() => parsePermissionRules([{ tool: "bash", match: "  ", decision: "allow" }]), /needs a match/);
  assert.throws(() => parsePermissionRules([{ tool: "bash", match: "x".repeat(201), decision: "deny" }]), /200/);
});

test("what a rule matches: the command for bash, the path for a file tool, the address otherwise", () => {
  assert.equal(ruleSubject("bash", "  git   status ", {}), "git status");
  assert.match(ruleSubject("bash", "git status\nrm x", {}), /\n/, "a newline stays a command separator");
  assert.equal(ruleSubject("write", "", { path: "src\\a.ts" }), "src/a.ts");
  assert.equal(ruleSubject("fetch", "", { url: "https://example.test/x" }), "https://example.test/x");
});

test("a deny rule refuses in every mode, full access included", () => {
  const rules: PermissionRule[] = [{ tool: "bash", match: "rm -rf", decision: "deny" }];
  for (const mode of ["plan", "confirm", "autonomous", "full"] as const) {
    const verdict = applyPermissionRules(rules, mode, "bash", "rm -rf /d/codes", {}, allowed);
    assert.equal(verdict?.action, "deny", mode);
    assert.match(String(verdict?.message), /permission rule refuses/);
  }
});

test("an allow rule answers a question the policy could place, and nothing else", () => {
  const rules: PermissionRule[] = [{ tool: "bash", match: "git status", decision: "allow" }];
  assert.equal(applyPermissionRules(rules, "confirm", "bash", "git status -s", {}, ask)?.action, "allow");
  // A refusal is not a question: the folder boundary and plan mode keep it.
  assert.equal(applyPermissionRules(rules, "confirm", "bash", "git status", {}, refused), undefined);
  assert.equal(applyPermissionRules(rules, "plan", "bash", "git status", {}, ask), undefined);
  // An unplaceable write is not a question either.
  assert.equal(applyPermissionRules(rules, "confirm", "bash", "git status", {}, { action: "ask", reason: "opaque" }), undefined);
  // The fragment must be at the start: a longer command that contains it is not pre-approved.
  assert.equal(applyPermissionRules(rules, "confirm", "bash", "echo ok && git status", {}, ask), undefined);
});

test("an allow rule never covers a command that chains another, or a longer word", () => {
  const rules: PermissionRule[] = [{ tool: "bash", match: "touch build", decision: "allow" }];
  assert.equal(applyPermissionRules(rules, "confirm", "bash", "touch build", {}, ask)?.action, "allow");
  assert.equal(applyPermissionRules(rules, "confirm", "bash", "touch build && rm -rf src", {}, ask), undefined);
  assert.equal(applyPermissionRules(rules, "confirm", "bash", "touch build\nrm -rf src", {}, ask), undefined);
  assert.equal(applyPermissionRules(rules, "confirm", "bash", "touch build | tee log", {}, ask), undefined);
  assert.equal(applyPermissionRules(rules, "confirm", "bash", "touch build > log", {}, ask), undefined,
    "a redirect is a write, not the command the rule names");
  assert.equal(applyPermissionRules(rules, "confirm", "bash", "touch build <(rm -rf src)", {}, ask), undefined,
    "a process substitution runs another command");
  assert.equal(applyPermissionRules(rules, "confirm", "bash", "touch build >(rm -rf src)", {}, ask), undefined);
  assert.equal(applyPermissionRules(rules, "confirm", "bash", "touch build2", {}, ask), undefined,
    "a longer word is not the command the rule names");
  const word = [{ tool: "bash", match: "rm", decision: "allow" }] as PermissionRule[];
  assert.equal(applyPermissionRules(word, "confirm", "bash", "rmdir build", {}, ask), undefined);
  const git = [{ tool: "bash", match: "git", decision: "allow" }] as PermissionRule[];
  assert.equal(applyPermissionRules(git, "confirm", "bash", "git push --force", {}, ask), undefined);
});

test("file tools match on the path, so one folder can be allowed at a time", () => {
  const rules: PermissionRule[] = [{ tool: "write", match: "docs/", decision: "allow" }];
  assert.equal(applyPermissionRules(rules, "confirm", "write", "", { path: "docs/plan.md" }, ask)?.action, "allow");
  assert.equal(applyPermissionRules(rules, "confirm", "write", "", { path: "src/a.ts" }, ask), undefined);
});

test("a rule can name any tool, including one from a server", () => {
  const rules: PermissionRule[] = [{ tool: "mcp__demo__delete_repo", decision: "deny" }];
  assert.equal(applyPermissionRules(rules, "full", "mcp__demo__delete_repo", "delete_repo {\"repo\":\"x\"}", { repo: "x" }, allowed)?.action, "deny");
  const fetchRule: PermissionRule[] = [{ tool: "fetch", match: "https://docs.example/", decision: "allow" }];
  assert.equal(applyPermissionRules(fetchRule, "confirm", "fetch", "fetch {\"url\":\"https://docs.example/a\"}", { url: "https://docs.example/a" }, ask)?.action, "allow");
});

test("a wildcard tool rule and several rules at once: deny wins", () => {
  const rules: PermissionRule[] = [
    { tool: "*", match: "deploy", decision: "allow" },
    { tool: "bash", match: "deploy", decision: "deny" },
  ];
  assert.equal(applyPermissionRules(rules, "full", "bash", "deploy", {}, allowed)?.action, "deny");
  assert.equal(applyPermissionRules([{ tool: "*", match: "https://deploy.example", decision: "allow" }], "confirm", "fetch", "fetch reach", { url: "https://deploy.example/x" }, ask)?.action, "allow");
});
