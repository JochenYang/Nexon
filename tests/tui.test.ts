/**
 * The interactive TUI, driven through injected streams so no real terminal is
 * needed: a PassThrough for keys in and one for the rendered screen out.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { startTui, tuiAvailable, type TuiOptions } from "../src/tui.js";
import { nexonHome, trustFolder } from "../src/session.js";
import type { ChatOpts, Provider } from "../src/provider.js";
import type { ChatMessage, Config, ModelReply, ToolCall } from "../src/types.js";

const usage = { promptTokens: 5, completionTokens: 3, cachedPromptTokens: 0 };

function modelReply(content: string, toolCalls: ToolCall[] = []): ModelReply {
  return { content, toolCalls, usage };
}

/** Calls bash once with a fixed command, then answers. Same shape as tests/modes.test.ts. */
function bashOnce(command: string, final = "done"): Provider {
  return {
    async chat(messages: ChatMessage[]): Promise<ModelReply> {
      const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
      const answered = lastAssistant
        ? messages.slice(messages.indexOf(lastAssistant) + 1).some((message) => message.role === "tool")
        : false;
      if (answered) return modelReply(final);
      return modelReply("running", [
        { id: "call_1", name: "bash", arguments: { command, description: "the command under test" } },
      ]);
    },
  };
}

/** A terminal stand-in: PassThrough plus the one TTY method the TUI touches. */
class FakeInput extends PassThrough {
  readonly rawModes: boolean[] = [];
  setRawMode(mode: boolean): void {
    this.rawModes.push(mode);
  }
}

interface Harness {
  input: FakeInput;
  output: PassThrough;
  text: () => string;
  done: Promise<{ code: number }>;
}

function launch(opts: TuiOptions, trust = true): Harness {
  const input = new FakeInput();
  const output = new PassThrough();
  let buffer = "";
  output.on("data", (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  });
  // The TUI enforces the folder trust gate like the window; tests that run commands trust the
  // folder they launch it in. A dedicated test covers the refusal path without trusting it.
  const home = typeof opts.home === "string" && opts.home.trim() ? opts.home : nexonHome();
  const cwd = typeof opts.cwd === "string" && opts.cwd.trim() ? opts.cwd : process.cwd();
  if (trust) {
    try { trustFolder(cwd, home); } catch { /* an overlapping/invalid test folder still runs the TUI */ }
  }
  const done = startTui({ ...opts, input, output });
  return { input, output, text: () => buffer, done };
}

function tempSession(): { home: string; sessionDir: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-tui-test-"));
  return { home, sessionDir: path.join(home, "session") };
}

/** The path in a shell command: forward slashes keep bash on Windows happy. */
function shellPath(file: string): string {
  return file.replace(/\\/g, "/");
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, what: string, text: () => string, timeoutMs = 8000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) {
      const tail = text().slice(-3000);
      throw new Error(`timed out waiting for ${what}\n--- output tail ---\n${tail}`);
    }
    await sleep(10);
  }
}

/**
 * The body of the last repaint without the prefix and the `\r\n` line joins the
 * TUI emits itself. Colours are off (the output is a pipe), so any remaining
 * control character came from the text the TUI was asked to render.
 */
function lastFrameBody(text: string): string {
  const prefix = "\x1b[H\x1b[2J";
  const at = text.lastIndexOf(prefix);
  return (at < 0 ? text : text.slice(at + prefix.length)).replace(/\r\n/g, "");
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows may keep a handle briefly; a temp folder is not worth failing a test over.
    }
  }
}

test("tuiAvailable: pipes are not a terminal, a tty on both ends is", () => {
  assert.equal(tuiAvailable(new PassThrough(), new PassThrough()), false);
  const ttyIn = { isTTY: true } as unknown as NodeJS.ReadableStream;
  const ttyOut = { isTTY: true } as unknown as NodeJS.WritableStream;
  assert.equal(tuiAvailable(ttyIn, ttyOut), true);
});

test("a message shows the user line and the model's reply", async () => {
  const { home, sessionDir } = tempSession();
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      return modelReply("hello from the model");
    },
  };
  const harness = launch({ cwd: home, sessionDir, provider });
  try {
    harness.input.write("hi there\n");
    await waitFor(
      () => harness.text().includes("hi there") && harness.text().includes("hello from the model"),
      "the user line and the reply",
      harness.text,
    );
    harness.input.write("\x04");
    const { code } = await harness.done;
    assert.equal(code, 0);
  } finally {
    cleanup(home);
  }
});

test("a bash tool call shows as a card with the command and its result", async () => {
  const { home, sessionDir } = tempSession();
  const harness = launch({ cwd: home, sessionDir, provider: bashOnce("echo hello") });
  try {
    harness.input.write("run it\n");
    await waitFor(
      () => harness.text().includes("echo hello") && harness.text().includes("exit 0"),
      "the tool card with command and exit status",
      harness.text,
    );
    await waitFor(() => harness.text().includes("done"), "the final reply", harness.text);
    harness.input.write("\x04");
    const { code } = await harness.done;
    assert.equal(code, 0);
  } finally {
    cleanup(home);
  }
});

