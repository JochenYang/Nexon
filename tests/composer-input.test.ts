import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  builtinCompactActive,
  caretHasCommandToken,
  composerActionOf,
  displayedCaretAfterEdit,
  insertPickerToken,
  leadingChipPrefixOf,
  resolveComposerPublication,
  smoothCaretRect,
} from "../desktop/renderer/src/lib/composer-input.ts";

const RENDERER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "desktop", "renderer", "src");

function read(relative: string): string {
  return fs.readFileSync(path.join(RENDERER, relative), "utf8");
}

test("composer input: composition never publishes intermediate text, the final text publishes once", () => {
  let state = { lastPublished: "", pendingComposition: false };
  for (const nextText of ["n", "ni", "nihao"]) {
    const result = resolveComposerPublication({ composing: true, nextText, state });
    assert.equal(result.publish, null, "intermediate composing text is not published");
    assert.equal(result.state.pendingComposition, true, "a composition is pending");
    assert.equal(result.state.lastPublished, "", "the published text is unchanged");
    state = result.state;
  }
  const committed = resolveComposerPublication({ composing: false, nextText: "你好", state });
  assert.equal(committed.publish, "你好", "the final composed text is published once");
  assert.equal(committed.state.pendingComposition, false);
  assert.equal(committed.state.lastPublished, "你好");

  const repeat = resolveComposerPublication({ composing: false, nextText: "你好", state: committed.state });
  assert.equal(repeat.publish, null, "an identical text does not publish again");
});

test("composer input: ordinary edits publish each change", () => {
  let state = { lastPublished: "", pendingComposition: false };
  const first = resolveComposerPublication({ composing: false, nextText: "a", state });
  assert.equal(first.publish, "a");
  state = first.state;
  const second = resolveComposerPublication({ composing: false, nextText: "ab", state });
  assert.equal(second.publish, "ab");
});

test("composer input: a composition that ends without changing the text does not publish", () => {
  const result = resolveComposerPublication({
    composing: false,
    nextText: "",
    state: { lastPublished: "", pendingComposition: true },
  });
  assert.equal(result.publish, null);
  assert.equal(result.state.pendingComposition, false, "the pending flag clears");
});

test("composer input: only caret positions inside or leaving a command/mention/skill token need reporting", () => {
  assert.equal(caretHasCommandToken("hello", 5), false, "plain text");
  assert.equal(caretHasCommandToken("/", 1), true, "slash at start");
  assert.equal(caretHasCommandToken("hi /go", 6), true, "slash after a space");
  assert.equal(caretHasCommandToken("hi /go there", 6), true, "caret inside the slash word");
  assert.equal(caretHasCommandToken("hi /go there", 9), false, "caret after the slash word ended");
  assert.equal(caretHasCommandToken("http://x", 8), false, "a slash inside a path is not a command");
  assert.equal(caretHasCommandToken("mail @jo", 8), true, "mention token");
  assert.equal(caretHasCommandToken("@dir/sub ", 5), true, "a path segment inside a mention");
  assert.equal(caretHasCommandToken("@文档", 2), true, "a non-ASCII mention name");
  assert.equal(caretHasCommandToken("$sk", 3), true, "skill token");
  assert.equal(caretHasCommandToken("abc", -1), false, "negative caret clamps");
  assert.equal(caretHasCommandToken("abc", 99), false, "oversized caret clamps");
});

test("composer input: displayed caret subtracts the chip prefix and stays in range", () => {
  // Typing the trailing space of `/goal `: textarea held "/goal " (caret 6) with no chip before.
  assert.equal(
    displayedCaretAfterEdit({ previousPrefixLength: 0, selectionStart: 6, nextPrefixLength: 6, nextDisplayedLength: 0 }),
    0,
    "caret at the end of the stripped display text",
  );
  assert.equal(
    displayedCaretAfterEdit({ previousPrefixLength: 6, selectionStart: 10, nextPrefixLength: 6, nextDisplayedLength: 5 }),
    5,
    "clamps to the displayed text length",
  );
  assert.equal(
    displayedCaretAfterEdit({ previousPrefixLength: 6, selectionStart: 3, nextPrefixLength: 6, nextDisplayedLength: 5 }),
    3,
    "an active chip keeps the caret inside the displayed text",
  );
  assert.equal(
    displayedCaretAfterEdit({ previousPrefixLength: 0, selectionStart: 2, nextPrefixLength: 6, nextDisplayedLength: 0 }),
    0,
    "never goes negative",
  );
  assert.equal(leadingChipPrefixOf("/goal hi", "/goal "), "/goal ");
  assert.equal(leadingChipPrefixOf("/goal", "/goal "), "");
  assert.equal(leadingChipPrefixOf("/goal hi", undefined), "");
});

