// Work-mode contract: one enum setting, default code, only office/code accepted, and the office
// note never changes tool permissions or the runtime prompt's word bound.
import { test } from "node:test";
import assert from "node:assert/strict";

import { SETTINGS_SCHEMA, validateSettingValue } from "../src/settings-schema.js";

test("work_mode is an office/code enum defaulting to code", () => {
  const field = SETTINGS_SCHEMA.work_mode;
  assert.ok(field, "work_mode must exist in the settings schema");
  assert.deepEqual([...field.values], ["office", "code"]);
  assert.equal(field.default, "code");
  assert.equal(validateSettingValue("work_mode", "office"), null);
  assert.equal(validateSettingValue("work_mode", "code"), null);
  assert.match(validateSettingValue("work_mode", "design") ?? "", /work_mode/);
});

test("work_mode does not project-override, so a repository cannot flip the person's mode", () => {
  assert.notEqual(SETTINGS_SCHEMA.work_mode.project, true);
});
