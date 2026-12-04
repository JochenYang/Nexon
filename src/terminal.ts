import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";

export interface TerminalSnapshot {
  id: string;
  name: string;
  output: string;
  cursor: number;
  cwd: string;
  exit: number | null;
  reset: boolean;
}

/**
 * A shell in the session's folder, for the page's terminal panel. It has no
 * pty (Node has none built in), so line editing and full-screen programs are
 * the page's own; plain commands and their output work.
 */
export class Terminal {
  readonly id = crypto.randomBytes(6).toString("hex");
  name: string;
  readonly cwd: string;
  readonly owner: string;
  private chunks: string[] = [];
  private child: ChildProcess;
  private exited: number | null = null;

  constructor(cwd: string, owner: string, name = "") {
    this.cwd = cwd;
    this.owner = owner;
    this.name = String(name).slice(0, 60);
    this.child = spawn("bash", ["-l"], {
      cwd,
      env: { ...process.env, TERM: "xterm-256color", NEXON_SESSION: owner },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child.stdout?.on("data", (d) => this.push(d.toString()));
    this.child.stderr?.on("data", (d) => this.push(d.toString()));
    this.child.on("exit", (code) => { this.exited = code ?? 0; });
    this.child.on("error", (err) => this.push(`bash spawn error: ${err.message}\r\n`));
  }

  private push(text: string): void {
    if (!text) return;
    this.chunks.push(text);
    // Keep the ring bounded: the page polls from its own cursor and only needs the tail.
    if (this.chunks.length > 4000) this.chunks.splice(0, this.chunks.length - 3000);
  }

  write(text: string): void {
    if (this.exited !== null) return;
    // The page sends a carriage return for Enter, as a terminal would; a pipe has no line discipline to turn it
    // into the newline bash reads.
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
  }
}
