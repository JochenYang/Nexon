import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BUILTIN_COMMANDS,
  expandCommand,
  expandCommandTemplate,
  expandTemplate,
  parseCommandArguments,
} from "../src/commands.js";

test("command arguments: shell-like quotes and escapes split into tokens", () => {
  const quoted = parseCommandArguments('  "API 兼容性"   a  b  ');
  assert.equal(quoted.raw, '"API 兼容性"   a  b');
  assert.deepEqual(quoted.args, ["API 兼容性", "a", "b"]);
  assert.equal(quoted.error, undefined);

  const mixed = parseCommandArguments(String.raw`'a b' "c \"d\"" e\ f`);
  assert.deepEqual(mixed.args, ["a b", 'c "d"', "e f"]);
  assert.equal(mixed.error, undefined);

  const adjacent = parseCommandArguments(String.raw`foo"bar baz"`);
  assert.deepEqual(adjacent.args, ["foobar baz"]);
  assert.deepEqual(parseCommandArguments('""').args, [""]);
  assert.deepEqual(parseCommandArguments("''").args, [""]);
  assert.deepEqual(parseCommandArguments("").args, []);
});

test("command arguments: unclosed quotes report an error and keep a safe split", () => {
  const double = parseCommandArguments('"oops');
  assert.match(double.error ?? "", /unterminated double quote/);
  assert.deepEqual(double.args, ["oops"]);

  const single = parseCommandArguments("'oops");
  assert.match(single.error ?? "", /unterminated single quote/);
  assert.deepEqual(single.args, ["oops"]);
});

test("template expansion: $1/$@/$ARGUMENTS keep quoted arguments intact", () => {
  const body = "$1|$2|$@|$ARGUMENTS";
  assert.equal(
    expandCommand({ body }, '"API 兼容性" a b'),
    'API 兼容性|a|API 兼容性 a b|"API 兼容性" a b',
  );
  assert.equal(expandCommand({ body }, "one two"), "one|two|one two|one two");
  assert.equal(expandCommand({ body }, ""), "|||");
});

test("template expansion: defaults and slices", () => {
  const body = "${1:-默认}|${4:-默认}|${@:-默认}|${@:2}|${@:2:1}|${@:2:0}|${@:-}";
  assert.equal(
    expandCommand({ body }, '"API 兼容性" a b'),
    "API 兼容性|默认|API 兼容性 a b|a b|a||API 兼容性 a b",
  );
  assert.equal(
    expandCommand({ body: "${1:-默认}|${@:-默认}" }, ""),
    "默认|默认",
  );
  // ${@:N:L} with a length past the end stops at the end.
  assert.equal(expandCommand({ body: "${@:2:99}" }, "a b c"), "b c");
  // Unknown or malformed placeholders stay literal rather than corrupting the template.
  assert.equal(expandCommand({ body: "${1:oops} ${@:0} ${1}" }, "a b"), "${1:oops} ${@:0} a");
});

test("template expansion: user content and defaults are not expanded recursively", () => {
  assert.equal(
    expandCommand({ body: "$1/$2/$ARGUMENTS" }, '$2 "$1"'),
    '$2/$1/$2 "$1"',
  );
  assert.equal(expandCommand({ body: "${2:-$1}" }, "x"), "$1");
  assert.equal(expandCommand({ body: "$ARGUMENTS" }, "$1 $2"), "$1 $2");
});

test("template expansion: missing positions stay empty and $10 is not $1 + 0", () => {
  assert.equal(expandCommand({ body: "Hello $1 and $2 [$ARGUMENTS]" }, "one"), "Hello one and  [one]");
  assert.equal(expandCommand({ body: "Hello $1 and $2 [$ARGUMENTS]" }, ""), "Hello  and  []");
  assert.equal(expandCommand({ body: "n=$10" }, "x"), "n=$10");
});

test("template expansion: diagnostics report unclosed quotes while returning safe text", () => {
  const expansion = expandCommandTemplate("$1", '"oops');
  assert.equal(expansion.text, "oops");
  assert.match(expansion.error ?? "", /unterminated double quote/);
  assert.equal(expandTemplate, expandCommandTemplate);
});

test("builtin commands remain expandable with the existing placeholders", () => {
  const goal = BUILTIN_COMMANDS.find((command) => command.name === "goal");
  const team = BUILTIN_COMMANDS.find((command) => command.name === "team");
  assert.ok(goal && team);
  assert.match(expandCommand(goal, "ship release in 2 hours"), /ship release in 2 hours/);
  assert.match(expandCommand(team, "release-check fix the failing tests"), /release-check fix the failing tests/);
});