test("confirm mode asks y/n and denying leaves the file untouched", async () => {
  const { home, sessionDir } = tempSession();
  const file = path.join(home, "denied.txt");
  const command = `echo x > "${shellPath(file)}"`;
  const harness = launch({ cwd: home, sessionDir, provider: bashOnce(command) });
  try {
    harness.input.write("go\n");
    await waitFor(() => harness.text().includes("y/n"), "the approval prompt", harness.text);
    assert.equal(fs.existsSync(file), false);
    harness.input.write("n\n");
    await waitFor(() => harness.text().includes("已拒绝"), "the denial notice", harness.text);
    await waitFor(() => harness.text().includes("done"), "the final reply after denial", harness.text);
    assert.equal(fs.existsSync(file), false);
    harness.input.write("\x04");
    const { code } = await harness.done;
    assert.equal(code, 0);
  } finally {
    cleanup(home);
  }
});

test("confirm mode asks y/n and allowing runs the command", async () => {
  const { home, sessionDir } = tempSession();
  const file = path.join(home, "allowed.txt");
  const command = `echo x > "${shellPath(file)}"`;
  const harness = launch({ cwd: home, sessionDir, provider: bashOnce(command) });
  try {
    harness.input.write("go\n");
    await waitFor(() => harness.text().includes("y/n"), "the approval prompt", harness.text);
    assert.equal(fs.existsSync(file), false);
    harness.input.write("y\n");
    await waitFor(() => fs.existsSync(file), "the file the command writes", harness.text);
    await waitFor(() => harness.text().includes("exit 0"), "the tool result", harness.text);
    harness.input.write("\x04");
    const { code } = await harness.done;
    assert.equal(code, 0);
  } finally {
    cleanup(home);
  }
});

test("/mode autonomous: the same command runs without asking", async () => {
  const { home, sessionDir } = tempSession();
  const file = path.join(home, "autonomous.txt");
  const command = `echo x > "${shellPath(file)}"`;
  const harness = launch({ cwd: home, sessionDir, provider: bashOnce(command) });
  try {
    harness.input.write("/mode autonomous\n");
    await waitFor(() => harness.text().includes("autonomous"), "the mode switch", harness.text);
    const afterSwitch = harness.text().length;
    harness.input.write("go\n");
    await waitFor(() => fs.existsSync(file), "the file the command writes", harness.text);
    await waitFor(() => harness.text().includes("exit 0"), "the tool result", harness.text);
    assert.equal(harness.text().slice(afterSwitch).includes("y/n"), false, "no approval prompt in autonomous mode");
    harness.input.write("\x04");
    const { code } = await harness.done;
    assert.equal(code, 0);
  } finally {
    cleanup(home);
  }
});

test("slash commands: /help lists them, unknown ones hint, /exit returns 0", async () => {
  const { home, sessionDir } = tempSession();
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      throw new Error("the model must not be called by a slash command");
    },
  };
  const harness = launch({ cwd: home, sessionDir, provider });
  try {
    harness.input.write("/help\n");
    const commands = ["/help", "/exit", "/clear", "/mode", "/model", "/interrupt", "/cwd"];
    await waitFor(
      () => commands.every((command) => harness.text().includes(command)),
      "the help list",
      harness.text,
    );
    harness.input.write("/nope\n");
    await waitFor(() => harness.text().includes("未知命令"), "the unknown-command hint", harness.text);
    harness.input.write("/exit\n");
    const { code } = await harness.done;
    assert.equal(code, 0);
  } finally {
    cleanup(home);
  }
});

