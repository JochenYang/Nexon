import { test } from "node:test";
import assert from "node:assert/strict";
import { isReadOnlyCommand, ProgressTracker, commandSig, commandShape } from "../src/progress.js";

// Classification of commands as read-only (kept as a conservative hint).
const READS = [
  "cat note.txt", "sed -n '1,20p' note.txt", "grep -n 'x' note.txt", "ls -la",
  "wc -c note.txt", "stat note.txt", "find . -name '*.html'", "head -5 f",
  "tail -5 f", "rsvg-convert -w 900 a.svg -o /tmp/p.png", "diff a b",
  "which node", "pwd", "date", "env",
];
const WRITES = [
  "echo hi > out.txt", "echo hi >> out.txt", "cat a > b", "printf x | tee f",
  "sed -i 's/a/b/' f", "cp a b", "mv a b", "rm -f a", "mkdir -p d", "touch f",
  "python3 -c \"open('f','w').write('x')\"",
  "python3 - <<'PY'\nopen('f','w').write('x')\nPY",
  "python3 -c \"from pathlib import Path; Path('f').write_text('x')\"",
  "node -e \"require('fs').writeFileSync('f','x')\"",
  "git add .", "npm install", "pip install foo",
];

test("isReadOnlyCommand: read-only commands classified as no-progress", () => {
  for (const cmd of READS) assert.equal(isReadOnlyCommand(cmd), true, `expected READ: ${cmd.slice(0, 50)}`);
});

test("isReadOnlyCommand: side-effecting commands classified as progress", () => {
  for (const cmd of WRITES) assert.equal(isReadOnlyCommand(cmd), false, `expected WRITE: ${cmd.slice(0, 50)}`);
});

test("commandSig collapses whitespace but keeps distinct commands distinct", () => {
  assert.equal(commandSig("  cat   a.txt  "), "cat a.txt");
  assert.notEqual(commandSig("sed -n '1,40p' a"), commandSig("sed -n '41,80p' a"));
});

test("commandShape: normalizes line numbers and search terms but keeps file names distinct", () => {
  assert.equal(commandShape("sed -n '1,10p' f.ts"), commandShape("sed -n '11,20p' f.ts"));
  assert.equal(commandShape("grep -n term1 f.ts"), commandShape("grep -n term2 f.ts"));
  assert.notEqual(commandShape("sed -n '1,10p' a.ts"), commandShape("sed -n '1,10p' b.ts"));
  assert.equal(commandSig("sed -n '1,10p' f"), "sed -n '1,10p' f"); // verbatim sig unchanged
});

test("commandShape: a built-in tool's arguments keep their paths, so reading different files is progress", () => {
  // The label of a built-in call is `name {json}`; folding its quoted strings away would make
  // every read of a different file the same step, and the guard would call it a stall.
  assert.notEqual(commandShape('read {"path":"a.ts"}'), commandShape('read {"path":"b.ts"}'));
  assert.notEqual(commandShape('grep {"pattern":"alpha","path":"src"}'), commandShape('grep {"pattern":"beta","path":"src"}'));
  const t = new ProgressTracker({ threshold: 2, hardStop: 4 });
  for (const file of ["a.ts", "b.ts", "c.ts", "d.ts"]) {
    assert.equal(t.observe({ commands: [`read {"path":"${file}"}`], transcriptShrank: false, workspaceChanged: false }), "ok");
  }
  assert.equal(t.streak, 0, "four different files read is progress");
});

test("progress tracker: NOVEL reads are progress (no stall), repeated reads stall", () => {
  const t = new ProgressTracker({ threshold: 3, hardStop: 6 });
  // 20 genuinely different files — all novel → never stalls.
  for (let i = 0; i < 20; i++) {
    assert.equal(t.observe({ commands: [`cat file${i}.ts`], transcriptShrank: false, workspaceChanged: false }), "ok");
  }
  assert.equal(t.streak, 0);
  // Now repeat the same command many times → warn then stop.
  assert.equal(t.observe({ commands: ["cat out.html"], transcriptShrank: false, workspaceChanged: false }), "ok"); // novel once → streak 0
  assert.equal(t.observe({ commands: ["cat out.html"], transcriptShrank: false, workspaceChanged: false }), "ok"); // streak 1
  assert.equal(t.observe({ commands: ["cat out.html"], transcriptShrank: false, workspaceChanged: false }), "ok"); // streak 2
  assert.equal(t.observe({ commands: ["cat out.html"], transcriptShrank: false, workspaceChanged: false }), "warn"); // streak 3
  assert.equal(t.isWarned, true);
  assert.equal(t.observe({ commands: ["cat out.html"], transcriptShrank: false, workspaceChanged: false }), "ok"); // streak 4
  assert.equal(t.observe({ commands: ["cat out.html"], transcriptShrank: false, workspaceChanged: false }), "ok"); // streak 5
  assert.equal(t.observe({ commands: ["cat out.html"], transcriptShrank: false, workspaceChanged: false }), "stop"); // streak 6 = hardStop
});

test("progress tracker: increasing sed line ranges on one file are still a stall (novelty churn)", () => {
  const t = new ProgressTracker({ threshold: 3, hardStop: 6 });
  const verdicts: string[] = [];
  for (let i = 0; i < 8; i++) {
    verdicts.push(t.observe({
      commands: [`sed -n '${i * 10 + 1},${i * 10 + 10}p' out.html`],
      transcriptShrank: false,
      workspaceChanged: false,
    }));
  }
  assert.ok(verdicts.includes("warn"), "nudge fired despite changing line numbers");
  assert.ok(verdicts.includes("stop"), "spiral stopped despite changing line numbers");
});

test("progress tracker: transcript shrink and workspace change reset the streak (never stall a working agent)", () => {
  const t = new ProgressTracker({ threshold: 2, hardStop: 4 });
  t.observe({ commands: ["cat f"], transcriptShrank: false, workspaceChanged: false }); // novel
  t.observe({ commands: ["cat f"], transcriptShrank: false, workspaceChanged: false }); // repeat, streak 1
  assert.equal(t.isWarned, false);
  t.observe({ commands: ["cat f"], transcriptShrank: true, workspaceChanged: false }); // context management → progress
  assert.equal(t.streak, 0);
  t.observe({ commands: ["cat f"], transcriptShrank: false, workspaceChanged: false });
  t.observe({ commands: ["cat f"], transcriptShrank: false, workspaceChanged: true }); // file changed → progress
  assert.equal(t.streak, 0);
});

test("progress tracker: threshold 0 disables stall detection", () => {
  const t = new ProgressTracker({ threshold: 0, hardStop: 0 });
  for (let i = 0; i < 20; i++) {
    assert.equal(t.observe({ commands: ["cat f"], transcriptShrank: false, workspaceChanged: false }), "ok");
  }
});
