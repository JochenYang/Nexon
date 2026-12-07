import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import { listShells } from "../src/pty.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

/** The page's own path never runs a turn in these tests; a provider that refuses keeps it that way. */
class Idle implements Provider {
  async chat(_messages: ChatMessage[], _tools: unknown[], _cfg: unknown): Promise<ModelReply> {
    throw new Error("no turn is expected in the terminal tests");
  }
}

const local = listShells();
const posix = local.find((shell) => shell.kind === "bash" || shell.kind === "posix")?.id ?? null;
const pwsh = local.some((shell) => shell.id === "pwsh") ? "pwsh" : null;

interface Frame {
  cursor: number;
  output: string;
  exit?: number;
}

/** A read that fails instead of hanging, and leaves no timer behind. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let handle: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_resolve, reject) => {
    handle = setTimeout(() => reject(new Error("the stream timed out")), ms);
  });
  return Promise.race([promise, guard]).finally(() => { if (handle) clearTimeout(handle); });
}

/** Read `data:` frames from an SSE route until `done` accepts one; always cancels the stream. */
async function streamFrames(
  url: string,
  token: string,
  done: (frame: Frame) => boolean,
  timeoutMs = 20000,
): Promise<Frame[]> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200, "the stream route answers 200 for a live terminal");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const frames: Frame[] = [];
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const next = await withTimeout(reader.read(), Math.max(1, deadline - Date.now()));
      if (next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
      let at: number;
      while ((at = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const line = block.split("\n").find((row) => row.startsWith("data: "));
        if (!line) continue;
        const frame = JSON.parse(line.slice(6)) as Frame;
        frames.push(frame);
        if (done(frame)) return frames;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return frames;
}

async function withServer<T>(run: (ctx: {
  origin: string;
  token: string;
  headers: Record<string, string>;
  session: string;
  /** The service's home, where its settings file is. */
  home: string;
}) => Promise<T>): Promise<T> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-shells-"));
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
    return await run({ origin, token, headers, session: made.id, home });
  } finally {
    running.hub.close();
    // Keep-alive sockets from the fetches above would hold the server open.
    running.http.closeAllConnections();
    running.http.close();
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* Windows may hold the folder briefly */ }
  }
}

function startTerminal(
  ctx: { origin: string; headers: Record<string, string>; session: string },
  body: Record<string, unknown>,
): Promise<Response> {
  return fetch(`${ctx.origin}/api/workbench/terminal`, {
    method: "POST",
    headers: ctx.headers,
    body: JSON.stringify({ action: "start", session: ctx.session, ...body }),
  });
}

test("GET workbench/shells lists this machine's shells and names the default", async () => {
  await withServer(async (ctx) => {
    const res = await fetch(`${ctx.origin}/api/workbench/shells`, { headers: ctx.headers });
    assert.equal(res.status, 200);
    const data = await res.json() as { shells: { id: string; label: string; kind: string }[]; default: string };
    assert.ok(data.shells.length > 0, "at least one shell is reported");
    assert.deepEqual(data.shells.map((shell) => shell.id), local.map((shell) => shell.id),
      "the route reports exactly the shells discovery found, in the same order");
    for (const shell of data.shells) {
      assert.ok(shell.id && shell.label && shell.kind, `${shell.id} carries an id, a label and a kind`);
      assert.equal("file" in shell, false, "the picker gets ids, not paths");
    }
    assert.equal(data.default, data.shells[0].id, "the default is the first entry");
    if (local.some((shell) => shell.id === "pwsh")) {
      assert.equal(data.default, "pwsh", "PowerShell 7 is the default where it is installed");
    }
  });
});