test("Ctrl+C interrupts the running turn and the session keeps taking input", async () => {
  const { home, sessionDir } = tempSession();
  let calls = 0;
  const provider: Provider = {
    async chat(
      _messages: ChatMessage[],
      _tools: unknown[],
      _cfg: Config,
      _onEvent?: (event: unknown) => void,
      opts?: ChatOpts,
    ): Promise<ModelReply> {
      calls += 1;
      if (calls === 1) {
        return new Promise<ModelReply>((_resolve, reject) => {
          const signal = opts?.signal;
          if (!signal || signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return modelReply("second reply");
    },
  };
  const harness = launch({ cwd: home, sessionDir, provider });
  try {
    harness.input.write("first message\n");
    await waitFor(() => harness.text().includes("first message"), "the turn to start", harness.text);
    await sleep(30);
    harness.input.write("\x03");
    await waitFor(() => harness.text().includes("已打断"), "the interrupt notice", harness.text);
    harness.input.write("second message\n");
    await waitFor(() => harness.text().includes("second reply"), "the next reply", harness.text);
    harness.input.write("\x04");
    const { code } = await harness.done;
    assert.equal(code, 0);
  } finally {
    cleanup(home);
  }
});

test("exiting leaves the alternate screen, shows the cursor, and restores raw mode", async () => {
  const { home, sessionDir } = tempSession();
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      return modelReply("unused");
    },
  };
  const harness = launch({ cwd: home, sessionDir, provider });
  try {
    await waitFor(() => harness.text().includes("\x1b[?1049h"), "the alternate screen to be entered", harness.text);
    harness.input.write("\x04");
    const { code } = await harness.done;
    assert.equal(code, 0);
    assert.ok(harness.text().includes("\x1b[?1049l"), "leaves the alternate screen");
    assert.ok(harness.text().includes("\x1b[?25h"), "shows the cursor again");
    assert.deepEqual(harness.input.rawModes, [true, false], "raw mode is set and then restored");
  } finally {
    cleanup(home);
  }
});

test("a model reply cannot smuggle escape sequences into the terminal", async () => {
  const { home, sessionDir } = tempSession();
  // OSC 52 writes the clipboard, OSC 0 retitles the window, CSI recolours text
  // and a bare CR rewrites a line that is already on screen.
  const hostile = "visible \x1b]52;c;QUJD\x07 \x1b]0;pwned\x07 \x1b[31mred\x1b[0m \rrewritten \x00\x7f";
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      return modelReply(hostile);
    },
  };
  const harness = launch({ cwd: home, sessionDir, provider });
  try {
    harness.input.write("hi\n");
    await waitFor(() => harness.text().includes("visible"), "the reply", harness.text);
    const frame = lastFrameBody(harness.text());
    assert.equal(
      /[\x00-\x08\x0b-\x1f\x7f]/.test(frame),
      false,
      `a control character reached the terminal: ${JSON.stringify(frame)}`,
    );
    assert.equal(harness.text().includes("\x07"), false, "no BEL anywhere in the stream");
    assert.ok(harness.text().includes("red"), "the printable text is still shown");
    assert.ok(harness.text().includes("rewritten"), "the carriage return became a line break, not an overwrite");
    harness.input.write("\x04");
    const { code } = await harness.done;
    assert.equal(code, 0);
  } finally {
    cleanup(home);
  }
});

test("tool output cannot smuggle escape sequences into the terminal", async () => {
  const { home, sessionDir } = tempSession();
  // bash really emits an OSC 52 clipboard write, a colour and a CR here; the
  // card must show the text without letting the control characters through.
  const command = "printf 'A\\033]52;c;QUJD\\007B\\033[31mC\\033[0m\\rD'";
  const harness = launch({ cwd: home, sessionDir, provider: bashOnce(command), mode: "autonomous" });
  try {
    harness.input.write("run it\n");
    await waitFor(() => harness.text().includes("exit 0"), "the tool card", harness.text);
    const frame = lastFrameBody(harness.text());
    assert.equal(
      /[\x00-\x08\x0b-\x1f\x7f]/.test(frame),
      false,
      `a control character reached the terminal: ${JSON.stringify(frame)}`,
    );
    assert.equal(harness.text().includes("\x07"), false, "no BEL anywhere in the stream");
    // "QUJDB" only exists in the output: the echoed command keeps the `\007` between them.
    assert.ok(harness.text().includes("QUJDB"), "the printable output is still shown");
    harness.input.write("\x04");
    const { code } = await harness.done;
    assert.equal(code, 0);
  } finally {
    cleanup(home);
  }
});

test("an untrusted folder refuses tools before asking", async () => {
  const { home, sessionDir } = tempSession();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-tui-untrusted-"));
  const file = path.join(work, "should-not-exist.txt");
  const command = `echo x > "${shellPath(file)}"`;
  const harness = launch({ cwd: work, sessionDir, provider: bashOnce(command) }, false);
  try {
    harness.input.write("go\n");
    await waitFor(() => harness.text().includes("尚未信任"), "the untrusted refusal notice", harness.text);
    await waitFor(() => harness.text().includes("done"), "the final reply after the refusal", harness.text);
    assert.equal(fs.existsSync(file), false, "an untrusted folder never runs the command");
    assert.equal(harness.text().includes("y/n"), false, "an untrusted folder never reaches the approval prompt");
    harness.input.write("\x04");
    const { code } = await harness.done;
    assert.equal(code, 0);
  } finally {
    cleanup(home, work);
  }
});

test("backspace deletes a whole emoji code point", async () => {
  const { home, sessionDir } = tempSession();
  const provider: Provider = {
    async chat(): Promise<ModelReply> {
      return modelReply("unused");
    },
  };
  const harness = launch({ cwd: home, sessionDir, provider });
  try {
    // One chunk: "a", the emoji, one backspace, "b". The emoji must go entirely.
    harness.input.write("a\u{1F600}\x7fb");
    await waitFor(
      () => lastFrameBody(harness.text()).includes("› ab"),
      "the emoji to be deleted by a single backspace",
      harness.text,
    );
    const frame = lastFrameBody(harness.text());
    assert.equal(frame.includes("\u{1F600}"), false, "the emoji is gone, not half of it");
    assert.equal(/[\ud800-\udfff]/.test(frame), false, "no unpaired surrogate is left behind");
    harness.input.write("\x04");
    const { code } = await harness.done;
    assert.equal(code, 0);
  } finally {
    cleanup(home);
  }
});
