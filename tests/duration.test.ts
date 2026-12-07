import assert from "node:assert/strict";
import { test } from "node:test";

import { durationText } from "../desktop/renderer/src/lib/duration.js";

// The Chinese wording, which is the shape the rule is written in.
const t = (key: string, values: Record<string, string | number>) =>
  key === "tookSeconds" ? `${values.seconds} 秒`
    : key === "tookMinutesSeconds" ? `${values.minutes} 分 ${values.seconds} 秒`
      : `${values.hours} 时 ${values.minutes} 分 ${values.seconds} 秒`;

test("under a minute is told in seconds", () => {
  assert.equal(durationText(0, t), "0 秒");
  assert.equal(durationText(0.2, t), "1 秒");
  assert.equal(durationText(45, t), "45 秒");
  assert.equal(durationText(59.4, t), "59 秒");
});

test("a minute and more, under an hour, is told in minutes and seconds", () => {
  assert.equal(durationText(60, t), "1 分 0 秒");
  assert.equal(durationText(312.6, t), "5 分 13 秒");
  assert.equal(durationText(3599, t), "59 分 59 秒");
});

test("an hour and more is told in hours, minutes and seconds", () => {
  assert.equal(durationText(3600, t), "1 时 0 分 0 秒");
  assert.equal(durationText(7325, t), "2 时 2 分 5 秒");
  assert.equal(durationText(360000, t), "100 时 0 分 0 秒");
});

test("a length that is not a positive number is no time", () => {
  assert.equal(durationText(-5, t), "0 秒");
  assert.equal(durationText(Number.NaN, t), "0 秒");
});
