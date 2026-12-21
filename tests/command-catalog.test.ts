import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { BUILTIN_COMMANDS, type UserCommand } from "../src/commands.js";
import {
  APP_ACTIONS,
  SIDE_ALLOWED_ACTION_IDS,
  SIDE_EXCLUDED_BUILTIN_COMMANDS,
  buildCommandCatalog,
  filterCommandCatalog,
  isActionVisible,
  isCommandSideAllowed,
  isSideAllowed,
  listCommandCatalog,
  queryCommandCatalog,
  serializeCommandCatalog,
  type CatalogQuery,
} from "../src/command-catalog.js";

const tempDirs: string[] = [];

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

test("command catalog: includes builtin commands and the existing application actions", () => {
  const catalog = buildCommandCatalog(BUILTIN_COMMANDS);
  const commandNames = catalog.commands.map((command) => command.name);
  for (const name of ["browser", "compact", "computer", "goal", "init", "team"]) {
    assert.ok(commandNames.includes(name), `missing builtin command ${name}`);
  }
  for (const command of catalog.commands) {
    assert.equal(command.kind, "command");
    assert.equal(command.source, "builtin");
    assert.equal(command.expandable, true);
    assert.equal(typeof command.sideAllowed, "boolean");
    assert.ok(command.body.length > 0);
  }
  const team = catalog.commands.find((command) => command.name === "team");
  assert.equal(team?.argumentHint, "[team template] [task]");

  for (const id of [
    "new", "model", "compact", "export", "settings", "panel", "team", "goal",
    "browser", "computer", "help", "context", "status", "usage", "transcript",
    "copy", "parent", "retry", "doctor",
  ]) {
    assert.ok(catalog.actions.some((action) => action.id === id), `missing action ${id}`);
  }
  for (const action of catalog.actions) {
    assert.equal(action.kind, "action");
    assert.ok(["primary", "contextual", "search-only"].includes(action.discoverability));
    assert.ok(["all", "session", "side"].includes(action.audience));
    assert.ok(["idle", "any"].includes(action.runAvailability));
    assert.equal(typeof action.visibleWhen.session, "boolean");
    assert.equal(typeof action.visibleWhen.folder, "boolean");
    assert.equal(typeof action.visibleWhen.idle, "boolean");
    assert.equal(typeof action.visibleWhen.trusted, "boolean");
    assert.ok(Array.isArray(action.context));
    assert.equal(action.sideAllowed, isSideAllowed(action.id));
  }
  assert.deepEqual(APP_ACTIONS.map((action) => action.id), [...APP_ACTIONS.map((action) => action.id)].sort());
});

test("command catalog: side whitelist rejects actions that write or change the main conversation", () => {
  const catalog = buildCommandCatalog(BUILTIN_COMMANDS);
  for (const id of ["help", "context", "status", "usage", "export", "transcript", "copy", "parent", "retry", "doctor"]) {
    assert.equal(isSideAllowed(id), true, `${id} should be allowed in a side branch`);
    assert.ok(SIDE_ALLOWED_ACTION_IDS.includes(id));
    assert.equal(catalog.actions.find((action) => action.id === id)?.sideAllowed, true);
  }
  for (const id of [
    "team", "goal", "compact", "init", "worktree", "settings", "new", "model",
    "fork", "rewind", "clear", "approve", "deny", "browser", "computer", "terminal", "side-question",
  ]) {
    assert.equal(isSideAllowed(id), false, `${id} must not be allowed in a side branch`);
    assert.equal(catalog.actions.find((action) => action.id === id)?.sideAllowed, false);
  }
  assert.equal(isSideAllowed("no-such-action"), false);

  const side = queryCommandCatalog(catalog, {
    mode: "side",
    context: { hasSession: true, hasFolder: true, trusted: true, busy: false },
  });
  assert.ok(side.actions.length > 0);
  assert.ok(side.actions.every((action) => action.sideAllowed));
  assert.ok(side.actions.every((action) => action.audience !== "session"));
  for (const id of ["team", "goal", "compact", "init", "worktree", "settings", "new", "model", "browser", "computer", "approve", "deny"]) {
    assert.equal(side.actions.some((action) => action.id === id), false, `${id} leaked into side actions`);
  }

  for (const name of SIDE_EXCLUDED_BUILTIN_COMMANDS) {
    assert.equal(side.commands.some((command) => command.name === name), false, `${name} leaked into side commands`);
  }
  assert.ok(side.commands.some((command) => command.name === "browser"));
  assert.ok(side.commands.some((command) => command.name === "computer"));
  assert.equal(isCommandSideAllowed({ name: "team", source: "builtin" }), false);
  assert.equal(isCommandSideAllowed({ name: "review", source: "project" }), true);
  assert.equal(isCommandSideAllowed({ name: "team", source: "nexon" }), true, "a person's own file overrides the builtin name");
});

