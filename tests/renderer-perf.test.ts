import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const RENDERER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "desktop", "renderer", "src");

function read(relative: string): string {
  return fs.readFileSync(path.join(RENDERER, relative), "utf8");
}

test("renderer perf: AgentProgress animates with CSS keyframes only (opacity/transform), not JS motion", () => {
  const source = read("components/agents/loading-states/agent-progress.tsx");
  assert.ok(!/from\s+["']motion\/react["']/.test(source), "no motion/react import in the progress grid");
  assert.ok(!/\bmotion\./.test(source), "no motion elements in the progress grid");
  assert.match(source, /@keyframes beui-agent-progress/, "the grid carries its own keyframes");
  assert.match(source, /prefers-reduced-motion:\s*reduce/, "reduced motion stops the grid animation");
  const keyframes = source.match(/@keyframes beui-agent-progress\{[^"]*/)?.[0] ?? "";
  assert.ok(keyframes.length > 0, "keyframe body is found");
  assert.ok(!/background-position/.test(keyframes), "the grid keyframes do not repaint a background");
  assert.match(keyframes, /opacity/, "opacity is animated");
  assert.match(keyframes, /transform:\s*scale/, "only transform scale moves the cells");
  assert.ok(!/repeat:\s*Infinity/.test(source), "no JS infinite animation loop remains");
  assert.match(source, /TEXT_SHIMMER_CLASS_NAME/, "the working label uses the library text shimmer");
  assert.match(source, /TEXT_SHIMMER_KEYFRAMES/, "the library shimmer keyframes travel with it");
  assert.match(source, /textShimmerStyle\(2, label\.length \* 2\)/, "the sheen runs at 2s per pass and scales with the phrase length");
  assert.ok(!/beui-agent-progress-sweep/.test(source), "no homemade sweep band remains");
  const shimmer = read("lib/text-shimmer.ts");
  assert.match(shimmer, /background-position:100% center\}to\{background-position:0% center/, "the sheen crosses once, left to right");
  assert.match(shimmer, /bg-\[length:250%_100%,auto\]/, "the strip is three times the phrase so the band enters and leaves smoothly");
  assert.match(shimmer, /linear-gradient\(110deg/, "the sheen band edges lean at 110°");
  assert.match(shimmer, /var\(--shimmer-spread/, "the band width follows the CSS variable");
});

test("renderer perf: running indicators animate with CSS keyframes, never an infinite JS loop", () => {
  const files = [
    "App.tsx",
    "sidebar.tsx",
    "components/agents/tool-result.tsx",
    "components/agents/todo-list.tsx",
    "components/background-tasks.tsx",
    "components/subagents.tsx",
    "components/agents/prompt-input.tsx",
    "components/retract-dialog.tsx",
    "views/automations.tsx",
    "settings/pages/schedules.tsx",
    "settings/pages/usage.tsx",
    "settings/provider-view.tsx",
    "panels/review-panel.tsx",
    "panels/browser-panel.tsx",
    "panels/snapshots-panel.tsx",
  ];
  for (const file of files) {
    const source = read(file);
    assert.ok(!/repeat:\s*Infinity|POSITIVE_INFINITY/.test(source), `${file} must not run an infinite JS animation`);
  }
  // Running marks are visible again, by CSS class only.
  assert.match(read("components/subagents.tsx"), /agent-running/, "running sub-agents animate via CSS");
  assert.match(read("index.css"), /@keyframes agent-scan/, "the sub-agent eye animation is CSS keyframes");
  assert.match(read("index.css"), /prefers-reduced-motion:\s*reduce[\s\S]{0,400}agent-running \.agent-eyes/, "reduced motion stops the sub-agent eyes");
  assert.match(read("components/agents/prompt-input.tsx"), /animate-spin text-primary/, "the stop-button arc spins via CSS");
  assert.match(read("components/agents/prompt-input.tsx"), /working = running/, "the button has a separate working state");
  assert.match(read("App.tsx"), /working=\{busy \|\| subagentRows\.some/, "background sub-agents keep the button's working ring");
  assert.match(read("components/thread-steps.tsx"), /LoaderCircle className="size-3 animate-spin/, "running steps and status lines spin via CSS");
  // Every running mark stops when the person asks for less motion: the class beside it, or the
  // element's own `reduce` guard where the mark is drawn conditionally.
  for (const file of files) {
    for (const line of read(file).split("\n")) {
      if (/^\s*(\*|\/\/)/.test(line) || !/animate-(spin|pulse)/.test(line)) continue;
      assert.ok(/motion-reduce:animate-none/.test(line) || /\b(spinning|reduce)\b/.test(line),
        `${file}: a running mark keeps animating under reduced motion — ${line.trim().slice(0, 90)}`);
    }
  }
});

test("renderer perf: sidebar project sessions fold with the library submenu motion", () => {
  const source = read("sidebar.tsx");
  assert.match(source, /SUBMENU_VARIANTS/, "the project session list uses the library submenu container motion");
  assert.match(source, /SUBMENU_ITEM_VARIANTS/, "its rows use the library submenu item motion");
  assert.match(source, /<SidebarSubmenu open=\{open\}/, "project rows render through the animated submenu");
  assert.match(source, /<AnimatePresence[^>]*mode="popLayout"[^>]*>/, "the folding list leaves the layout at once, as the library's own submenu does, so the projects under it do not wait for the fold");
  assert.match(source, /<div key=\{id\} className="relative flex min-w-0 flex-col">/, "project group wrapper is positioned so popLayout exits stay anchored");
});

test("renderer perf: conversation avoids per-frame rail scans and offscreen work", () => {
  const app = read("App.tsx");
  assert.match(app, /style=\{\{ contentVisibility: "auto", containIntrinsicSize: "auto 320px" \}\}/,
    "every turn uses content-visibility, including the current one when scrolled away");
  assert.doesNotMatch(app, /current \? undefined : \{ contentVisibility/);
  assert.match(app, /useRevealed\(item\.text, live, inView, pageHidden\)/, "streaming replies know whether they are visible");
  assert.match(app, /if \(!visible\)/, "reveal pauses while the reply is offscreen");
  assert.match(app, /entries\[entries\.length - 1\]/, "IntersectionObserver uses the latest record in a batch");
  assert.match(app, /IntersectionObserver\(/, "reply visibility uses IntersectionObserver");
  const scroller = read("components/agents/message-scroller.tsx");
  assert.match(scroller, /pickRailId\(geometry,/, "rail scroll resolves from cached geometry");
  assert.doesNotMatch(scroller, /const targets = \[\.\.\.railTargetsRef\.current\.entries\(\)\];/,
    "rail scroll no longer walks every target");
  assert.equal((scroller.match(/new ResizeObserver/g) ?? []).length, 1,
    "rail geometry reuses the scroller's resize observer");
  assert.match(scroller, /railPreviewDirtyRef/, "rail previews are cached when content is unchanged");
  assert.match(scroller, /characterData: !busy/, "idle reveal text mutations refresh the preview cache");
  assert.match(scroller, /content\.contains\(target\)/, "rail clicks reject targets detached by a session switch");
  const rail = read("components/motion/preview-rail.tsx");
  assert.match(rail, /const RailTick = memo\(function RailTick/, "rail ticks are memoized");
  assert.match(rail, /previewOffset/, "the rail positions one preview card by offset");
  const scrollbar = read("components/overlay-scrollbar.tsx");
  assert.match(scrollbar, /thumbSizeRef/, "overlay scrollbar only writes changed thumb styles");
});

test("renderer perf: motion guards, non-ASCII citation IDs, and hidden-tab polling pauses", () => {
  const citations = read("components/agents/citations.tsx");
  assert.match(citations, /<AnimatePresence mode="popLayout" initial=\{false\}>/, "CitationList skips entrance jump on mount");
  assert.match(citations, /hash = Math\.imul\(hash, 16777619\)/, "non-ASCII citation IDs get a deterministic hash suffix");
  assert.match(read("components/agents/agent-disclosure.tsx"), /transitionDuration:\s*reduce \? "0ms"/, "AgentDisclosure zeroes height transition under reduced motion");
  for (const file of ["components/background-tasks.tsx", "panels/tasks-panel.tsx", "panels/trace-panel.tsx"]) {
    assert.match(read(file), /document\.hidden/, `${file} pauses polling while window is hidden`);
  }
  assert.match(read("panels/tasks-panel.tsx"), /if \(!openTaskRunning\) return/, "TasksPanel stops output polling once a task has ended");
  const agentCode = read("components/agents/agent-code.tsx");
  assert.match(agentCode, /MAX_HIGHLIGHT_CHARS = 40_000/, "very long streaming output skips syntax tokenization");
  assert.match(agentCode, /if \(!tokens\)[\s\S]*?<code>\{code\}<\/code>/, "plain and oversized output renders as one text node");
  assert.match(read("components/agents/tool-result.tsx"), /useMemo\(\(\) => stripAnsi\(children\), \[children\]\)/, "ANSI stripping is memoized per output");
  const steps = read("components/thread-steps.tsx");
  assert.match(steps, /data-testid="step-output"/, "expanded command output sits in its own styled panel");
  assert.match(steps, /outputLanguageFor\(item, output\)/, "tool output chooses JSON or plain text, not bash highlighting");
  assert.match(steps, /max-h-64 min-w-0 overflow-y-auto overflow-x-hidden scrollbar-visible/, "the output panel scrolls inside a bounded height");
  const submenuMotion = read("components/motion/animated-sidebar/motion.ts");
  assert.ok(!/blur\(/.test(submenuMotion), "submenu item motion does not animate blur()");
});