test("a terminal starts with the shell the caller asked for", { skip: posix ? false : "no POSIX shell is installed" }, async () => {
  await withServer(async (ctx) => {
    const started = await startTerminal(ctx, { shell: posix!, name: "chosen" });
    assert.equal(started.status, 200);
    const made = await started.json() as { id: string; cursor: number; output: string };
    assert.ok(made.id, "the started terminal has an id");

    // The chosen shell runs its own commands: a POSIX-only substitution comes back expanded.
    await fetch(`${ctx.origin}/api/workbench/terminal`, {
      method: "POST",
      headers: ctx.headers,
      body: JSON.stringify({ action: "input", session: ctx.session, id: made.id, text: 'echo "NEXON""CHOSEN:"$(echo yes)"END"\r' }),
    });
    const deadline = Date.now() + 20000;
    let output = "";
    while (Date.now() < deadline && !output.includes("NEXONCHOSEN:yesEND")) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const snap = await (await fetch(
        `${ctx.origin}/api/workbench/terminals?session=${encodeURIComponent(ctx.session)}&id=${encodeURIComponent(made.id)}&after=0`,
        { headers: ctx.headers },
      )).json() as { items: { output: string; cursor: number }[] };
      output = snap.items[0]?.output ?? "";
    }
    assert.ok(output.includes("NEXONCHOSEN:yesEND"),
      `the chosen shell ran the command: ${JSON.stringify(output.slice(-400))}`);
  });
});

test("a terminal started with pwsh runs PowerShell 7, not Windows PowerShell", { skip: pwsh ? false : "pwsh is not installed" }, async () => {
  await withServer(async (ctx) => {
    const started = await startTerminal(ctx, { shell: pwsh! });
    assert.equal(started.status, 200);
    const made = await started.json() as { id: string };
    await fetch(`${ctx.origin}/api/workbench/terminal`, {
      method: "POST",
      headers: ctx.headers,
      body: JSON.stringify({
        action: "input", session: ctx.session, id: made.id,
        text: 'Write-Output "NEXON-PS-$($PSVersionTable.PSEdition)"\r',
      }),
    });
    const deadline = Date.now() + 20000;
    let output = "";
    // The echoed command carries the unexpanded text, so only a real expansion can match here.
    while (Date.now() < deadline && !/NEXON-PS-(Core|Desktop)/.test(output)) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const snap = await (await fetch(
        `${ctx.origin}/api/workbench/terminals?session=${encodeURIComponent(ctx.session)}&id=${encodeURIComponent(made.id)}&after=0`,
        { headers: ctx.headers },
      )).json() as { items: { output: string }[] };
      output = snap.items[0]?.output ?? "";
    }
    assert.ok(output.includes("NEXON-PS-Core"),
      `pwsh reports the Core edition: ${JSON.stringify(output.slice(-400))}`);
  });
});

test("an unknown shell id is refused with a readable error", async () => {
  await withServer(async (ctx) => {
    const res = await startTerminal(ctx, { shell: "not-a-shell" });
    assert.equal(res.status, 400);
    const data = await res.json() as { error: string };
    assert.match(data.error, /not-a-shell/, "the error names the shell that was asked for");
    assert.match(data.error, new RegExp(local[0].id), "the error names the shells that are available");
  });
});

test("the stream delivers output as the shell writes it", { skip: posix ? false : "no POSIX shell is installed" }, async () => {
  await withServer(async (ctx) => {
    const started = await startTerminal(ctx, { shell: posix! });
    const made = await started.json() as { id: string; cursor: number };
    const streamUrl = `${ctx.origin}/api/workbench/terminals/stream?session=${encodeURIComponent(ctx.session)}`
      + `&id=${encodeURIComponent(made.id)}&after=${made.cursor}`;

    const frames = streamFrames(streamUrl, ctx.token, (frame) => frame.output.includes("NEXONSTREAM"));
    // Give the stream a moment to open before the shell writes, so the frame has to come from the subscription.
    await new Promise((resolve) => setTimeout(resolve, 200));
    await fetch(`${ctx.origin}/api/workbench/terminal`, {
      method: "POST",
      headers: ctx.headers,
      body: JSON.stringify({ action: "input", session: ctx.session, id: made.id, text: 'echo "NEXON""STREAM""MARK"\r' }),
    });

    const got = await frames;
    const hit = got.find((frame) => frame.output.includes("NEXONSTREAMMARK"));
    assert.ok(hit, `a frame carried the marker: ${JSON.stringify(got.slice(-3))}`);
    assert.ok(Number.isInteger(hit.cursor) && hit.cursor > made.cursor, "the frame carries the cursor after the block");

    // The snapshot route still answers, and closing the stream left the shell running.
    const snap = await (await fetch(
      `${ctx.origin}/api/workbench/terminals?session=${encodeURIComponent(ctx.session)}&id=${encodeURIComponent(made.id)}&after=0`,
      { headers: ctx.headers },
    )).json() as { items: { output: string; exit: number | null }[] };
    assert.equal(snap.items.length, 1, "the snapshot route still reports the terminal");
    assert.equal(snap.items[0].exit, null, "a disconnected stream does not stop the shell");
    assert.ok(snap.items[0].output.includes("NEXONSTREAMMARK"), "the snapshot carries the same output");
  });
});

