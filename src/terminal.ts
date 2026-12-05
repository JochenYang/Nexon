import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { resolveShell, type TerminalListener } from "./pty.js";
import { withPrompt } from "./shell-prompt.js";

export interface TerminalSnapshot {
  id: string;
  name: string;
  output: string;
  cursor: number;
  cwd: string;
  exit: number | null;
  reset: boolean;
}

export interface TerminalOptions {
  shell?: string;
  /** Whether Nexon's coloured prompt is written into the shell; tests that read the raw output turn it off. */
  prompt?: boolean;
  /** How the shell process is started. Tests replace it to fail without a real child. */
  spawn?: typeof spawn;
}

/**
 * A shell in the session's folder, for the page's terminal panel. It has no
 * pty (Node has none built in), so line editing and full-screen programs are
 * the page's own; plain commands and their output work. It starts the same
 * shell the pty would, so the panel's picker means the same thing on both.
 */
export class Terminal {
  readonly id = crypto.randomBytes(6).toString("hex");
  name: string;
  readonly cwd: string;
  readonly owner: string;
  onExit?: (code: number) => void;
  private chunks: string[] = [];
  private listeners = new Set<TerminalListener>();
  private child: ChildProcess;
  private exited: number | null = null;

  constructor(cwd: string, owner: string, name = "", opts: TerminalOptions = {}) {
    this.cwd = cwd;
    this.owner = owner;
    this.name = String(name).slice(0, 60);
    const shell = withPrompt(resolveShell(opts?.shell), opts?.prompt !== false);
    const start = opts.spawn ?? spawn;
    this.child = start(shell.file, shell.args, {
      cwd,
      env: { ...process.env, TERM: "xterm-256color", NEXON_SESSION: owner },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child.stdout?.on("data", (d) => this.push(d.toString()));
    this.child.stderr?.on("data", (d) => this.push(d.toString()));
    this.child.on("exit", (code) => this.reportExit(code ?? 0));
    this.child.on("error", (err) => {
      this.push(`${shell.file} spawn error: ${err.message}\r\n`);
      // A shell that never started is a terminal that ended: the page waits for
      // the exit frame to notice, so a message alone would leave it streaming.
      this.reportExit(1);
    });
  }

  /** Mark the terminal ended and tell the subscriber once, whatever ended it first. */
  private reportExit(code: number): void {
    if (this.exited !== null) return;
    this.exited = code;
    this.onExit?.(code);
  }

  private push(text: string): void {
    if (!text) return;
    this.chunks.push(text);
    // Keep the ring bounded: the page polls from its own cursor and only needs the tail.
    if (this.chunks.length > 4000) this.chunks.splice(0, this.chunks.length - 3000);
    const cursor = this.chunks.length;
    for (const listener of this.listeners) {
      try {
        listener(text, cursor);
      } catch {
        // A subscriber's own failure must not stop the shell's output from being read.
      }
    }
  }

  /** Hear every block the shell writes from now on; the returned function unsubscribes. */
  onData(listener: TerminalListener): () => void {
    if (typeof listener !== "function") throw new TypeError("A terminal data listener must be a function.");
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  write(text: string): void {
    if (this.exited !== null) return;
    // The page sends a carriage return for Enter, as a terminal would; a pipe has no line discipline to turn it
    // into the newline a shell reads.
    this.child.stdin?.write(text.replace(/\r\n/g, "\n").replace(/\r/g, "\n"));
  }

  /** Nothing to resize without a pty; the page's own screen keeps its shape. */
  resize(): void {}

  read(after = 0): TerminalSnapshot {
    const start = Math.max(0, Math.min(after, this.chunks.length));
    return {
      id: this.id,
      name: this.name,
      output: this.chunks.slice(start).join(""),
      cursor: this.chunks.length,
      cwd: this.cwd,
      exit: this.exited,
      reset: false,
    };
  }

  running(): boolean {
    return this.exited === null;
  }

  close(): void {
    try { this.child.kill(); } catch { /* already gone */ }
    this.listeners.clear();
  }
}