test("composer input: the smooth caret sits inside the field and falls back to the native caret outside it", () => {
  const inside = smoothCaretRect(
    { left: 120, top: 40, bottom: 58, height: 18 },
    { left: 100, top: 30, bottom: 78 },
  );
  assert.deepEqual(inside, { left: 20, top: 10, height: 18 }, "offset relative to the container");
  assert.equal(
    smoothCaretRect({ left: 120, top: 10, bottom: 28, height: 18 }, { left: 100, top: 30, bottom: 78 }),
    null,
    "a caret scrolled above the field keeps the native caret",
  );
  assert.equal(
    smoothCaretRect({ left: 120, top: 70, bottom: 88, height: 18 }, { left: 100, top: 30, bottom: 78 }),
    null,
    "a caret scrolled below the field keeps the native caret",
  );
  assert.equal(
    smoothCaretRect({ left: 0, top: 40, bottom: 40, height: 0 }, { left: 0, top: 0, bottom: 100 }),
    null,
    "an empty rectangle is unusable",
  );
  assert.equal(
    smoothCaretRect(
      { left: 90, right: 92, top: 40, bottom: 58, height: 18 },
      { left: 100, right: 300, top: 30, bottom: 78 },
    ),
    null,
    "a caret scrolled to the left of the field keeps the native caret",
  );
  assert.equal(
    smoothCaretRect(
      { left: 320, right: 322, top: 40, bottom: 58, height: 18 },
      { left: 100, right: 300, top: 30, bottom: 78 },
    ),
    null,
    "a caret scrolled to the right of the field keeps the native caret",
  );
});

