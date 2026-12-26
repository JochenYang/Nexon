import assert from "node:assert/strict";
import { test } from "node:test";

import { groupSummary, stepLine, stepPhrase, stepTarget, type StepTranslate } from "../desktop/renderer/src/lib/step-text.js";
import { promptPath, reduceEvent, subcallListOf, type Item } from "../desktop/renderer/src/lib/thread-items.js";

type Row = Parameters<typeof stepTarget>[0];

function tool(row: Partial<Row> & { command: string; output?: string }): Row {
  return { id: "t", kind: "tool", command: row.command, output: row.output ?? "", status: "success", ...row } as Row;
}

const zh: Record<string, string> = {
  stepRead: "读取了 {target}",
  stepReadRunning: "正在读取 {target}",
  stepWrite: "写入了 {target}",
  stepWriteRunning: "正在写入 {target}",
  stepEdit: "编辑了 {target}",
  stepEditRunning: "正在编辑 {target}",
  stepCommand: "已执行 {target}",
  stepCommandRunning: "正在执行 {target}",
  stepSearch: "搜索了 {target}",
  stepSearchRunning: "正在搜索 {target}",
  stepFetch: "抓取了 {target}",
  stepFetchRunning: "正在抓取 {target}",
  stepWeb: "联网搜索了 {target}",
  stepWebRunning: "正在联网搜索 {target}",
  stepMcp: "调用了 {server} 的 {tool}",
  stepMcpRunning: "正在调用 {server} 的 {tool}",
  stepOther: "运行了 {tool}",
  stepOtherRunning: "正在运行 {tool}",
  stepReview: "复核了工作",
  stepReviewRunning: "正在复核工作",
  stepFailed: "失败：{step}",
  stepDenied: "被拒绝：{step}",
  stepStopped: "已停止：{step}",
  groupLookedCount: "查阅 {count} 项",
  groupRanOne: "执行 1 条命令",
  groupRanMany: "执行 {count} 条命令",
  groupEditedCount: "编辑 {count} 个文件",
  groupOtherCount: "调用 {count} 个工具",
  groupJoin: "，",
  groupDone: "已完成",
};

const t: StepTranslate = (key, values) => {
  const template = zh[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    values && name in values ? String(values[name]) : match);
};

test("a command's folded line uses the model's description and falls back to its first line", () => {
  const described = tool({ name: "bash", command: "ls -la", description: "查看项目文件" });
  assert.equal(stepTarget(described), "查看项目文件");
  assert.equal(stepPhrase(described, t, false), "已执行 查看项目文件");
  assert.equal(stepLine(described, t), "已执行 查看项目文件");
  assert.equal(stepPhrase(described, t, true), "正在执行 查看项目文件");

  const plain = tool({ name: "bash", command: "git status\ngit diff" });
  assert.equal(stepTarget(plain), "git status");
  assert.equal(stepPhrase(plain, t, false), "已执行 git status");
  const failed = tool({ name: "bash", command: "false", description: "运行测试", status: "error" });
  assert.equal(stepLine(failed, t), "失败：已执行 运行测试");
});

test("built-in tools keep their verbs and the term they searched for", () => {
  assert.equal(
    stepPhrase(tool({ name: "grep", command: 'grep {"path":"src","pattern":"needle"}' }), t, false),
    "搜索了 needle",
  );
  assert.equal(
    stepPhrase(tool({ name: "read", command: 'read {"path":"src/a.ts"}', target: "src/a.ts" }), t, false),
    "读取了 src/a.ts",
  );
});

