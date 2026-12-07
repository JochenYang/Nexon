import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { startServer, type WebHub } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import { listShells } from "../src/pty.js";
import { Terminal } from "../src/terminal.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

/** These tests never run a model turn; a provider that refuses keeps it that way. */
class Idle implements Provider {
  async chat(_messages: ChatMessage[], _tools: unknown[], _cfg: unknown): Promise<ModelReply> {
    throw new Error("no turn is expected in the terminal tests");
  }
}

const local = listShells();
const posix = local.find((shell) => shell.kind === "bash" || shell.kind === "posix")?.id ?? null;
const skipPosix = posix ? false : "no POSIX shell is installed on this machine";

interface Frame {
  cursor: number;
  output: string;
  exit?: number;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let handle: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_resolve, reject) => {
    handle = setTimeout(() => reject(new Error("the stream timed out")), ms);
  });
  return Promise.race([promise, guard]).finally(() => { if (handle) clearTimeout(handle); });
}

/** The `data:` frames of a stream that is expected to end on its own. */
async function readUntilEnd(res: Response, timeoutMs: number): Promise<Frame[]> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const frames: Frame[] = [];
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      const next = await withTimeout(reader.read(), Math.max(1, deadline - Date.now()));
      if (next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
      let at: number;
      while ((at = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const line = block.split("\n").find((row) => row.startsWith("data: "));
        if (!line) continue;
        frames.push(JSON.parse(line.slice(6)) as Frame);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return frames;
}

interface Context {
  origin: string;
  token: string;
  headers: Record<string, string>;
  session: string;
  home: string;
  hub: WebHub;
}

async function withServer(run: (ctx: Context) => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-stream-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-project-"));
  const store = new SessionStore(home);
  const running = await startServer({ store, provider: new Idle() });
  const url = new URL(running.url);
  const origin = url.origin;
  const token = url.searchParams.get("token")!;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  try {
    const made = await (await fetch(`${origin}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ cwd: project }),
    })).json() as { id: string };
    assert.ok(made.id, "a session to hang the terminal on");
    await run({ origin, token, headers, session: made.id, home, hub: running.hub });
  } finally {
    running.hub.close();
    running.http.closeAllConnections();
    running.http.close();
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* Windows may hold the folder briefly */ }
  }
}

function startTerminal(ctx: Context, body: Record<string, unknown>): Promise<Response> {
  return fetch(`${ctx.origin}/api/workbench/terminal`, {
    method: "POST",
    headers: ctx.headers,
    body: JSON.stringify({ action: "start", session: ctx.session, ...body }),
  });
}

function sendInput(ctx: Context, id: string, text: string): Promise<Response> {
  return fetch(`${ctx.origin}/api/workbench/terminal`, {
    method: "POST",
    headers: ctx.headers,
    body: JSON.stringify({ action: "input", session: ctx.session, id, text }),
  });
}

/** Wait until the shell has written anything, so a stream opened now has output to flush its headers. */
async function waitForOutput(ctx: Context, id: string, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await (await fetch(
      `${ctx.origin}/api/workbench/terminals?session=${encodeURIComponent(ctx.session)}&id=${encodeURIComponent(id)}&after=0`,
      { headers: ctx.headers },
    )).json() as { items: { output: string }[] };
    if ((snap.items[0]?.output ?? "").length > 0) return;
    await delay(50);
  }
  throw new Error("timed out waiting for the shell to write anything");
}

function streamUrl(ctx: Context, id: string, after = 0): string {
  return `${ctx.origin}/api/workbench/terminals/stream?session=${encodeURIComponent(ctx.session)}`
    + `&id=${encodeURIComponent(id)}&after=${after}`;
}

const exitFrames = (frames: Frame[]): Frame[] => frames.filter((frame) => typeof frame.exit === "number");

test("two streams on one terminal both receive its exit and end; a late stream gets it at once", { skip: skipPosix }, async () => {
  await withServer(async (ctx) => {
    const made = await (await startTerminal(ctx, { shell: posix! })).json() as { id: string; cursor: number };
    await waitForOutput(ctx, made.id);

    // Both subscriptions are established before the shell ends.
    const first = await fetch(streamUrl(ctx, made.id), { headers: { Authorization: `Bearer ${ctx.token}` } });
    const second = await fetch(streamUrl(ctx, made.id), { headers: { Authorization: `Bearer ${ctx.token}` } });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    await delay(200);

    await sendInput(ctx, made.id, "exit 0\r");

    const [firstFrames, secondFrames] = await Promise.all([
      readUntilEnd(first, 20000),
      readUntilEnd(second, 20000),
    ]);
    for (const [name, frames] of [["first", firstFrames], ["second", secondFrames]] as const) {
      const exits = exitFrames(frames);
      assert.equal(exits.length, 1, `the ${name} stream hears the exit exactly once: ${JSON.stringify(frames.slice(-3))}`);
      assert.ok(exits[0].exit! >= 0, "the exit frame carries the shell's code");
    }

    // A stream opened after the shell ended must not wait for a ping that never comes.
    const late = await fetch(streamUrl(ctx, made.id), { headers: { Authorization: `Bearer ${ctx.token}` } });
    assert.equal(late.status, 200);
    const lateFrames = await readUntilEnd(late, 5000);
    const lateExits = exitFrames(lateFrames);
    assert.equal(lateExits.length, 1, "a stream opened on an exited terminal gets the exit frame immediately");
    assert.equal(lateExits[0].exit, exitFrames(firstFrames)[0].exit, "and the same code");
  });
});

test("a slow client still receives a large burst complete and in order", { skip: skipPosix }, async () => {
  await withServer(async (ctx) => {
    // The pipe shell writes plain output (a pty interleaves cursor escapes),
    // so a contiguous payload proves the stream neither dropped nor repeated a block.
    const term = new Terminal(ctx.home, ctx.session, "burst", { shell: posix! });
    ctx.hub.terminals.set(term.id, term);

    const payload = "x".repeat(2_000_000); // 2 MB
    const marker = "NEXONBURSTEND";
    const command = `node -e "process.stdout.write('x'.repeat(2000000))"; echo ${marker}\n`;

    // Something to flush the response's headers, so the stream is open before the burst.
    term.write("echo NEXONREADY\n");
    const readyDeadline = Date.now() + 20000;
    while (Date.now() < readyDeadline && !term.read(0).output.includes("NEXONREADY")) {
      await delay(50);
    }
    assert.ok(term.read(0).output.includes("NEXONREADY"), "the pipe shell is ready");

    const result = await new Promise<{ output: string; frames: Frame[] }>((resolve, reject) => {
      let settled = false;
      let request: http.ClientRequest;
      const timer = setTimeout(() => {
        settled = true;
        request.destroy();
        reject(new Error("the burst never arrived in full"));
      }, 40000);
      request = http.get(streamUrl(ctx, term.id), { headers: { Authorization: `Bearer ${ctx.token}` } }, (res) => {
        res.setEncoding("utf8");
        let buffer = "";
        let output = "";
        const frames: Frame[] = [];
        let pausedOnce = false;
        res.on("data", (chunk: string) => {
          buffer += chunk;
          let at: number;
          while ((at = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, at);
            buffer = buffer.slice(at + 2);
            const line = block.split("\n").find((row) => row.startsWith("data: "));
            if (!line) continue;
            const frame = JSON.parse(line.slice(6)) as Frame;
            frames.push(frame);
            output += frame.output;
          }
          // Hold the response while the shell floods it, so the server has to
          // pause forwarding instead of buffering the whole burst in memory.
          if (!pausedOnce) {
            pausedOnce = true;
            res.pause();
            term.write(command);
            setTimeout(() => res.resume(), 1500);
          }
          const from = output.indexOf(payload);
          if (!settled && from >= 0 && output.indexOf(marker, from + payload.length) >= 0) {
            settled = true;
            clearTimeout(timer);
            request.destroy();
            resolve({ output, frames });
          }
        });
      });
      request.on("error", (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });

    const from = result.output.indexOf(payload);
    assert.ok(from >= 0, "the whole 2 MB payload arrived");
    assert.equal(result.output.indexOf(payload, from + 1), -1, "no part of the burst was sent twice");
    assert.equal(result.output.slice(from + payload.length, from + payload.length + marker.length), marker,
      "the output after the burst arrived in order, immediately after it");

    const dataFrames = result.frames.filter((frame) => typeof frame.exit !== "number");
    for (let i = 1; i < dataFrames.length; i++) {
      assert.ok(dataFrames[i].cursor > dataFrames[i - 1].cursor,
        `frames are in cursor order: ${dataFrames[i - 1].cursor} then ${dataFrames[i].cursor}`);
    }
  });
});