test("composer input: the textarea is uncontrolled locally and keeps composing text in the DOM", () => {
  const source = read("components/agents/prompt-input.tsx");
  assert.match(source, /from "@\/lib\/composer-input"/, "uses the shared publication helper");
  assert.match(source, /resolveComposerPublication\(/, "merges publication through the helper");
  assert.doesNotMatch(source, /value=\{displayValue\}/, "the textarea is no longer a controlled value");
  assert.match(source, /defaultValue=\{initialDisplay\}/, "the textarea starts from an initial value");
  assert.match(source, /onCompositionStart=\{/, "tracks composition start");
  assert.match(source, /onCompositionEnd=\{/, "tracks composition end");
  assert.match(source, /composingRef\.current/, "guards the hot path with composition state");
});

test("composer input: keyboard handling ignores keys during IME composition", () => {
  const prompt = read("components/agents/prompt-input.tsx");
  assert.match(prompt, /if \(composingRef\.current \|\| event\.nativeEvent\.isComposing\) return;/, "PromptInput returns early while composing");
  assert.match(prompt, /!composingRef\.current && !event\.nativeEvent\.isComposing && chipActive/, "chip backspace is skipped while composing");

  const composer = read("components/agents/conversation-composer.tsx");
  const guards = composer.match(/const handle\w+KeyDownCapture = \(event: KeyboardEvent<HTMLDivElement>\) => \{\s*\n\s*if \(event\.nativeEvent\.isComposing\) return;/g) ?? [];
  assert.equal(guards.length, 2, "both composer key capture layers return early while composing");
});

test("composer input: the live draft lives in the composer, not the page root", () => {
  const app = read("App.tsx");
  const composer = read("components/agents/conversation-composer.tsx");
  assert.doesNotMatch(app, /const \[draft, setDraft\] = useState/, "the page root does not hold the live draft");
  assert.match(app, /<ConversationComposer/, "the composer is mounted from the page");
  assert.match(composer, /const \[draft, setDraft\] = useState/, "the composer owns the live draft");
  assert.match(composer, /onDraftChange\(next\)/, "edits reach the page through the draft callback");
  assert.match(composer, /useImperativeHandle\(ref/, "external replacements go through the composer handle");
});

test("composer input: caret reports only around tokens and scroll state only tracks the ghost", () => {
  const source = read("components/agents/prompt-input.tsx");
  assert.match(source, /caretHasCommandToken\(/, "uses the token check");
  assert.match(source, /lastCaretHadTokenRef/, "remembers whether the previous caret was inside a token");
  assert.match(source, /onScroll=\{\(event\) => \{[\s\S]{0,180}ghost[\s\S]{0,180}setInputScrollTop/, "scroll state only updates while a prediction is shown");
});

test("composer input: page-side slash actions are recognised before they become messages", () => {
  assert.deepEqual(composerActionOf("/compact"), { kind: "compact", args: "" });
  assert.deepEqual(composerActionOf("  /COMPACT  "), { kind: "compact", args: "" });
  assert.deepEqual(composerActionOf("/compact 多余的话"), { kind: "compact", args: "多余的话" }, "arguments are returned, not dropped");
  assert.deepEqual(composerActionOf("/compact\n第二行"), { kind: "compact", args: "第二行" }, "multiline arguments are kept too");
  assert.deepEqual(composerActionOf("/handoff 先跑剩下的测试"), { kind: "handoff", instruction: "先跑剩下的测试" });
  assert.deepEqual(composerActionOf("/handoff"), { kind: "handoff", instruction: "" });
  assert.deepEqual(composerActionOf("/worktree fix login"), { kind: "worktree", text: "fix login" });
  assert.equal(composerActionOf("/compactish"), null, "a longer word is not the compact command");
  assert.equal(composerActionOf("please /compact this"), null, "only a leading command is an action");
  const app = read("App.tsx");
  assert.match(app, /composerActionOf\(clean\)/, "the page routes sent lines through the action parser");
  assert.match(app, /action\?\.kind === "compact" && builtinCompactActive\(commands\)/, "only the built-in /compact is the page's direct compaction action");
  assert.match(app, /action\.args !== ""[\s\S]{0,160}compactNoArgs/, "arguments after /compact are refused and kept");
  assert.match(app, /api\.compact\(targetId\)/, "manual compaction goes through the service route");
  assert.match(app, /result\.reason[\s\S]{0,220}compact-failed/, "an explicit service rejection is shown as a failure");
  const composer = read("components/agents/conversation-composer.tsx");
  assert.match(composer, /builtinCompactActive\(commands\)/, "only the built-in compact skips the prompt expansion preview");
  // A same-name user, project or plugin command replaces the built-in one.
  assert.equal(builtinCompactActive([{ value: "compact", source: "builtin" }]), true);
  assert.equal(builtinCompactActive([{ value: "compact", source: "project" }]), false);
  assert.equal(builtinCompactActive([{ value: "compact", source: "user" }]), false);
  assert.equal(builtinCompactActive([{ value: "compact", source: "plugin" }]), false);
  assert.equal(builtinCompactActive([{ value: "init", source: "builtin" }]), false);
});

test("composer input: a picked command, skill or sub-agent stays where the person is typing", () => {
  // Typing `/ad` after words: the token replaces the typed one in place, the words after it stay.
  assert.deepEqual(
    insertPickerToken("让 /ad 进行复审", 2, 5, "@agent:advisor"),
    { text: "让 @agent:advisor 进行复审", caret: 17 },
  );
  // At the start of an empty draft it is still just the token plus its space.
  assert.deepEqual(insertPickerToken("/ad", 0, 3, "/advisor"), { text: "/advisor ", caret: 9 });
  // A skill picked from the add panel goes in at the caret, not at the head.
  assert.deepEqual(insertPickerToken("请用", 2, 2, "$pdf"), { text: "请用 $pdf ", caret: 8 });
  assert.deepEqual(insertPickerToken("用 处理这份文档", 2, 2, "$pdf"), { text: "用 $pdf 处理这份文档", caret: 7 });
  // The composer inserts every picker token through this helper, never by moving it to the head.
  const composer = read("components/agents/conversation-composer.tsx");
  assert.match(composer, /insertPickerToken\(draft, slashMatch\.start, slashMatch\.end, token\)/);
  assert.match(composer, /insertPickerToken\(draftRef\.current, fullDraftCaret, fullDraftCaret, `\$\$\{name\}`\)/);
  assert.doesNotMatch(composer, /const next = rest \? `\$\{token\}\$\{rest\}` : token/, "the old head-only insertion is gone");
  // The slash panel hands over bare tokens; the helper adds the single space after them.
  assert.match(composer, /onPickCommand=\{\(name\) => insertSlashToken\(`\/\$\{name\}`\)\}/);
  assert.match(composer, /onPickSkill=\{\(name\) => insertSlashToken\(`\$\$\{name\}`\)\}/);
  assert.match(composer, /onPickSubagent=\{\(name\) => insertSlashToken\(`@agent:\$\{name\}`\)\}/);
});

test("composer input: inserting a token into a multi-line draft keeps its line breaks", () => {
  assert.deepEqual(
    insertPickerToken("第一行\n/ad\n第三行", 4, 7, "/cmd"),
    { text: "第一行\n/cmd\n第三行", caret: 8 },
    "the newline after the token stays, and the next line is not pulled up",
  );
  assert.deepEqual(
    insertPickerToken("第一行\n请用", 6, 6, "$pdf"),
    { text: "第一行\n请用 $pdf ", caret: 12 },
  );
  assert.deepEqual(
    insertPickerToken("第一行\n", 4, 4, "$pdf"),
    { text: "第一行\n$pdf ", caret: 9 },
    "a token at the start of a new line gets no leading space",
  );
});