test("command catalog: context filtering hides actions the surface cannot run", () => {
  const catalog = buildCommandCatalog(BUILTIN_COMMANDS);
  const empty = queryCommandCatalog(catalog, {
    context: { hasSession: false, hasFolder: false, busy: false, trusted: false },
  });
  assert.ok(empty.actions.some((action) => action.id === "settings"));
  assert.ok(empty.actions.some((action) => action.id === "help"));
  assert.equal(empty.actions.some((action) => action.id === "compact"), false);
  assert.equal(empty.actions.some((action) => action.id === "export"), false);
  assert.equal(empty.actions.some((action) => action.id === "worktree"), false);

  const busy = queryCommandCatalog(catalog, {
    context: { hasSession: true, hasFolder: true, trusted: true, busy: true },
  });
  for (const id of ["compact", "model", "retry", "team", "fork", "rewind"]) {
    assert.equal(busy.actions.some((action) => action.id === id), false, `${id} should be hidden while busy`);
  }
  assert.ok(busy.actions.some((action) => action.id === "export"));
  assert.ok(busy.actions.some((action) => action.id === "goal"));

  const untrusted = queryCommandCatalog(catalog, {
    context: { hasSession: true, hasFolder: true, trusted: false, busy: false },
  });
  assert.equal(untrusted.actions.some((action) => action.id === "worktree"), false);
  const trusted = queryCommandCatalog(catalog, {
    context: { hasSession: true, hasFolder: true, trusted: true, busy: false },
  });
  assert.ok(trusted.actions.some((action) => action.id === "worktree"));

  // `parent` belongs to the side branch: hidden in the main surface, shown in side mode.
  assert.equal(queryCommandCatalog(catalog, { context: { hasSession: true } }).actions.some((action) => action.id === "parent"), false);
  assert.equal(
    queryCommandCatalog(catalog, { mode: "side", context: { hasSession: true } }).actions.some((action) => action.id === "parent"),
    true,
  );

  const worktree = catalog.actions.find((action) => action.id === "worktree");
  assert.ok(worktree);
  assert.equal(isActionVisible(worktree, { hasSession: true, hasFolder: true, trusted: true }), true);
  assert.equal(isActionVisible(worktree, { hasSession: true, hasFolder: true, trusted: false }), false);
  assert.equal(isActionVisible(worktree, { hasSession: true, hasFolder: true, trusted: true, busy: true }), false);
});

test("command catalog: query filters by text, kind, category and source", () => {
  const catalog = buildCommandCatalog(BUILTIN_COMMANDS);
  assert.ok(queryCommandCatalog(catalog, { text: "compact" }).actions.some((action) => action.id === "compact"));
  assert.equal(queryCommandCatalog(catalog, { kind: "action" }).commands.length, 0);
  assert.equal(queryCommandCatalog(catalog, { kind: "command" }).actions.length, 0);
  assert.deepEqual(
    queryCommandCatalog(catalog, { category: "team" }).actions.map((action) => action.id),
    ["team"],
  );
  assert.ok(queryCommandCatalog(catalog, { source: "builtin" }).commands.every((command) => command.source === "builtin"));
  assert.equal(queryCommandCatalog(catalog, { source: "project" }).commands.length, 0);
});

test("command catalog: stable serialization, unknown fields and pure builders", () => {
  const frozenInput = Object.freeze(
    BUILTIN_COMMANDS.map((command) => Object.freeze({ ...command })),
  ) as readonly UserCommand[];
  const first = buildCommandCatalog(frozenInput);
  const second = buildCommandCatalog([...BUILTIN_COMMANDS].reverse());
  assert.equal(serializeCommandCatalog(first), serializeCommandCatalog(second));
  assert.deepEqual(first, buildCommandCatalog(frozenInput));
  assert.equal(serializeCommandCatalog(first), serializeCommandCatalog(first));

  const withExtra = [
    { ...BUILTIN_COMMANDS[0]!, futureField: { nested: true }, unknownHint: 1 } as UserCommand,
  ];
  const extraCatalog = buildCommandCatalog(withExtra);
  assert.equal(serializeCommandCatalog(extraCatalog).includes("futureField"), false);
  assert.equal(serializeCommandCatalog(extraCatalog).includes("unknownHint"), false);
  assert.deepEqual(buildCommandCatalog(withExtra), extraCatalog, "building twice has no side effects");

  const unknownQuery = { mode: "side", unknownOption: 123 } as CatalogQuery;
  assert.deepEqual(queryCommandCatalog(first, unknownQuery), queryCommandCatalog(first, { mode: "side" }));
  assert.equal(filterCommandCatalog, queryCommandCatalog);
});

test("command catalog: discovered user, project and plugin commands keep their source and hints", () => {
  const home = tmpDir("catalog-home");
  const cwd = tmpDir("catalog-cwd");
  write(
    path.join(home, "commands", "review.md"),
    "---\ndescription: user review\nargument-hint: <file>\n---\nUser review $ARGUMENTS\n",
  );
  write(
    path.join(cwd, ".nexon", "commands", "ship.md"),
    "---\ndescription: project ship\n---\nShip $1\n",
  );
  const catalog = listCommandCatalog({ home, cwd });
  const review = catalog.commands.find((command) => command.name === "review");
  assert.equal(review?.source, "nexon");
  assert.equal(review?.argumentHint, "<file>");
  assert.equal(review?.expandable, true);
  assert.equal(review?.sideAllowed, true);
  const ship = catalog.commands.find((command) => command.name === "ship");
  assert.equal(ship?.source, "project");
  assert.equal(ship?.sideAllowed, true);
  assert.ok(catalog.commands.some((command) => command.source === "builtin" && command.name === "team"));

  const pluginCatalog = buildCommandCatalog([
    { name: "plug", description: "from plugin", path: "/plugins/p/commands/plug.md", source: "plugin", body: "Plugin $ARGUMENTS" },
  ]);
  assert.equal(pluginCatalog.commands[0]?.source, "plugin");
  assert.equal(pluginCatalog.commands[0]?.expandable, true);
});
