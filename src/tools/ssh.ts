/**
 * Dedicated remote-host tools for sessions with one or more SSH bindings.
 *
 * The ordinary bash/read/write tools always use the session's default host. These three tools add
 * a `host` argument so the model can reach any host bound to the conversation; omitting `host`
 * falls back to the default host. A `host` may be the connection's saved id, its display name, or
 * its ssh alias (with or without `user@`).
 */

import type { SshTarget } from "../ssh-transport.js";
import { runSshCommand } from "../ssh-transport.js";
import { runRemoteRead, runRemoteWrite } from "./remote-fs.js";
import type { BuiltinToolOutcome } from "./index.js";

function definition(name: string, description: string, properties: Record<string, unknown>, required: string[]) {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: { type: "object", properties, required, additionalProperties: false },
    },
  };
}

const HOST = { type: "string", description: "Bound host to use: connection name, id, or ssh alias. Omit for the default host." };

export function SSH_EXEC_TOOL(): unknown {
  return definition("ssh_exec", "Run a shell command on one of this conversation's SSH hosts. Omit host to use the default host.", {
    command: { type: "string", description: "Command line to run on the remote host" },
    host: HOST,
    description: { type: "string", description: "Short description of what the command does" },
    timeout_s: { type: "number", description: "Timeout in seconds" },
  }, ["command"]);
}

export function SSH_READ_TOOL(): unknown {
  return definition("ssh_read", "Read lines of a file on one of this conversation's SSH hosts. The path must stay inside that host's working folder.", {
    path: { type: "string", description: "File path relative to the host's working folder (or inside it)" },
    host: HOST,
    offset: { type: "number", description: "First line to read (1-based, default 1)" },
    limit: { type: "number", description: "Maximum number of lines" },
  }, ["path"]);
}

export function SSH_WRITE_TOOL(): unknown {
  return definition("ssh_write", "Write a whole text file on one of this conversation's SSH hosts. The path must stay inside that host's working folder.", {
    path: { type: "string", description: "File path relative to the host's working folder (or inside it)" },
    content: { type: "string", description: "Full new contents of the file" },
    host: HOST,
  }, ["path", "content"]);
}

export const SSH_TOOL_NAMES = new Set(["ssh_exec", "ssh_read", "ssh_write"]);

function argRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
}

function hostKey(target: SshTarget): string {
  return (target.id ?? "").toLowerCase();
}

/** Resolves the host argument (or the default) against the session's current bindings. */
export function resolveSshHost(targets: SshTarget[], host: unknown): { target?: SshTarget; error?: string } {
  if (targets.length === 0) return { error: "No SSH host is bound to this conversation." };
  const wanted = typeof host === "string" ? host.trim().toLowerCase() : "";
  if (!wanted) {
    const fallback = targets.find((row) => row.isDefault) ?? targets[0]!;
    return { target: fallback };
  }
  const match = targets.find((row) => hostKey(row) === wanted
    || (row.name ?? "").toLowerCase() === wanted
    || row.alias.toLowerCase() === wanted
    || row.alias.replace(/^[^@]+@/, "").toLowerCase() === wanted);
  if (!match) {
    const names = targets.map((row) => row.name ?? row.alias).join(", ");
    return { error: `No bound SSH host matches "${String(host)}". Bound hosts: ${names}.` };
  }
  return { target: match };
}

export async function runSshTool(
  name: string,
  args: unknown,
  targets: SshTarget[],
  signal?: AbortSignal,
): Promise<BuiltinToolOutcome> {
  const row = argRecord(args);
  const resolved = resolveSshHost(targets, row.host);
  if (!resolved.target) return { ok: false, text: `[${name}] ${resolved.error ?? "no SSH host is available."}` };
  const target = resolved.target;
  const label = target.name ?? target.alias;
  if (name === "ssh_read") return runRemoteRead(target, { path: row.path, offset: row.offset, limit: row.limit });
  if (name === "ssh_write") return runRemoteWrite(target, { path: row.path, content: row.content });
  if (name !== "ssh_exec") return { ok: false, text: `[${name}] unknown tool.` };
  const command = typeof row.command === "string" ? row.command.trim() : "";
  if (!command) return { ok: false, text: "[ssh_exec] command is required." };
  const timeoutS = typeof row.timeout_s === "number" && Number.isFinite(row.timeout_s) && row.timeout_s > 0 ? row.timeout_s : undefined;
  const result = await runSshCommand(target.alias, target.remoteCwd, command, {
    ...(target.port ? { port: target.port } : {}),
    ...(target.identityFile ? { identityFile: target.identityFile } : {}),
    ...(target.password ? { password: target.password } : {}),
    ...(target.shell ? { shell: target.shell } : {}),
    ...(timeoutS ? { timeoutMs: timeoutS * 1000 } : {}),
    ...(signal ? { signal } : {}),
  });
  const output = [result.stdout, result.stderr].filter((part) => part.trim()).join("\n").trim();
  if (result.outcome !== "completed") {
    return {
      ok: false,
      text: `[ssh_exec] ${label} (${target.alias}): ${result.outcome}${result.detail ? `: ${result.detail}` : ""}${output ? `\n${output}` : ""}`,
    };
  }
  const ok = result.exitCode === 0;
  return {
    ok,
    text: `${output || (ok ? "(no output)" : "")}${ok ? "" : `\n[ssh_exec] ${label}: exit ${result.exitCode ?? "?"}`}`,
  };
}