test("a finished group summarises counts and commands", () => {
  const tools = [
    tool({ name: "read", command: 'read {"path":"a.ts"}', target: "a.ts" }),
    tool({ name: "read", command: 'read {"path":"b.ts"}', target: "b.ts" }),
    tool({ name: "grep", command: 'grep {"pattern":"needle"}', target: "needle" }),
    tool({ name: "bash", command: "ls", description: "查看目录" }),
    tool({ name: "bash", command: "pwd", description: "查看路径" }),
    tool({ name: "edit", command: 'edit {"path":"c.ts"}', target: "c.ts" }),
    tool({ name: "mcp__server__tool", command: "mcp__server__tool {}" }),
  ];
  assert.equal(groupSummary(tools, t), "查阅 3 项，执行 2 条命令，编辑 1 个文件");
  assert.equal(
    groupSummary([tool({ name: "mcp__server__tool", command: "mcp__server__tool {}" })], t),
    "调用 1 个工具",
    "a run with only generic tools still says what happened",
  );

  const many = [
    tool({ name: "read", command: 'read {"path":"a.ts"}', target: "a.ts" }),
    ...Array.from({ length: 63 }, (_, index) => tool({ name: "bash", command: `echo ${index}`, description: "检查" })),
  ];
  assert.equal(groupSummary(many, t), "查阅 1 项，执行 63 条命令");
  assert.equal(groupSummary([], t), "已完成");
});

test("code steps show rationale and group summaries expand inner subcalls", () => {
  const row = tool({
    name: "code",
    command: "code: 更新角色数值并跑测试",
    subcallList: [
      { name: "read", target: "a.ts", ok: true },
      { name: "bash", target: "npm test", ok: true },
      { name: "edit", target: "a.ts", ok: true, diffPath: "a.ts" },
      { name: "write", target: "b.ts", ok: true, diffPath: "b.ts" },
    ],
  });
  assert.equal(stepPhrase(row, t, false), "运行了 code · 更新角色数值并跑测试");
  assert.equal(groupSummary([row], t), "查阅 1 项，执行 1 条命令，编辑 2 个文件");
  assert.equal(
    stepPhrase(tool({ name: "code", command: "code: 374 chars" }), t, false),
    "运行了 code",
    "bare char-count headers stay compact",
  );
});

test("a code step with no rationale names what its first inner action worked on", () => {
  const row = tool({
    name: "code",
    command: "code: 153 chars",
    subcallList: [
      { name: "bash", target: "Collect final changelog deliverables and remove intermediate files", ok: true },
      { name: "write", target: "a.md", ok: true, diffPath: "a.md" },
    ],
  });
  assert.equal(
    stepPhrase(row, t, false),
    "运行了 code · Collect final changelog deliverables and remove intermediate files",
  );
  const byPath = tool({
    name: "code",
    command: "code: 80 chars",
    subcallList: [{ name: "edit", target: "", ok: true, diffPath: "src/app.ts" }],
  });
  assert.equal(stepPhrase(byPath, t, false), "运行了 code · src/app.ts");
  const long = tool({
    name: "code",
    command: "code: 90 chars",
    subcallList: [{ name: "read", target: "x".repeat(120), ok: true }],
  });
  const phrase = stepPhrase(long, t, false);
  assert.ok(phrase.startsWith("运行了 code · "));
  assert.ok(phrase.length < 100, "the fallback stays one short line");
  assert.ok(phrase.endsWith("…"));
});

test("reduceEvent preserves outputTruncated and subcall ids while promptPath strips control chars", () => {
  const started = reduceEvent([], {
    type: "tool_start",
    callId: "c1",
    name: "code",
    args: { command: "code: test" },
  });
  const ended = reduceEvent(started, {
    type: "tool_end",
    callId: "c1",
    name: "code",
    ok: true,
    output: "done",
    outputTruncated: true,
    subcallList: [{ id: "c1:code:1", name: "edit", target: "a.ts", ok: true }],
  });
  const liveRow = ended[0] as Extract<Item, { kind: "tool" }>;
  assert.equal(liveRow.outputTruncated, true);
  assert.equal(liveRow.subcallList?.[0]?.id, "c1:code:1");

  const replayed = reduceEvent([], {
    type: "tool",
    callId: "c2",
    name: "code",
    ok: true,
    output: "done",
    outputTruncated: true,
    subcallList: [{ id: "c2:code:1", name: "write", target: "b.ts", ok: true }],
  });
  const journalRow = replayed[0] as Extract<Item, { kind: "tool" }>;
  assert.equal(journalRow.outputTruncated, true);
  assert.deepEqual(subcallListOf(journalRow.subcallList), [{ id: "c2:code:1", name: "write", target: "b.ts", ok: true }]);

  assert.equal(promptPath("src/a.ts\u001b[31m\t\u0000"), "src/a.ts [31m");
  assert.equal(promptPath("x".repeat(250)).length, 200);
});
