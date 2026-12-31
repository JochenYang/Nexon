/**
 * `connector_cli`: run a connected vendor CLI (Feishu, WeCom, DingTalk, Tencent Meeting) directly
 * as a tool so a signed-in connector is usable without relying on the shell PATH or a skill first.
 *
 * The tool takes a connector id and argv tokens; it never goes through a shell. It refuses when
 * the connector is disabled or its managed CLI is not installed, and reports the exit code plus
 * bounded output so the model can tell success from failure.
 */
import { connectorEntry } from "../connectors/catalog.js";
import { listConnectorInstances } from "../connectors/store.js";
import {
  LARK_CLI_SPEC,
  WECOM_CLI_SPEC,
  DINGTALK_CLI_SPEC,
  TMEET_CLI_SPEC,
  runCliCommand,
  resolveCliExecutable,
  type CliConnectorSpec,
} from "../connectors/cli.js";

const MAX_OUTPUT_CHARS = 60_000;

export const CONNECTOR_CLI_TOOL = {
  type: "function",
  function: {
    name: "connector_cli",
    description:
      "Run a connected vendor CLI (飞书、企业微信、钉钉、腾讯会议、连接器; lark, feishu, wecom, dingtalk, tencent-meeting): connector is feishu, wecom, dingtalk or "
      + "tencent-meeting; args are the CLI arguments as separate tokens (e.g. [\"mail\",\"search\",\"--help\"]). "
      + "Check the CLI's own --help or schema first; use it for tasks about the connected service.",
    parameters: {
      type: "object",
      properties: {
        connector: { type: "string", enum: ["feishu", "wecom", "dingtalk", "tencent-meeting"] },
        args: { type: "array", items: { type: "string" }, description: "Arguments passed to the vendor CLI, one per token." },
      },
      required: ["connector", "args"],
    },
  },
};

export interface ConnectorCliOptions {
  home: string;
  workdir?: string;
}

export interface ConnectorCliOutcome {
  ok: boolean;
  text: string;
}

export function connectorCliSpec(connectorId: string): CliConnectorSpec | undefined {
  if (connectorId === "feishu") return LARK_CLI_SPEC;
  if (connectorId === "wecom") return WECOM_CLI_SPEC;
  if (connectorId === "dingtalk") return DINGTALK_CLI_SPEC;
  if (connectorId === "tencent-meeting") return TMEET_CLI_SPEC;
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export async function runConnectorCliTool(rawArgs: unknown, options: ConnectorCliOptions): Promise<ConnectorCliOutcome> {
  const args = asRecord(rawArgs);
  const connector = typeof args.connector === "string" ? args.connector : "";
  const spec = connectorCliSpec(connector);
  if (!spec) {
    return { ok: false, text: "[connector_cli] connector 必须是 feishu、wecom、dingtalk 或 tencent-meeting。" };
  }
  if (!Array.isArray(args.args) || !args.args.every((item) => typeof item === "string")) {
    return { ok: false, text: "[connector_cli] args 必须是字符串数组。" };
  }
  const argv = (args.args as string[]).map((item) => item.trim()).filter((item) => item.length > 0);
  if (argv.length === 0 || argv.length > 100) {
    return { ok: false, text: "[connector_cli] args 不能为空，且不超过 100 个。" };
  }
  const instance = listConnectorInstances(options.home).find((item) => item.connectorId === connector);
  if (!instance || !instance.enabled) {
    const name = connectorEntry(connector)?.name["zh-CN"] ?? connector;
    return { ok: false, text: `[connector_cli] ${name} 连接器未启用或未连接；请在「设置 → 连接器」中连接。` };
  }
  // Match the connection criterion: a managed install or the program on PATH are both usable;
  // a missing executable comes back from the run as a clear failure.
  const resolved = resolveCliExecutable(spec, options.home);
  const result = await runCliCommand(spec, resolved.executable, argv, {
    ...(options.workdir ? { cwd: options.workdir } : {}),
  });
  if (result.code === null && !result.stdout && /ENOENT|not found|无法执行/i.test(result.stderr)) {
    const name = connectorEntry(connector)?.name["zh-CN"] ?? connector;
    return { ok: false, text: `[connector_cli] ${name} 的 ${spec.program} 无法启动；请检查安装或重新连接。` };
  }
  const combined = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
  const clipped = combined.length > MAX_OUTPUT_CHARS
    ? `${combined.slice(0, MAX_OUTPUT_CHARS)}\n…（输出已截断，共 ${combined.length} 字符）`
    : combined;
  if (result.code === 0) {
    return { ok: true, text: clipped || `[connector_cli] ${spec.program} 退出码 0（无输出）。` };
  }
  return {
    ok: false,
    text: `[connector_cli] ${spec.program} 退出码 ${result.code === null ? "无" : result.code}${clipped ? `：\n${clipped}` : ""}`,
  };
}

const READ_COMMANDS = new Set(["auth", "config", "whoami", "doctor", "help", "version"]);

/** Explicit read-only command prefixes per connector; anything else counts as a write. */
const READ_PATHS: Record<string, readonly string[]> = {
  feishu: ["auth status", "auth --help", "config show"],
  wecom: ["auth show", "mail search", "mail get"],
  dingtalk: ["auth status"],
  "tencent-meeting": ["auth status"],
};

/** Rough read/write classification for the permission gate: unknown commands count as writes. */
export function connectorCliArgsAreRead(args: readonly string[], connector?: string): boolean {
  // Normalise exactly like the tool runner does (trim and drop blanks), and also inspect every
  // whitespace-separated word so an argument like " send " cannot slip past the write check.
  const normalized = args.map((arg) => arg.trim()).filter((arg) => arg.length > 0);
  if (normalized.length === 0) return false;
  const tokens = normalized.flatMap((arg) => arg.toLowerCase().split(/\s+/)).filter(Boolean);
  // A write-looking command is never read, even when a help flag is attached.
  if (tokens.some((token) => WRITE_WORDS.test(token.replace(/^\+/, "")))) return false;
  if (normalized.some((arg) => ["--help", "-h", "--version", "-V", "--schema", "--doc"].includes(arg))) {
    return true;
  }
  if (tokens.length === 0) return false;
  const joined = tokens.join(" ");
  const paths = connector ? READ_PATHS[connector] ?? [] : [];
  // Only an exact whitelisted command (optionally with flags) is a read. A generic read word
  // buried among arguments does not count.
  const allowed = paths.some((p) => {
    if (joined !== p && !joined.startsWith(`${p} `)) return false;
    const rest = joined.slice(p.length).trim();
    return rest === "" || rest.split(/\s+/).every((part) => part.startsWith("-"));
  });
  if (allowed) return true;
  // Domain discovery without a subcommand (e.g. `mail --help`) is handled by the flag branch above.
  return tokens.length === 1 && READ_COMMANDS.has(tokens[0]!);
}

const WRITE_WORDS = /^(send|create|update|delete|remove|upload|import|reply|forward|cancel|set|add|move|rename|share|grant|revoke|mark|complete|init|logout|write|edit|submit|approve|reject|patch|post|put|publish|comment|like|pin|archive|download|enable|disable)$/;