test("the stream route refuses a terminal that does not exist", async () => {
  await withServer(async (ctx) => {
    const res = await fetch(
      `${ctx.origin}/api/workbench/terminals/stream?session=${encodeURIComponent(ctx.session)}&id=nope&after=0`,
      { headers: ctx.headers },
    );
    assert.equal(res.status, 404);
  });
});

test("the shell chosen in settings is kept, refused when it is not on this machine, and starts the next terminal", async () => {
  // The choice differs from the first shell, so a terminal that asks for none has to follow it.
  const other = local.find((shell) => shell.id !== local[0]?.id)?.id ?? null;
  await withServer(async (ctx) => {
    const set = (value: unknown) => fetch(`${ctx.origin}/api/settings`, {
      method: "POST", headers: ctx.headers, body: JSON.stringify({ key: "terminal_shell", value }),
    });

    const refused = await set("no-such-shell");
    assert.equal(refused.status, 400, "a shell this machine does not have is refused");
    // The snapshot names an unset choice as an empty string.
    const afterRefusal = (await (await fetch(`${ctx.origin}/api/settings`, { headers: ctx.headers })).json() as { values: Record<string, unknown> }).values.terminal_shell;
    assert.ok(afterRefusal === "" || afterRefusal === undefined || afterRefusal === null, `a refused choice is not stored (saw ${JSON.stringify(afterRefusal)})`);
    const refusedFile = path.join(ctx.home, "settings.json");
    assert.equal(fs.existsSync(refusedFile) ? (JSON.parse(fs.readFileSync(refusedFile, "utf8")) as Record<string, unknown>).terminal_shell : undefined, undefined,
      "a refused choice never reaches the settings file");

    if (other) {
      const chosen = await set(other);
      assert.equal(chosen.status, 200);
      const saved = JSON.parse(fs.readFileSync(path.join(ctx.home, "settings.json"), "utf8")) as Record<string, unknown>;
      assert.equal(saved.terminal_shell, other, "the choice is in the settings file");
      const started = await startTerminal(ctx, {});
      assert.equal(started.status, 200);
      const made = await started.json() as { id: string; shell?: string | null };
      assert.equal(made.shell, other, "a terminal that asks for no shell runs the one chosen in settings");
    }

    const cleared = await set(null);
    assert.equal(cleared.status, 200, "the choice can be cleared");
    const saved = JSON.parse(fs.readFileSync(path.join(ctx.home, "settings.json"), "utf8")) as Record<string, unknown>;
    assert.ok(saved.terminal_shell === undefined, "a cleared choice leaves the settings file");
  });
});

test("a shell that was chosen in settings and has since been uninstalled does not stop new terminals", async () => {
  await withServer(async (ctx) => {
    // Written to the file the way an earlier run left it: the settings route refuses an id this
    // machine does not have, so the choice predates the shell going away.
    fs.writeFileSync(path.join(ctx.home, "settings.json"), JSON.stringify({ terminal_shell: "uninstalled-shell" }), "utf8");
    const started = await startTerminal(ctx, {});
    assert.equal(started.status, 200, "a terminal still starts");
    const made = await started.json() as { id: string; shell?: string | null };
    assert.equal(made.shell, local[0]?.id, "the machine's first shell runs instead of the one that is gone");
    // A shell asked for by name is a request, and is still refused when it cannot be met.
    const asked = await startTerminal(ctx, { shell: "uninstalled-shell" });
    assert.equal(asked.status, 400, "a shell asked for by name is refused when it is not there");
  });
});
