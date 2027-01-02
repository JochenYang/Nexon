"use client";

/**
 * Tools: what this folder offers the model, and what Nexon keeps on this machine. The page is a
 * strip of cards that each name one part — web search, MCP servers, tools, skills, hooks — and
 * show that part alone, so nothing has to be scrolled past to reach a setting.
 */

import { Fragment, useEffect, useRef, useState } from "react";
import { BookOpen, ChevronRight, Server, Webhook, Wrench, type LucideIcon } from "lucide-react";
import { api, type AgentImportSource, type ApprovalGrantRow, type HookRow, type McpServerRow, type Overview, type SessionApprovalGrantRow, type SessionRow, type SessionState, type TrashRow } from "../../api";
import { Button } from "@/components/motion/button";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";
import { Alert, AlertContent, AlertDescription, AlertIcon, AlertTitle } from "@/components/motion/alert";
import { Switch } from "@/components/motion/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Textarea } from "@/components/motion/textarea";
import { cn } from "@/lib/utils";
import { handleTabListKeyDown } from "@/lib/tabs-keyboard";
import { ActionButton, Card, ConfirmButton, Empty, Field, Input, Row, useScrollRestore, Value } from "../shared";
import { DeveloperCard } from "./general";
import { BranchesCard } from "./branches";
import { useSettingsStrings, type SettingsTranslate } from "../use-settings-strings";

type McpData = Awaited<ReturnType<typeof api.mcp>>;
type SkillsData = Awaited<ReturnType<typeof api.skills>>;
type SkillRow = SkillsData["skills"][number];
type HooksData = Awaited<ReturnType<typeof api.hooks>>;

const STATE_LABELS: Record<string, string> = {
  starting: "stateStarting",
  ready: "stateReady",
  failed: "stateFailed",
  stopped: "stateStopped",
};

/** The events a hook can run on, in the service's own order; the service ignores any other name. */
const HOOK_EVENTS = [
  "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "TurnEnd",
  "SubagentStop", "PreCompact", "Stop", "SessionEnd",
] as const;

/** The reason a request gave, as one line for a card to show. */
function why(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The name of a source as the page shows it: the user's own, this folder's, a plugin or a connector. */
function sourceLabel(source: string, t: SettingsTranslate): string {
  if (source === "builtin") return t("sourceBuiltin");
  if (source === "plugin") return t("sourcePlugin");
  if (source === "connector") return t("sourceConnector");
  return source === "project" ? t("sourceProject") : t("sourceUser");
}

/** What a card shows when its read failed: the reason, in place of an empty list. */
function ReadFailed({ reason }: { reason: string }) {
  const { t } = useSettingsStrings();
  return (
    <Alert data-testid="tools-failure" variant="destructive">
      <AlertIcon />
      <AlertContent>
        <AlertTitle>{t("toolsReadFailed")}</AlertTitle>
        <AlertDescription>{reason}</AlertDescription>
      </AlertContent>
    </Alert>
  );
}

/** The failure of an action the page tried, under the card it belongs to. */
function Problem({ reason, title, testId }: { reason: string; title: string; testId: string }) {
  return (
    <Alert data-testid={testId} variant="destructive">
      <AlertIcon />
      <AlertContent>
        <AlertTitle>{title}</AlertTitle>
        <AlertDescription>{reason}</AlertDescription>
      </AlertContent>
    </Alert>
  );
}

/** A file input no one sees; a button with the given text presses it. */
function FilePicker({ label, testId, disabled, onPick }: {
  label: string;
  testId: string;
  disabled?: boolean;
  onPick: (file: File) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        data-testid={testId}
        accept=".json,application/json"
        className="hidden"
        onChange={(event) => {
          const picked = event.target.files?.[0];
          // The same file can be chosen again after it was removed, so the field starts empty.
          event.target.value = "";
          if (picked) onPick(picked);
        }}
      />
      <Button variant="outline" size="sm" disabled={disabled} onClick={() => input.current?.click()}>
        {label}
      </Button>
    </>
  );
}

// ---------------------------------------------------------------------------
// MCP servers
// ---------------------------------------------------------------------------

/** The form's fields, as text; what a server is made of is built from them on save. */
type McpForm = {
  type: "stdio" | "http";
  command: string;
  args: string;
  env: string;
  cwd: string;
  url: string;
  headers: string;
};

/** A server being added or edited: `original` is null for a new one. */
type McpEditor = {
  name: string;
  original: string | null;
  mode: "form" | "json";
  /** The configuration as it was read, with whatever keys the form does not know. */
  base: Record<string, unknown>;
  form: McpForm;
  text: string;
};

const MCP_KEYS = ["type", "command", "args", "env", "cwd", "url", "headers"] as const;

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function linesOf(map: unknown, separator: string): string {
  if (!isRecord(map)) return "";
  return Object.entries(map).map(([key, value]) => `${key}${separator}${String(value)}`).join("\n");
}

/** `KEY=value` or `Name: value` lines, one entry per line; a line without the separator is a mistake. */
function pairsOf(text: string, separator: string, t: SettingsTranslate): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const at = trimmed.indexOf(separator);
    if (at <= 0) throw new Error(t("mcpBadLine", { line: trimmed }));
    out[trimmed.slice(0, at).trim()] = trimmed.slice(at + 1).trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The `type` names that mean a remote server, including the ones other clients write. */
const HTTP_TYPES = new Set(["http", "https", "remote", "streamable-http", "streamableHttp", "sse"]);

function formOf(config: Record<string, unknown>): McpForm {
  const named = typeof config.type === "string" && HTTP_TYPES.has(config.type);
  const http = named || (config.type === undefined && typeof config.url === "string");
  return {
    type: http ? "http" : "stdio",
    command: textOf(config.command),
    args: Array.isArray(config.args) ? config.args.map((arg) => String(arg)).join("\n") : "",
    env: linesOf(config.env, "="),
    cwd: textOf(config.cwd),
    url: textOf(config.url),
    headers: linesOf(config.headers, ": "),
  };
}

function configOf(form: McpForm, base: Record<string, unknown>, t: SettingsTranslate): Record<string, unknown> {
  const next: Record<string, unknown> = { ...base };
  for (const key of MCP_KEYS) delete next[key];
  next.type = form.type;
  if (form.type === "stdio") {
    next.command = form.command.trim();
    const args = form.args.split("\n").map((line) => line.trim()).filter((line) => line !== "");
    if (args.length > 0) next.args = args;
    const env = pairsOf(form.env, "=", t);
    if (env) next.env = env;
    if (form.cwd.trim() !== "") next.cwd = form.cwd.trim();
  } else {
    next.url = form.url.trim();
    const headers = pairsOf(form.headers, ":", t);
    if (headers) next.headers = headers;
  }
  return next;
}

/** The fields one server's own configuration is made of. */
const SERVER_FIELDS = new Set([...MCP_KEYS, "enabled"]);

/**
 * The map of servers in a whole configuration file, under the names different tools give it:
 * `mcpServers`, `servers`, or `mcp.servers`. A map written without any of them — `{ "name": { … } }`,
 * which is what a server copied out of another tool's file looks like — is read as well. Null when
 * the text is one server's own configuration.
 */
function serverMapOf(value: Record<string, unknown>): Record<string, unknown> | null {
  const direct = value.mcpServers ?? value.servers;
  if (isRecord(direct)) return direct;
  const nested = isRecord(value.mcp) ? value.mcp.servers : undefined;
  if (isRecord(nested)) return nested;
  const entries = Object.entries(value);
  // Every key names a server and every value is its configuration: no field of a configuration
  // itself is an object under a name of its own.
  if (entries.length > 0 && entries.every(([key, entry]) => !SERVER_FIELDS.has(key) && isRecord(entry))) {
    return value;
  }
  return null;
}

/**
 * One server's configuration from the text in the editor, and the name it had in a whole file. A
 * whole file is accepted as well, since that is what people paste and import: the one server it
 * holds is taken out of it. A file with several servers is refused by name, because this editor
 * edits one.
 */
function parseConfig(text: string, t: SettingsTranslate): { config: Record<string, unknown>; name?: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(t("mcpInvalidJson"));
  }
  if (!isRecord(value)) throw new Error(t("mcpInvalidJson"));
  const map = serverMapOf(value);
  if (!map) return { config: value };
  const names = Object.keys(map);
  if (names.length === 0) throw new Error(t("mcpInvalidJson"));
  if (names.length > 1) throw new Error(t("mcpJsonManyServers", { count: names.length, names: names.join(", ") }));
  const only = map[names[0]];
  if (!isRecord(only)) throw new Error(t("mcpInvalidJson"));
  return { config: only, name: names[0] };
}

/**
 * The MCP servers this conversation uses, with the person's own ones editable. A server this
 * folder brings is shown with its source and stays as it is: the page never writes a project's
 * `.nexon/mcp.json`. Adding and editing go through a form or through the same configuration as
 * JSON, and a JSON file can be read into the editor before anything is saved.
 */
function McpCard({ sessionId, servers, failure, reload }: {
  /** The open conversation, or null when the page is used with none: nothing is started then. */
  sessionId: string | null;
  servers: McpServerRow[];
  failure: string | null;
  /** Reads the list again after a change the service has accepted. */
  reload: () => void;
}) {
  const { t } = useSettingsStrings();
  const [editor, setEditor] = useState<McpEditor | null>(null);
  /** The server whose removal is being confirmed; one at a time. */
  const [asking, setAsking] = useState<string | null>(null);
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // Leaving the editor must not leave the row a person was working on somewhere else: the editor
  // opens where that row stands, and the page's scroll is put back when it closes.
  useScrollRestore(editor !== null, "[data-testid=mcp-editor]");

  const run = async (action: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setProblem(null);
    try {
      await action();
      return true;
    } catch (error: unknown) {
      setProblem(why(error));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const open = (server: McpServerRow | null) => {
    setAsking(null);
    setProblem(null);
    const base = server?.config ?? {};
    setEditor({
      name: server?.name ?? "",
      original: server?.name ?? null,
      mode: "form",
      base,
      form: formOf(base),
      text: JSON.stringify(base, null, 2),
    });
  };
  const toJson = () => {
    if (!editor) return;
    setProblem(null);
    try {
      const config = configOf(editor.form, editor.base, t);
      setEditor({ ...editor, mode: "json", base: config, text: JSON.stringify(config, null, 2) });
    } catch (error: unknown) {
      setProblem(why(error));
    }
  };
  const toForm = () => {
    if (!editor) return;
    try {
      const { config, name } = parseConfig(editor.text, t);
      setProblem(null);
      setEditor({ ...editor, mode: "form", base: config, form: formOf(config), name: editor.name.trim() || name || "" });
    } catch (error: unknown) {
      // The text is not a configuration yet; it stays as it is, in the mode that can fix it.
      setProblem(why(error));
    }
  };
  const importFile = (file: File) => {
    setProblem(null);
    void file.text()
      .then((text) => {
        // What was read goes into the editor; the person sees it before anything is written.
        setEditor((current) => ({
          ...(current ?? { name: "", original: null, base: {}, form: formOf({}) }),
          mode: "json",
          text,
        }));
      })
      .catch((error: unknown) => setProblem(why(error)));
  };
  const save = () => run(async () => {
    if (!editor) return;
    let config: Record<string, unknown>;
    // A whole file names its server; the field is only asked for when the text does not.
    let name = editor.name.trim();
    if (editor.mode === "json") {
      const parsed = parseConfig(editor.text, t);
      config = parsed.config;
      if (name === "") name = parsed.name ?? "";
    } else {
      if (editor.form.type === "stdio" && editor.form.command.trim() === "") throw new Error(t("mcpCommandRequired"));
      if (editor.form.type === "http" && editor.form.url.trim() === "") throw new Error(t("mcpUrlRequired"));
      config = configOf(editor.form, editor.base, t);
    }
    if (name === "") throw new Error(t("mcpNameRequired"));
    if (editor.original === null) await api.addMcpServer(name, config);
    else await api.updateMcpServer(editor.original, { config });
    setEditor(null);
    reload();
  });

  /**
   * The editor, drawn where the server it edits stands; a new server has no row yet, so its editor
   * is drawn at the top of the card. Editing in place is what keeps the row a person pressed Edit
   * on where they pressed it: an editor at the top of the card would scroll the page to itself.
   */
  const editorBlock = editor ? (
    <div className="space-y-3 px-4 py-3" data-testid="mcp-editor">
      <div className="flex items-center gap-2">
        <Button
          variant={editor.mode === "form" ? "secondary" : "ghost"}
          size="sm"
          data-testid="mcp-mode-form"
          onClick={toForm}
        >
          {t("mcpModeForm")}
        </Button>
        <Button
          variant={editor.mode === "json" ? "secondary" : "ghost"}
          size="sm"
          data-testid="mcp-mode-json"
          onClick={toJson}
        >
          {t("mcpModeJson")}
        </Button>
      </div>
      <Field label={t("mcpName")}>
        <Input
          data-testid="mcp-name"
          className="w-72"
          value={editor.name}
          // A server is known by its name: changing it would be a removal and an addition.
          disabled={editor.original !== null}
          onChange={(name) => setEditor({ ...editor, name })}
        />
      </Field>
      {editor.mode === "json" ? (
        <Field label={t("mcpConfig")} hint={t("mcpConfigHint")}>
          <Textarea
            data-testid="mcp-config"
            className="[&_textarea]:min-h-16 [&_textarea]:font-mono [&_textarea]:text-caption"
            value={editor.text}
            onChange={(text) => setEditor({ ...editor, text })}
          />
        </Field>
      ) : (
        <>
          <Field label={t("mcpType")}>
            <div className="flex gap-2">
              <Button
                variant={editor.form.type === "stdio" ? "secondary" : "ghost"}
                size="sm"
                data-testid="mcp-type-stdio"
                onClick={() => setEditor({ ...editor, form: { ...editor.form, type: "stdio" } })}
              >
                {t("mcpTypeStdio")}
              </Button>
              <Button
                variant={editor.form.type === "http" ? "secondary" : "ghost"}
                size="sm"
                data-testid="mcp-type-http"
                onClick={() => setEditor({ ...editor, form: { ...editor.form, type: "http" } })}
              >
                {t("mcpTypeHttp")}
              </Button>
            </div>
          </Field>
          {editor.form.type === "stdio" ? (
            <>
              <Field label={t("mcpCommand")}>
                <Input
                  data-testid="mcp-command"
                  className="w-72"
                  value={editor.form.command}
                  onChange={(command) => setEditor({ ...editor, form: { ...editor.form, command } })}
                />
              </Field>
              <Field label={t("mcpArgs")} hint={t("mcpArgsHint")}>
                <Textarea
                  data-testid="mcp-args"
                  className="[&_textarea]:min-h-16 [&_textarea]:font-mono [&_textarea]:text-caption"
                  value={editor.form.args}
                  onChange={(args) => setEditor({ ...editor, form: { ...editor.form, args } })}
                />
              </Field>
              <Field label={t("mcpEnv")} hint={t("mcpEnvHint")}>
                <Textarea
                  data-testid="mcp-env"
                  className="[&_textarea]:min-h-16 [&_textarea]:font-mono [&_textarea]:text-caption"
                  value={editor.form.env}
                  onChange={(env) => setEditor({ ...editor, form: { ...editor.form, env } })}
                />
              </Field>
              <Field label={t("mcpCwd")}>
                <Input
                  data-testid="mcp-cwd"
                  className="w-72"
                  value={editor.form.cwd}
                  onChange={(cwd) => setEditor({ ...editor, form: { ...editor.form, cwd } })}
                />
              </Field>
            </>
          ) : (
            <>
              <Field label={t("mcpUrl")}>
                <Input
                  data-testid="mcp-url"
                  className="w-72"
                  value={editor.form.url}
                  onChange={(url) => setEditor({ ...editor, form: { ...editor.form, url } })}
                />
              </Field>
              <Field label={t("mcpHeaders")} hint={t("mcpHeadersHint")}>
                <Textarea
                  data-testid="mcp-headers"
                  className="[&_textarea]:min-h-16 [&_textarea]:font-mono [&_textarea]:text-caption"
                  value={editor.form.headers}
                  onChange={(headers) => setEditor({ ...editor, form: { ...editor.form, headers } })}
                />
              </Field>
            </>
          )}
        </>
      )}
      <div className="flex gap-2">
        <ActionButton size="sm" data-testid="mcp-save" disabled={busy} onAction={save}>
          {t("mcpSave")}
        </ActionButton>
        <Button variant="outline" size="sm" data-testid="mcp-cancel" disabled={busy} onClick={() => setEditor(null)}>
          {t("mcpCancel")}
        </Button>
      </div>
    </div>
  ) : null;

  return (
    <Card
      title={t("cardMcp")}
      actions={(
        <>
          <ActionButton
            variant="outline"
            size="sm"
            data-testid="mcp-reload"
            disabled={busy}
            onAction={() => run(async () => {
              if (sessionId) await api.reloadMcp(sessionId);
              else await api.reloadMcpWithoutSession();
              reload();
            })}
          >
            {t("mcpReload")}
          </ActionButton>
          <FilePicker label={t("mcpImport")} testId="mcp-file" onPick={importFile} />
          <Button size="sm" data-testid="mcp-add" disabled={busy} onClick={() => open(null)}>
            {t("mcpAdd")}
          </Button>
        </>
      )}
    >
      {editor?.original === null ? editorBlock : null}
      {failure ? <ReadFailed reason={failure} /> : servers.length === 0 ? <Empty>{t("mcpEmpty")}</Empty> : servers.map((server) => {
        if (editor?.original === server.name) return <Fragment key={server.name}>{editorBlock}</Fragment>;
        const own = (server.sourceKind ?? server.scope) === "user";
        const source = sourceLabel(server.sourceKind ?? server.scope ?? "user", t);
        const detail = server.blocked || server.error
          || (own ? server.type : server.sourceKind === "plugin" ? t("mcpReadOnlyPlugin") : t("mcpReadOnly"));
        return (
          <Fragment key={server.name}>
          <Row
            key={server.name}
            label={server.name}
            hint={`${source} · ${detail}`}
          >
            <div className="flex items-center gap-2">
              <Value>
                {server.blocked ? t("stateBlocked") : t(STATE_LABELS[server.state] ?? server.state)}
                {" · "}
                {t("toolsCount", { count: server.tools })}
              </Value>
              {server.toolDetails && server.toolDetails.length > 0 ? (
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid={`mcp-tools-toggle-${server.name}`}
                  onClick={() => setExpandedTools((prev) => ({ ...prev, [server.name]: !prev[server.name] }))}
                >
                  {t("connectorToolsCount", { count: server.toolDetails.length })}
                </Button>
              ) : null}
              {server.state === "failed" ? (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid={`mcp-retry-${server.name}`}
                  disabled={busy}
                  onClick={() => void run(async () => {
                    const result = await api.retryMcpServer(server.name);
                    if (!result.ok) throw new Error(result.error ?? t("mcpActionFailed"));
                    reload();
                  })}
                >
                  {t("mcpRetry")}
                </Button>
              ) : null}
              {own && (
                <>
                  <Switch
                    checked={server.enabled !== false}
                    disabled={busy}
                    ariaLabel={t("mcpEnabled", { name: server.name })}
                    onCheckedChange={(on) => run(async () => {
                      await api.updateMcpServer(server.name, { enabled: on });
                      reload();
                    })}
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    data-testid={`mcp-edit-${server.name}`}
                    disabled={busy}
                    onClick={() => open(server)}
                  >
                    {t("mcpEdit")}
                  </Button>
                  <ConfirmButton
                    armed={asking === server.name}
                    label={t("mcpDelete")}
                    confirmLabel={t("mcpDeleteAsk")}
                    testId={`mcp-delete-${server.name}`}
                    confirmTestId={`mcp-delete-confirm-${server.name}`}
                    disabled={busy}
                    onArm={() => setAsking(server.name)}
                    onDisarm={() => setAsking(null)}
                    onConfirm={() => run(async () => {
                      await api.deleteMcpServer(server.name);
                      setAsking(null);
                      reload();
                    })}
                  />
                </>
              )}
            </div>
          </Row>
          {expandedTools[server.name] && server.toolDetails && server.toolDetails.length > 0 ? (
            <div
              data-testid={`mcp-tools-${server.name}`}
              className="flex flex-col gap-1 border-t border-border px-4 py-2"
            >
              {server.toolDetails.map((tool) => (
                <div key={tool.qualified} className="flex min-w-0 flex-col">
                  <span className="truncate text-caption text-foreground">{tool.name}</span>
                  <span className="truncate text-caption text-tertiary">
                    {tool.qualified}{tool.description ? ` · ${tool.description}` : ""}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
          </Fragment>
        );
      })}
      {problem && <Problem reason={problem} title={t("mcpActionFailed")} testId="mcp-problem" />}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/** Standing approvals chosen on an approval card; revoking one makes the next call ask again. */
function ApprovalGrantsCard() {
  const { t } = useSettingsStrings();
  const [data, setData] = useState<{ grants: ApprovalGrantRow[]; session_grants?: SessionApprovalGrantRow[]; error?: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    void api.approvalGrants()
      .then((next) => { if (alive) { setData(next); setProblem(null); } })
      .catch((error: unknown) => { if (alive) { setData({ grants: [], session_grants: [] }); setProblem(why(error)); } });
    return () => { alive = false; };
  }, [tick]);
  const revoke = async (id?: string) => {
    setBusy(id ?? "all");
    try {
      const next = id ? await api.revokeApprovalGrant(id) : await api.revokeAllApprovalGrants();
      setData((prev) => ({ grants: next.grants, session_grants: prev?.session_grants ?? [], ...(next.error ? { error: next.error } : {}) }));
      setProblem(null);
    } catch (error) {
      setProblem(why(error));
    } finally {
      setBusy(null);
      setTick((value) => value + 1);
    }
  };
  const revokeSession = async (sessionId: string, id: string) => {
    setBusy(`session:${id}`);
    try {
      const next = await api.revokeSessionApprovalGrant(sessionId, id);
      setData((prev) => ({ grants: prev?.grants ?? [], session_grants: next.session_grants }));
      setProblem(null);
    } catch (error) {
      setProblem(why(error));
    } finally {
      setBusy(null);
      setTick((value) => value + 1);
    }
  };
  const grants = data?.grants ?? [];
  const sessionGrants = data?.session_grants ?? [];
  return (
    <Card title={t("cardApprovalGrants")}>
      <p className="px-4 pb-2 text-caption text-tertiary" data-testid="approval-grants-note">{t("approvalGrantsNote")}</p>
      {problem || data?.error ? (
        <Alert data-testid="approval-grants-failure" variant="destructive">
          <AlertIcon />
          <AlertContent>
            <AlertTitle>{t("cardApprovalGrants")}</AlertTitle>
            <AlertDescription>{t("approvalGrantsFailure", { error: problem ?? data?.error ?? "" })}</AlertDescription>
          </AlertContent>
        </Alert>
      ) : null}
      {grants.length === 0 && sessionGrants.length === 0 && !problem && !data?.error ? (
        <Empty>{t("approvalGrantsEmpty")}</Empty>
      ) : grants.map((grant) => (
        <Row key={grant.id} label={grant.label} hint={grant.tool}>
          <div className="flex items-center gap-2">
            <span className="text-caption text-tertiary" data-testid="approval-grant-created">
              {t("approvalGrantsCreated", { date: new Date(grant.createdAt).toLocaleString() })}
            </span>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy !== null}
              data-testid={`approval-grant-revoke-${grant.id}`}
              onClick={() => void revoke(grant.id)}
            >
              {t("approvalGrantsRevoke")}
            </Button>
          </div>
        </Row>
      ))}
      {grants.length > 0 ? (
        <div className="flex justify-end px-4 pb-3">
          <Button variant="outline" size="sm" disabled={busy !== null} data-testid="approval-grants-revoke-all" onClick={() => void revoke()}>
            {t("approvalGrantsRevokeAll")}
          </Button>
        </div>
      ) : null}
      {sessionGrants.length > 0 ? (
        <>
          <p className="px-4 pb-1 pt-2 text-caption font-medium text-secondary" data-testid="approval-session-grants-title">
            {t("approvalSessionGrants")}
          </p>
          {sessionGrants.map(({ session_id, grant }) => (
            <Row key={`${session_id}:${grant.id}`} label={grant.label} hint={grant.tool}>
              <div className="flex items-center gap-2">
                <span className="text-caption text-tertiary" data-testid="approval-session-grant-created">
                  {t("approvalGrantsCreated", { date: new Date(grant.createdAt).toLocaleString() })}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy !== null}
                  data-testid={`approval-session-grant-revoke-${grant.id}`}
                  onClick={() => void revokeSession(session_id, grant.id)}
                >
                  {t("approvalGrantsRevoke")}
                </Button>
              </div>
            </Row>
          ))}
        </>
      ) : null}
    </Card>
  );
}

/**
 * Every tool this conversation offers the model, with a switch for each. The switches show what
 * the service applies, so a save it refused leaves the tool as it was.
 */
function ToolsCard({ mcp, change, note, policies, disabledNames }: {
  mcp: McpData;
  change: (key: string, value: unknown) => void;
  /** Said under the rows when the list is not the whole story, as it is with no conversation open. */
  note?: string;
  policies: Record<string, string>;
  /** The complete saved disabled list, so tools not shown here keep their disabled state. */
  disabledNames: string[];
}) {
  const { t } = useSettingsStrings();
  const pendingPolicies = useRef<Record<string, string>>({});
  useEffect(() => {
    // The map now comes from the service, so what was pending has landed or been refused.
    pendingPolicies.current = {};
  }, [policies]);
  const setPolicy = (name: string, policy: string) => {
    pendingPolicies.current[name] = policy;
    const next: Record<string, string> = { ...policies, ...pendingPolicies.current };
    for (const [key, value] of Object.entries(next)) {
      if (value === "auto") delete next[key];
    }
    change("tool_policies", next);
  };
  const rows = [
    ...(mcp.builtin ?? []).map((tool) => ({
      name: tool.name, description: tool.description, disabled: tool.disabled,
      // The service says whether a per-tool permission policy can apply: tools that never ask
      // (the todo list, a widget, reading, searching) have no selector to offer.
      policy: tool.policy !== false,
    })),
    ...mcp.tools.map((tool) => ({
      name: tool.qualified,
      description: tool.description,
      disabled: tool.disabled === true,
      policy: true,
    })),
  ];
  /**
   * What was asked for while the service has not answered yet. Two switches clicked in quick
   * succession would otherwise each save from the rows the other has not changed, and the second
   * save would undo the first.
   */
  const pending = useRef(new Map<string, boolean>());
  useEffect(() => {
    // The rows now come from the service, so what was pending has either landed or was refused.
    pending.current.clear();
  }, [mcp]);
  const switchTool = (name: string, on: boolean) => {
    // Start from the complete saved list: hidden, offline or other-group tools keep their entries.
    const off = new Set(disabledNames);
    pending.current.set(name, !on);
    for (const [pendingName, disabled] of pending.current) {
      if (disabled) off.add(pendingName);
      else off.delete(pendingName);
    }
    change("disabled_tools", [...off]);
  };
  const rowView = (row: (typeof rows)[number]) => (
    <Row key={row.name} label={row.name} hint={row.description}>
      <div className="flex items-center gap-2">
        {row.policy ? (
          <Select value={policies[row.name] ?? "auto"} onValueChange={(next) => setPolicy(row.name, next)}>
            <SelectTrigger compact className="w-44" aria-label={t("toolsPolicyLabel", { name: row.name })} data-testid={`tool-policy-${row.name}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">{t("toolsPolicyAuto")}</SelectItem>
              <SelectItem value="always_ask">{t("toolsPolicyAsk")}</SelectItem>
              <SelectItem value="always_allow">{t("toolsPolicyAllow")}</SelectItem>
            </SelectContent>
          </Select>
        ) : null}
        <Switch
          checked={!row.disabled}
          ariaLabel={t("toolsUse", { name: row.name })}
          onCheckedChange={(on) => switchTool(row.name, on)}
        />
      </div>
    </Row>
  );
  const builtins = rows.filter((row) => (mcp.builtin ?? []).some((tool) => tool.name === row.name));
  const serverNames = [...new Set([...mcp.servers.map((server) => server.name), ...mcp.tools.map((tool) => tool.server)])];
  return (
    <Card title={t("cardTools")}>
      {rows.length === 0 ? <Empty>{t("toolsNone")}</Empty> : (
        <>
          {builtins.length > 0 ? <div data-testid="tools-builtin">{builtins.map(rowView)}</div> : null}
          {serverNames.map((serverName) => {
            const serverRows = rows.filter((row) => mcp.tools.some((tool) => tool.server === serverName && tool.qualified === row.name));
            return (
              <div key={serverName} data-testid={`tools-server-${serverName}`}>
                <p className="px-4 pt-2 text-caption text-tertiary">{serverName}</p>
                {serverRows.length > 0 ? serverRows.map(rowView) : <p className="px-4 pb-2 text-caption text-tertiary">{t("toolsNone")}</p>}
              </div>
            );
          })}
        </>
      )}
      <p className="px-4 pb-3 text-caption text-tertiary" data-testid="tools-policy-note">{t("toolsPolicyNote")}</p>
      {note ? <p className="px-4 pb-3 text-caption text-tertiary" data-testid="tools-note">{note}</p> : null}
    </Card>
  );
}

/**
 * How the tool list itself is put together, and how much of a result stays inline. The freeze keeps
 * the definitions byte-identical between two compactions so the provider's prompt cache keeps
 * hitting; the limit decides when a result becomes an artifact instead of history.
 */
function ToolRuntimeCard({ settings, change, session }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => void;
  session: SessionState | null;
}) {
  const { t } = useSettingsStrings();
  const savedLimit = typeof settings.tool_inline_limit === "number" ? settings.tool_inline_limit : 0;
  const [limitText, setLimitText] = useState(savedLimit > 0 ? String(savedLimit) : "");
  useEffect(() => { setLimitText(savedLimit > 0 ? String(savedLimit) : ""); }, [savedLimit]);
  const commitLimit = () => {
    const trimmed = limitText.trim();
    if (trimmed === "") {
      if (savedLimit !== 0) change("tool_inline_limit", null);
      return;
    }
    const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100_000_000) {
      setLimitText(savedLimit > 0 ? String(savedLimit) : "");
      return;
    }
    if (parsed !== savedLimit) change("tool_inline_limit", parsed);
  };
  return (
    <Card title={t("cardToolRuntime")}>
      <Row label={t("toolSurface")} hint={t("toolSurfaceHint")}>
        <Select
          value={settings.tool_surface === "code_only" ? "code_only" : "standard"}
          onValueChange={(value) => change("tool_surface", value)}
        >
          <SelectTrigger compact className="w-40" data-testid="tool-surface" aria-label={t("toolSurface")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="standard" label={t("toolSurfaceStandard")}>{t("toolSurfaceStandard")}</SelectItem>
            <SelectItem value="code_only" label={t("toolSurfaceCodeOnly")}>{t("toolSurfaceCodeOnly")}</SelectItem>
          </SelectContent>
        </Select>
      </Row>
      {/* The window this conversation's requests are declared from; a loaded tool starts a new one. */}
      {session?.toolWindow ? (
        <Row label={t("toolWindowCurrent")}>
          <Value>{session.toolWindow.id}</Value>
        </Row>
      ) : null}
      <Row label={t("nativeSearch")} hint={t("nativeSearchHint")}>
        <span data-testid="native-search" className="inline-flex">
          <Switch
            checked={settings.native_search !== false}
            ariaLabel={t("nativeSearch")}
            onCheckedChange={(on) => change("native_search", on)}
          />
        </span>
      </Row>
      <Row label={t("toolWindowFreeze")} hint={t("toolWindowFreezeHint")}>
        <Switch
          checked={settings.tool_window_freeze !== false}
          ariaLabel={t("toolWindowFreeze")}
          data-testid="tool-window-freeze"
          onCheckedChange={(on) => change("tool_window_freeze", on)}
        />
      </Row>
      <Row label={t("toolResultFold")} hint={t("toolResultFoldHint")}>
        <Switch
          checked={settings.tool_result_fold !== false}
          ariaLabel={t("toolResultFold")}
          data-testid="tool-result-fold"
          onCheckedChange={(on) => change("tool_result_fold", on)}
        />
      </Row>
      <Row label={t("toolInlineLimit")} hint={t("toolInlineLimitHint")}>
        <Input
          value={limitText}
          onChange={setLimitText}
          onBlur={commitLimit}
          onKeyDown={(event) => { if (event.key === "Enter") commitLimit(); }}
          className="w-36"
          inputMode="numeric"
          aria-label={t("toolInlineLimit")}
          placeholder={t("toolInlineLimitAuto")}
          data-testid="tool-inline-limit-input"
        />
      </Row>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

/** A hook being added or edited; `index` is null for a new one. */
type HookEditor = { index: number | null; event: string; matcher: string; command: string; timeout: string };

/**
 * Rows from a hooks file's text. Both forms the app itself writes are read: the array of rows
 * under `hooks`, and the older object keyed by event, so a file exported from here can be imported
 * again. Anything else is refused with the reason, never half-read.
 */
function hooksFromJson(value: unknown, t: SettingsTranslate): HookRow[] {
  if (!isRecord(value)) throw new Error(t("hooksInvalidJson"));
  const rows: HookRow[] = [];
  const push = (event: unknown, entry: unknown) => {
    if (typeof event !== "string" || !(HOOK_EVENTS as readonly string[]).includes(event)) {
      throw new Error(t("hooksUnknownEvent", { event: String(event) }));
    }
    if (!isRecord(entry) || typeof entry.command !== "string" || entry.command.trim() === "") {
      throw new Error(t("hooksInvalidJson"));
    }
    rows.push({
      event,
      command: entry.command,
      ...(typeof entry.matcher === "string" ? { matcher: entry.matcher } : {}),
      ...(typeof entry.timeoutMs === "number" ? { timeoutMs: entry.timeoutMs } : {}),
    });
  };
  if (Array.isArray(value.hooks)) {
    for (const entry of value.hooks) push(isRecord(entry) ? entry.event : undefined, entry);
    return rows;
  }
  if (!isRecord(value.hooks)) throw new Error(t("hooksInvalidJson"));
  for (const [event, list] of Object.entries(value.hooks)) {
    if (!Array.isArray(list)) throw new Error(t("hooksInvalidJson"));
    for (const entry of list) push(event, entry);
  }
  return rows;
}

function hooksToJson(rows: HookRow[]): string {
  const hooks: Record<string, HookRow[]> = {};
  for (const row of rows) {
    const { event, ...rest } = row;
    (hooks[event] ??= []).push(rest as HookRow);
  }
  return JSON.stringify({ hooks }, null, 2);
}

/**
 * The person's own hooks, editable, and what this folder and its plugins bring, read-only. Hooks
 * are shell commands and a failed `PreToolUse` hook stops a tool call, so the page writes the
 * user's own `hooks.json` only, and a file read in from disk goes through the editor first.
 */
function HooksCard({ others, othersFailed, reload }: {
  others: HooksData | null;
  othersFailed: string | null;
  reload: () => void;
}) {
  const { t } = useSettingsStrings();
  const [rows, setRows] = useState<HookRow[] | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [editor, setEditor] = useState<HookEditor | null>(null);
  /** The whole file as text while it is being edited as JSON; null otherwise. */
  const [text, setText] = useState<string | null>(null);
  const [asking, setAsking] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [again, setAgain] = useState(0);
  // The JSON editor opens above the rows and the form below them: neither may leave the row a
  // person was working on somewhere else when it closes.
  useScrollRestore(text !== null, "[data-testid=hooks-editor]");
  useScrollRestore(editor !== null, "[data-testid=hooks-form]");

  useEffect(() => {
    let alive = true;
    void api.hooksFile()
      .then((data) => { if (alive) { setRows(data.hooks); setReadError(data.error ?? null); } })
      .catch((error: unknown) => { if (alive) setReadError(why(error)); });
    return () => { alive = false; };
  }, [again]);

  const run = async (action: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setProblem(null);
    try {
      await action();
      return true;
    } catch (error: unknown) {
      setProblem(why(error));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const saveRows = (next: HookRow[]) => run(async () => {
    const data = await api.saveHooks(next);
    setRows(data.hooks);
    setEditor(null);
    setText(null);
    setAsking(null);
    setAgain((count) => count + 1);
    reload();
  });
  const saveEditor = (): Promise<boolean> | boolean => {
    if (!editor) return false;
    const command = editor.command.trim();
    if (command === "") { setProblem(t("hooksCommandRequired")); return false; }
    const timeout = editor.timeout.trim() === "" ? undefined : Number(editor.timeout);
    if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
      setProblem(t("hooksTimeoutInvalid"));
      return false;
    }
    const row: HookRow = {
      event: editor.event,
      command,
      ...(editor.matcher.trim() === "" ? {} : { matcher: editor.matcher.trim() }),
      ...(timeout === undefined ? {} : { timeoutMs: timeout }),
    };
    const next = [...(rows ?? [])];
    if (editor.index === null) next.push(row);
    else next[editor.index] = row;
    return saveRows(next);
  };
  const saveText = (): Promise<boolean> | boolean => {
    let next: HookRow[];
    try {
      next = hooksFromJson(JSON.parse(text ?? "") as unknown, t);
    } catch (error: unknown) {
      setProblem(error instanceof SyntaxError ? t("hooksImportNotJson") : why(error));
      return false;
    }
    return saveRows(next);
  };
  const open = (index: number | null) => {
    const row = index === null ? null : rows?.[index];
    setAsking(null);
    setProblem(null);
    setText(null);
    setEditor({
      index,
      event: row?.event ?? HOOK_EVENTS[0],
      matcher: row?.matcher ?? "",
      command: row?.command ?? "",
      timeout: row?.timeoutMs === undefined ? "" : String(row.timeoutMs),
    });
  };
  const importFile = (file: File) => {
    setProblem(null);
    void file.text()
      .then((raw) => {
        // Read it once here, so a file that is not a hooks file says so before it is edited.
        hooksFromJson(JSON.parse(raw) as unknown, t);
        setEditor(null);
        setText(raw);
      })
      .catch((error: unknown) => setProblem(error instanceof SyntaxError ? t("hooksImportNotJson") : why(error)));
  };

  // What this folder and its plugins bring: everything the conversation lists that the person's
  // own file does not hold.
  const mine = new Set((rows ?? []).map((row) => `${row.event}\u0000${row.matcher ?? ""}\u0000${row.command}`));
  const readOnly = (others?.specs ?? []).filter(
    (spec) => !mine.has(`${spec.event}\u0000${spec.matcher ?? ""}\u0000${spec.command}`),
  );
  // A file that could not be read is not an empty file: saving would write over rows this page
  // never saw. Every action that saves stays off until the file reads.
  const locked = busy || rows === null || readError !== null;

  return (
    <>
      <Card
        title={t("hooksMine")}
        actions={(
          <>
            <FilePicker label={t("hooksImport")} testId="hooks-file" disabled={locked} onPick={importFile} />
            <Button
              variant="outline"
              size="sm"
              data-testid="hooks-json"
              disabled={locked}
              onClick={() => { setEditor(null); setText((current) => current ?? hooksToJson(rows ?? [])); }}
            >
              {t("mcpModeJson")}
            </Button>
            <Button size="sm" data-testid="hooks-add" disabled={locked} onClick={() => open(null)}>
              {t("hooksAdd")}
            </Button>
          </>
        )}
      >
        {readError ? (
          <>
            <ReadFailed reason={readError} />
            <p className="px-4 pb-3 text-caption text-tertiary" data-testid="hooks-locked">{t("hooksLockedByReadError")}</p>
          </>
        ) : rows === null ? null : text !== null ? (
          <div className="space-y-3 px-4 py-3" data-testid="hooks-editor">
            <Field label={t("hooksJson")} hint={t("hooksJsonHint")}>
              <Textarea
                data-testid="hooks-text"
                className="[&_textarea]:min-h-16 [&_textarea]:font-mono [&_textarea]:text-caption"
                value={text}
                onChange={setText}
              />
            </Field>
            <div className="flex gap-2">
              <ActionButton
                size="sm"
                data-testid="hooks-save"
                disabled={locked}
                onAction={saveText}
              >
                {t("hooksSave")}
              </ActionButton>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setText(null)}>
                {t("hooksCancel")}
              </Button>
            </div>
          </div>
        ) : rows.length === 0 ? <Empty>{t("hooksNone")}</Empty> : rows.map((row, index) => (
          <Row
            key={`${row.event}:${row.matcher ?? ""}:${row.command}:${index}`}
            label={row.event}
            hint={row.matcher ? `${t("hookMatcher")}: ${row.matcher}` : undefined}
          >
            <div className="flex items-center gap-2">
              <Value>{row.command}</Value>
              <Button variant="outline" size="sm" data-testid={`hooks-edit-${index}`} disabled={busy} onClick={() => open(index)}>
                {t("mcpEdit")}
              </Button>
              <ConfirmButton
                armed={asking === index}
                label={t("mcpDelete")}
                confirmLabel={t("mcpDeleteAsk")}
                testId={`hooks-delete-${index}`}
                confirmTestId={`hooks-delete-confirm-${index}`}
                disabled={busy}
                onArm={() => setAsking(index)}
                onDisarm={() => setAsking(null)}
                onConfirm={() => saveRows(rows.filter((_, at) => at !== index))}
              />
            </div>
          </Row>
        ))}
        {!readError && editor && (
          <div className="space-y-3 px-4 py-3" data-testid="hooks-form">
            <Field label={t("hooksEvent")}>
              <div className="flex flex-wrap gap-2">
                {HOOK_EVENTS.map((event) => (
                  <Button
                    key={event}
                    variant={editor.event === event ? "secondary" : "ghost"}
                    size="sm"
                    data-testid={`hooks-event-${event}`}
                    onClick={() => setEditor({ ...editor, event })}
                  >
                    {event}
                  </Button>
                ))}
              </div>
            </Field>
            <Field label={t("hookMatcher")} hint={t("hooksMatcherHint")}>
              <Input
                data-testid="hooks-matcher"
                className="w-72"
                value={editor.matcher}
                onChange={(matcher) => setEditor({ ...editor, matcher })}
              />
            </Field>
            <Field label={t("hooksCommand")}>
              <Input
                data-testid="hooks-command"
                className="w-72"
                value={editor.command}
                onChange={(command) => setEditor({ ...editor, command })}
              />
            </Field>
            <Field label={t("hooksTimeout")} hint={t("hooksTimeoutHint")}>
              <Input
                data-testid="hooks-timeout"
                className="w-72"
                value={editor.timeout}
                onChange={(timeout) => setEditor({ ...editor, timeout })}
              />
            </Field>
            <div className="flex gap-2">
              <ActionButton size="sm" data-testid="hooks-form-save" disabled={busy} onAction={saveEditor}>
                {t("hooksSave")}
              </ActionButton>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setEditor(null)}>
                {t("hooksCancel")}
              </Button>
            </div>
          </div>
        )}
        {problem && <Problem reason={problem} title={t("hooksActionFailed")} testId="hooks-problem" />}
      </Card>

      <Card title={t("hooksOthers")}>
        {othersFailed || others?.error ? (
          <ReadFailed reason={(othersFailed ?? others?.error) as string} />
        ) : readOnly.length === 0 ? <Empty>{t("hooksOthersNone")}</Empty> : readOnly.map((spec) => (
          <Row
            key={`${spec.event}:${spec.matcher ?? ""}:${spec.command}`}
            label={spec.event}
            hint={spec.matcher ? `${t("hookMatcher")}: ${spec.matcher}` : undefined}
          >
            <Value>{spec.command}</Value>
          </Row>
        ))}
      </Card>
    </>
  );
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

type ToolTab = "mcp" | "tools" | "skills" | "hooks";

/** One card of the strip: what the part is called and how many things it holds. */
function TabCard({ icon: Icon, label, count, active, onClick, testId }: {
  icon: LucideIcon;
  label: string;
  count: number | null;
  active: boolean;
  onClick: () => void;
  testId: string;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      role="tab"
      aria-selected={active}
      tabIndex={active ? 0 : -1}
      data-testid={testId}
      onClick={onClick}
      className={cn(
        "h-auto min-w-0 flex-1 justify-start gap-2 rounded-lg border border-border px-3 py-2 text-left",
        active ? "bg-muted text-foreground" : "bg-background text-muted-foreground hover:bg-hover hover:text-foreground",
      )}
    >
      <Icon className="size-icon-s shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-caption">{label}</span>
      {count === null ? null : <span className="shrink-0 text-caption text-tertiary">{count}</span>}
    </Button>
  );
}

/**
 * The person's own permission rules, edited as the list the service stores: one object per call.
 * They are validated by the service, so a bad entry comes back with the reason rather than being
 * silently dropped; the editor keeps what was typed so it can be fixed.
 */
/** The two guards on a turn's own behaviour. Both are on unless they are turned off here. */
function GuardrailsCard({ settings, change }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => void;
}) {
  const { t } = useSettingsStrings();
  return (
    <Card title={t("cardGuardrails")}>
      <Row label={t("loopGuard")} hint={t("loopGuardHint")}>
        <Switch
          checked={settings.loop_guard !== false}
          ariaLabel={t("loopGuard")}
          onCheckedChange={(on) => change("loop_guard", on)}
        />
      </Row>
      <Row label={t("readBeforeWrite")} hint={t("readBeforeWriteHint")}>
        <Switch
          checked={settings.read_before_write !== false}
          ariaLabel={t("readBeforeWrite")}
          onCheckedChange={(on) => change("read_before_write", on)}
        />
      </Row>
    </Card>
  );
}

function RulesCard() {
  const { t } = useSettingsStrings();
  const [text, setText] = useState("[]");
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    void api.permissionRules()
      .then((data) => {
        if (!alive) return;
        setText(JSON.stringify(data.rules, null, 2));
        // A list the service cannot read is one the gate refuses on: the page says so instead of
        // showing an empty list that reads as "no rules".
        if (data.error) setProblem(data.error);
      })
      .catch((error: unknown) => { if (alive) setProblem(why(error)); });
    return () => { alive = false; };
  }, []);
  const save = async (): Promise<boolean> => {
    setProblem(null);
    setSaved(false);
    let parsed: unknown;
    try {
      parsed = text.trim() ? JSON.parse(text) : [];
    } catch {
      setProblem(t("rulesInvalid", { error: "not valid JSON" }));
      return false;
    }
    setBusy(true);
    try {
      const data = await api.savePermissionRules(parsed as Parameters<typeof api.savePermissionRules>[0]);
      setText(JSON.stringify(data.rules, null, 2));
      setSaved(true);
      return true;
    } catch (error: unknown) {
      setProblem(t("rulesInvalid", { error: why(error) }));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title={t("cardRules")} actions={<ActionButton size="sm" variant="outline" disabled={busy} onAction={save}>{t("rulesSave")}</ActionButton>}>
      <div className="flex flex-col gap-2 p-4" data-testid="rules-card">
        <p className="text-caption text-tertiary">{t("rulesHint")}</p>
        <Textarea
          data-testid="rules-editor"
          className="[&_textarea]:min-h-40 [&_textarea]:font-mono [&_textarea]:text-caption"
          value={text}
          onChange={(next) => { setText(next); setSaved(false); }}
        />
        {problem ? <Problem reason={problem} title={t("rulesNotSaved")} testId="rules-failure" /> : null}
        {saved ? <p className="text-caption text-tertiary" data-testid="rules-saved">{t("rulesSaved")}</p> : null}
      </div>
    </Card>
  );
}

export type ToolPageSection = "mcp" | "tools" | "skills" | "hooks" | "permissions";

export function ToolsPage({ session, settings, change, section }: {
  session: SessionState | null;
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => void;
  /** When set, renders only that capability's page content without the old in-page tabs. */
  section?: ToolPageSection;
}) {
  const { t } = useSettingsStrings();
  const [tab, setTab] = useState<ToolTab>("mcp");
  const active: ToolTab | "permissions" = section === "permissions" ? "permissions" : section ?? tab;
  const [data, setData] = useState<{ mcp: McpData | null; skills: SkillsData | null; hooks: HooksData | null } | null>(null);
  /** Why one of the three reads failed; a card whose read failed says so instead of showing nothing. */
  const [failures, setFailures] = useState<{ mcp: string | null; skills: string | null; hooks: string | null }>({ mcp: null, skills: null, hooks: null });
  /** Bumped to read the three again, after a change to a server. */
  const [again, setAgain] = useState(0);
  /** The skill whose details dialog is open, if any. */
  const [skillDetail, setSkillDetail] = useState<SkillRow | null>(null);
  const reload = () => setAgain((count) => count + 1);
  // The list of tools follows the saved setting: when it changes the page asks the service what
  // it applies now, and a refused save shows up as the tools it kept.
  const off = Array.isArray(settings.disabled_tools) ? (settings.disabled_tools as unknown[]).join("\n") : "";
  /** The skills the person turned on; a name the service kept from an earlier install stays as it is. */
  const enabledSkills = Array.isArray(settings.enabled_skills)
    ? (settings.enabled_skills as unknown[]).filter((name): name is string => typeof name === "string")
    : [];
  /**
   * What the skill switches asked for while the service has not answered yet. Two switches clicked
   * in quick succession would otherwise each save from the rows the other has not changed, and the
   * second save would undo the first.
   */
  const pendingSkills = useRef<Set<string> | null>(null);
  useEffect(() => {
    // The setting now comes from the service, so what was pending has either landed or was refused.
    pendingSkills.current = null;
  }, [settings.enabled_skills]);
  const switchSkill = (name: string, on: boolean) => {
    const next = new Set(pendingSkills.current ?? enabledSkills);
    if (on) next.add(name);
    else next.delete(name);
    pendingSkills.current = next;
    change("enabled_skills", [...next]);
  };

  useEffect(() => {
    let alive = true;
    const id = session?.id;
    void (async () => {
      try {
        const value = await (id ? api.mcp(id) : api.mcpWithoutSession());
        if (!alive) return;
        setData((current) => ({ ...(current ?? { mcp: null, skills: null, hooks: null }), mcp: value }));
        setFailures((current) => ({ ...current, mcp: null }));
      } catch (error: unknown) {
        if (!alive) return;
        setData((current) => ({ ...(current ?? { mcp: null, skills: null, hooks: null }), mcp: null }));
        setFailures((current) => ({ ...current, mcp: why(error) }));
      }
    })();
    return () => { alive = false; };
  }, [session?.id, again, off]);

  useEffect(() => {
    let alive = true;
    const read = async <T,>(ask: () => Promise<T>): Promise<{ value: T | null; error: string | null }> => {
      try {
        return { value: await ask(), error: null };
      } catch (error: unknown) {
        return { value: null, error: why(error) };
      }
    };
    // With no conversation open the page still works: the skills and the hooks are
    // read from this folder's files, and nothing is started for a conversation that does not exist.
    const id = session?.id;
    void (async () => {
      const [skills, hooks] = await Promise.all([
        read(() => (id ? api.skills(id) : api.skillsWithoutSession())),
        read(() => (id ? api.hooks(id) : api.hooksWithoutSession())),
      ]);
      if (!alive) return;
      setData((current) => ({ ...(current ?? { mcp: null, skills: null, hooks: null }), skills: skills.value, hooks: hooks.value }));
      setFailures((current) => ({ ...current, skills: skills.error, hooks: hooks.error }));
    })();
    return () => { alive = false; };
  }, [session?.id, again]);

  const servers = data?.mcp?.servers ?? [];
  const skills = data?.skills?.skills ?? [];
  const promptStatus = data?.skills?.prompt;
  const presentationText = (skill: SkillRow): string => {
    if (promptStatus?.omitted.includes(skill.name)) return t("skillPresentationOmitted");
    return skill.presentation === "name-only"
      ? t("skillPresentationNameOnly")
      : t("skillPresentationDescription");
  };
  const keywordsText = (skill: SkillRow): string => {
    const keywords = skill.searchKeywords ?? [];
    return keywords.length > 0 ? keywords.join(" · ") : t("skillSearchKeywordsFallback");
  };
  const hooks = data?.hooks?.specs ?? [];
  // Saving a server no longer waits for it to start: the row says it is starting, and the page
  // reads again shortly so it settles on its own instead of waiting for the person to reload.
  const starting = servers.some((server) => server.state === "starting");
  useEffect(() => {
    if (!starting) return;
    const timer = window.setTimeout(() => setAgain((count) => count + 1), 1500);
    return () => window.clearTimeout(timer);
  }, [starting, again]);
  const toolCount = (data?.mcp?.builtin?.length ?? 0) + (data?.mcp?.tools.length ?? 0);
  // A part whose read failed has no count to show: the strip leaves it out rather than saying zero.
  const count = (value: number, failed: boolean) => (failed ? null : value);
  const tabs: { id: ToolTab; label: string; icon: LucideIcon; count: number | null }[] = [
    { id: "mcp", label: t("cardMcp"), icon: Server, count: count(servers.length, failures.mcp !== null) },
    { id: "tools", label: t("cardTools"), icon: Wrench, count: count(toolCount, failures.mcp !== null) },
    { id: "skills", label: t("cardSkills"), icon: BookOpen, count: count(skills.length, failures.skills !== null) },
    { id: "hooks", label: t("cardHooks"), icon: Webhook, count: count(hooks.length, failures.hooks !== null) },
  ];

  const skillsCard = (
    <Card title={t("cardSkills")}>
      {failures.skills ? <ReadFailed reason={failures.skills} /> : skills.length === 0 ? <Empty>{t("skillsEmpty")}</Empty> : (
        <>
          {promptStatus?.degraded ? (
            <p className="px-4 pt-3 text-caption text-tertiary" data-testid="skills-prompt-degraded">
              {t("skillPromptDegraded", {
                names: skills
                  .filter((skill) => skill.presentation === "name-only" && !promptStatus.omitted.includes(skill.name))
                  .map((skill) => skill.name)
                  .join(", "),
              })}
            </p>
          ) : null}
          {promptStatus?.truncated && promptStatus.omitted.length > 0 ? (
            <p className="px-4 pt-3 text-caption text-tertiary" data-testid="skills-prompt-truncated">
              {t("skillPromptTruncated", { names: promptStatus.omitted.join(", ") })}
            </p>
          ) : null}
          {skills.map((skill) => (
            <div key={skill.path} className="flex items-center gap-4 px-4 py-3 transition-colors hover:bg-hover">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid={`skill-row-${skill.name}`}
                aria-label={t("skillDetailsOpen", { name: skill.name })}
                onClick={() => setSkillDetail(skill)}
                className="h-auto min-w-0 flex-1 flex-col items-start justify-start gap-0 rounded-md px-0 py-0 text-left font-normal"
              >
                <span className="text-body text-foreground">{skill.name}</span>
                {skill.description || skill.error ? (
                  <span className="text-caption font-normal text-tertiary">{skill.description || skill.error}</span>
                ) : null}
                <span className="text-caption font-normal text-tertiary" data-testid={`skill-keywords-${skill.name}`}>
                  {t("skillSearchKeywords")}: {keywordsText(skill)}
                </span>
              </Button>
              <div className="flex shrink-0 items-center gap-3">
                <Value>{sourceLabel(skill.source, t)}</Value>
                <span
                  className="whitespace-nowrap text-caption text-tertiary"
                  data-testid={`skill-presentation-${skill.name}`}
                >
                  {presentationText(skill)}
                </span>
                {/* A skill that is off by default is the only kind the person can switch: the others
                    are always listed, so a switch on them would be one that cannot be turned off.
                    The switch is a sibling of the details button, never nested inside it. */}
                {skill.tier === "default_false" ? (
                  <Switch
                    checked={enabledSkills.includes(skill.name)}
                    ariaLabel={t("skillsUse", { name: skill.name })}
                    onCheckedChange={(on) => switchSkill(skill.name, on)}
                  />
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={t("skillDetails")}
                  data-testid={`skill-details-${skill.name}`}
                  onClick={() => setSkillDetail(skill)}
                  className="size-7"
                >
                  <ChevronRight className="size-icon-s text-tertiary" aria-hidden="true" />
                </Button>
              </div>
            </div>
          ))}
        </>
      )}
      {skills.some((skill) => skill.tier === "default_false") ? (
        <p className="px-4 pb-3 text-caption text-tertiary" data-testid="skills-note">{t("skillsDefaultOff")}</p>
      ) : null}
    </Card>
  );

  const skillDetailDialog = (
    <CenterMorphModal open={skillDetail !== null} onOpenChange={(open) => { if (!open) setSkillDetail(null); }}>
      <CenterMorphModalContent
        ariaLabel={t("skillDetails")}
        className="w-full max-w-lg border border-border bg-card p-0 shadow-elevation-high"
      >
        {skillDetail ? (
          <div className="flex max-h-[32rem] flex-col" data-testid="skill-detail-dialog">
            <div className="shrink-0 border-b border-border px-6 py-4 pr-14">
              <h2 className="truncate font-serif text-title">{skillDetail.name}</h2>
              <p className="mt-0.5 text-caption text-tertiary">{sourceLabel(skillDetail.source, t)}</p>
            </div>
            <div className="scrollbar-visible min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-4">
              <div>
                <p className="text-caption font-medium text-muted-foreground">{t("skillDescription")}</p>
                <p className="mt-1 whitespace-pre-wrap break-words text-body text-foreground" data-testid="skill-detail-description">
                  {skillDetail.description || skillDetail.error || "—"}
                </p>
              </div>
              {skillDetail.whenToUse ? (
                <div>
                  <p className="text-caption font-medium text-muted-foreground">{t("skillWhenToUse")}</p>
                  <p className="mt-1 whitespace-pre-wrap break-words text-body text-foreground" data-testid="skill-detail-when">
                    {skillDetail.whenToUse}
                  </p>
                </div>
              ) : null}
              <div>
                <p className="text-caption font-medium text-muted-foreground">{t("skillPresentation")}</p>
                <p className="mt-1 text-body text-foreground" data-testid="skill-detail-presentation">
                  {presentationText(skillDetail)}
                </p>
              </div>
              <div>
                <p className="text-caption font-medium text-muted-foreground">{t("skillSearchKeywords")}</p>
                <p className="mt-1 break-words text-body text-foreground" data-testid="skill-detail-keywords">
                  {keywordsText(skillDetail)}
                </p>
              </div>
              <div>
                <p className="text-caption font-medium text-muted-foreground">{t("skillPath")}</p>
                <p className="mt-1 break-all font-mono text-caption text-foreground" data-testid="skill-detail-path">
                  {skillDetail.path || "—"}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-caption font-medium text-muted-foreground">{t("skillSource")}</span>
                <span className="text-body text-foreground">{sourceLabel(skillDetail.source, t)}</span>
                <span className="mx-1 text-tertiary" aria-hidden="true">·</span>
                <span className="text-caption font-medium text-muted-foreground">{t("skillStatus")}</span>
                <span className="text-body text-foreground">
                  {skillDetail.tier === "default_false" ? t("skillDefaultOffStatus") : t("skillAlwaysOn")}
                </span>
              </div>
            </div>
          </div>
        ) : null}
      </CenterMorphModalContent>
    </CenterMorphModal>
  );

  return (
    <>
      {section === undefined ? (
        <div role="tablist" aria-label={t("pageTools")} className="grid grid-cols-4 gap-2" onKeyDown={handleTabListKeyDown}>
          {tabs.map((row) => (
            <TabCard
              key={row.id}
              icon={row.icon}
              label={row.label}
              count={row.count}
              active={tab === row.id}
              onClick={() => setTab(row.id)}
              testId={`tools-tab-${row.id}`}
            />
          ))}
        </div>
      ) : null}
      {active === "mcp" ? (
        <McpCard sessionId={session?.id ?? null} servers={servers} failure={failures.mcp ?? data?.mcp?.error ?? null} reload={reload} />
      ) : null}
      {active === "tools" ? (
        <>
          <ToolRuntimeCard settings={settings} change={change} session={session} />
          {data?.mcp
            ? <ToolsCard mcp={data.mcp} change={change} note={session || (data.mcp.tools?.length ?? 0) > 0 ? undefined : t("toolsNoSessionMcp")}
                disabledNames={Array.isArray(settings.disabled_tools)
                  ? (settings.disabled_tools as unknown[]).filter((name): name is string => typeof name === "string")
                  : []}
                policies={settings.tool_policies && typeof settings.tool_policies === "object" && !Array.isArray(settings.tool_policies)
                  ? settings.tool_policies as Record<string, string> : {}} />
            : <Card title={t("cardTools")}><Empty>{t("toolsNone")}</Empty></Card>}
          <ApprovalGrantsCard />
        </>
      ) : null}
      {active === "skills" ? skillsCard : null}
      {active === "hooks" ? (
        <HooksCard others={data?.hooks ?? null} othersFailed={failures.hooks} reload={reload} />
      ) : null}
      {active === "permissions" ? (
        <>
          <GuardrailsCard settings={settings} change={change} />
          <RulesCard />
        </>
      ) : null}
      {section === undefined && active !== "permissions" ? <RulesCard /> : null}
      {skillDetailDialog}
    </>
  );
}

/** Imports MCP servers, skills and instruction files found in other agents' config folders. */
function ImportAgentsCard() {
  const { t } = useSettingsStrings();
  const [sources, setSources] = useState<AgentImportSource[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{
    imported: number;
    skipped: Array<{ kind: string; name: string; reason: string; code?: string }>;
  } | null>(null);
  useEffect(() => {
    let alive = true;
    void api.agentImports()
      .then((data) => { if (alive) { setSources(data.sources); setFailure(null); } })
      .catch((error: unknown) => { if (alive) { setSources([]); setFailure(why(error)); } });
    return () => { alive = false; };
  }, []);
  const toggle = (key: string) => setPicked((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  const apply = async (): Promise<boolean> => {
    if (picked.size === 0) return false;
    const selections = new Map<string, string[]>();
    for (const key of picked) {
      const at = key.indexOf("\u0000");
      const source = key.slice(0, at);
      const item = key.slice(at + 1);
      selections.set(source, [...(selections.get(source) ?? []), item]);
    }
    setBusy(true);
    setFailure(null);
    setOutcome(null);
    try {
      const result = await api.applyAgentImports([...selections.entries()].map(([source, items]) => ({ source, items })));
      setOutcome({ imported: result.imported.length, skipped: result.skipped });
      setPicked(new Set());
      const data = await api.agentImports();
      setSources(data.sources);
      return true;
    } catch (error: unknown) {
      setFailure(why(error));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const total = picked.size;
  const kindLabel = (kind: string): string =>
    t(kind === "skill" ? "importKindSkill" : kind === "instructions" ? "importKindInstructions" : "importKindMcp");
  const reasonLabel = (row: { reason: string; code?: string }): string => {
    const key = row.code === "not-available" ? "importReasonUnavailable"
      : row.code === "already-configured" ? "importReasonConfigured"
        : row.code === "already-installed" ? "importReasonInstalled"
          : row.code === "already-imported" ? "importReasonImported"
            : null;
    return key ? t(key) : row.reason;
  };
  return (
    <Card
      title={t("cardImportAgents")}
      actions={
        <ActionButton
          size="sm"
          variant="outline"
          data-testid="import-agents-apply"
          disabled={busy || total === 0}
          onAction={apply}
        >
          {t("importSelected")}{total > 0 ? ` (${total})` : ""}
        </ActionButton>
      }
    >
      <div className="px-4 py-3 text-caption text-muted-foreground">{t("importAgentsHint")}</div>
      {failure ? (
        <Alert data-testid="import-agents-failure" variant="destructive">
          <AlertIcon />
          <AlertContent>
            <AlertTitle>{t("toolsReadFailed")}</AlertTitle>
            <AlertDescription>{failure}</AlertDescription>
          </AlertContent>
        </Alert>
      ) : null}
      {outcome ? (
        <div className="px-4 pb-2 text-caption">
          <div data-testid="import-agents-result" className="text-pen-green">
            {t("importResult", { imported: outcome.imported, skipped: outcome.skipped.length })}
          </div>
          {outcome.skipped.length > 0 ? (
            <ul data-testid="import-agents-skipped" className="mt-1 space-y-0.5 text-muted-foreground">
              {outcome.skipped.slice(0, 20).map((row, index) => (
                <li key={`${row.kind}:${row.name}:${index}`}>
                  {row.name} ({kindLabel(row.kind)}): {reasonLabel(row)}
                </li>
              ))}
              {outcome.skipped.length > 20 ? <li>… +{outcome.skipped.length - 20}</li> : null}
            </ul>
          ) : null}
        </div>
      ) : null}
      {sources === null ? null : sources.length === 0 ? <Empty>{t("importAgentsNone")}</Empty> : sources.map((source) => (
        <Fragment key={source.id}>
          <div className="px-4 py-2 text-caption text-tertiary">{source.label}</div>
          {source.items.map((item) => {
            const key = `${source.id}\u0000${item.id}`;
            return (
              <Row
                key={key}
                label={item.name}
                hint={`${kindLabel(item.kind)} · ${item.detail}`}
              >
                <Switch
                  checked={picked.has(key)}
                  disabled={busy}
                  ariaLabel={item.name}
                  data-testid={`import-agent-${source.id}-${item.id}`}
                  onCheckedChange={() => toggle(key)}
                />
              </Row>
            );
          })}
        </Fragment>
      ))}
    </Card>
  );
}

/** Extra writable directories and worktree details of the open conversation. */
function SessionDirsCard({ session }: { session: SessionState | null }) {
  const { t } = useSettingsStrings();
  const [dirs, setDirs] = useState<string[]>(() => session?.extra_dirs ?? []);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    setDirs(session?.extra_dirs ?? []);
  }, [session?.id, session?.extra_dirs]);
  const apply = async (next: string[]): Promise<boolean> => {
    if (!session) return false;
    setBusy(true);
    setFailure(null);
    try {
      const result = await api.setExtraDirs(session.id, next);
      setDirs(result.extra_dirs);
      return true;
    } catch (error: unknown) {
      setFailure(why(error));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const add = () => {
    const dir = text.trim();
    if (!dir) return Promise.resolve(false);
    setText("");
    return apply([...dirs, dir]);
  };
  if (!session) return <Card title={t("cardSessionDirs")}><Empty>{t("extraDirsNoSession")}</Empty></Card>;
  return (
    <Card title={t("cardSessionDirs")}>
      {session.worktree ? (
        <Row label={t("worktreeBranch")} hint={session.cwd}>
          <Value>{session.worktree_branch || "worktree"}</Value>
        </Row>
      ) : null}
      <Row label={t("extraDirsAdd")} hint={t("extraDirsHint")}>
        <div className="flex items-center gap-2">
          <Input
            value={text}
            onChange={setText}
            onKeyDown={(event) => { if (event.key === "Enter") add(); }}
            className="w-72"
            aria-label={t("extraDirsAdd")}
            placeholder={t("extraDirsPlaceholder")}
            data-testid="extra-dirs-input"
          />
          <ActionButton size="sm" variant="outline" data-testid="extra-dirs-add" disabled={busy || text.trim() === ""} onAction={add}>
            {t("extraDirsAdd")}
          </ActionButton>
        </div>
      </Row>
      {failure ? (
        <Alert data-testid="extra-dirs-failure" variant="destructive">
          <AlertIcon />
          <AlertContent>
            <AlertTitle>{t("toolsReadFailed")}</AlertTitle>
            <AlertDescription>{failure}</AlertDescription>
          </AlertContent>
        </Alert>
      ) : null}
      {dirs.map((dir) => (
        <Row key={dir} label={dir}>
          <ActionButton size="sm" variant="outline" disabled={busy} onAction={() => apply(dirs.filter((row) => row !== dir))}>
            {t("extraDirsRemove")}
          </ActionButton>
        </Row>
      ))}
    </Card>
  );
}

export type DataPageSection = "sessions" | "import" | "advanced";

function trashBytesLabel(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/** Deleted conversations kept in `<home>/trash`: restore, purge one or all, and auto-clean after N days. */
function TrashCard({
  settings,
  change,
  onRestored,
}: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => void;
  onRestored: () => void;
}) {
  const { t } = useSettingsStrings();
  const [items, setItems] = useState<TrashRow[] | null>(null);
  const [totalBytes, setTotalBytes] = useState(0);
  const [askingPurge, setAskingPurge] = useState<string | null>(null);
  const [askingAll, setAskingAll] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [daysText, setDaysText] = useState(String(typeof settings.trash_retention_days === "number" ? settings.trash_retention_days : 30));

  const reload = () => api.trash().then((data) => { setItems(data.items); setTotalBytes(data.totalBytes); }).catch(() => setItems([]));
  useEffect(() => { void reload(); }, []);
  useEffect(() => {
    if (typeof settings.trash_retention_days === "number") setDaysText(String(settings.trash_retention_days));
  }, [settings.trash_retention_days]);

  const commitDays = () => {
    const n = Number(daysText.trim());
    if (!/^\d+$/.test(daysText.trim()) || !Number.isInteger(n) || n < 1 || n > 365) {
      setDaysText(String(typeof settings.trash_retention_days === "number" ? settings.trash_retention_days : 30));
      return;
    }
    if (n !== settings.trash_retention_days) change("trash_retention_days", n);
  };

  const doRestore = async (entryName: string) => {
    setFailure(null);
    try {
      const res = await api.restoreTrash(entryName);
      if (!res.ok) { setFailure(res.error || t("trashActionFailed")); return; }
      await reload();
      onRestored();
    } catch (err) {
      setFailure(why(err));
    }
  };
  const doPurge = async (entryName?: string) => {
    setFailure(null);
    try {
      const res = await api.purgeTrash(entryName);
      if (!res.ok) { setFailure(res.error || t("trashActionFailed")); await reload(); return; }
      await reload();
    } catch (err) {
      setFailure(why(err));
    }
  };

  return (
    <Card title={t("cardTrash")}>
      <Row label={t("trashAutoClean")} hint={t("trashAutoCleanHint")}>
        <Switch
          checked={settings.trash_auto_clean === true}
          ariaLabel={t("trashAutoClean")}
          data-testid="trash-auto-clean"
          onCheckedChange={(on) => change("trash_auto_clean", on)}
        />
      </Row>
      {settings.trash_auto_clean === true ? (
        <Row label={t("trashRetentionDays")} hint={t("trashRetentionDaysHint")}>
          <Input
            value={daysText}
            onChange={setDaysText}
            onBlur={commitDays}
            onKeyDown={(event) => { if (event.key === "Enter") commitDays(); }}
            className="w-24"
            inputMode="numeric"
            aria-label={t("trashRetentionDays")}
            data-testid="trash-retention-days"
          />
        </Row>
      ) : null}
      {items !== null && items.length > 0 ? (
        <Row
          label={t("trashSummary", { count: items.length, size: trashBytesLabel(totalBytes) })}
          hint={t("trashSummaryHint")}
        >
          <ConfirmButton
            armed={askingAll}
            label={t("trashEmptyAll")}
            confirmLabel={t("trashEmptyAllAsk")}
            onArm={() => setAskingAll(true)}
            onConfirm={() => { setAskingAll(false); return doPurge(); }}
            onDisarm={() => setAskingAll(false)}
            testId="trash-purge-all"
            confirmTestId="trash-purge-all-confirm"
          />
        </Row>
      ) : null}
      {items === null ? null : items.length === 0 ? <Empty>{t("trashEmpty")}</Empty> : items.map((row) => (
        <Row
          key={row.entryName}
          label={row.title || t("archivedUntitled")}
          hint={`${row.project ? `${row.project} · ` : ""}${trashBytesLabel(row.bytes)} · ${new Date(row.trashedAt).toLocaleDateString()}`}
        >
          <div className="flex gap-2">
            <ActionButton
              variant="secondary"
              size="sm"
              data-testid="trash-restore"
              onAction={() => doRestore(row.entryName)}
            >
              {t("trashRestore")}
            </ActionButton>
            <ConfirmButton
              armed={askingPurge === row.entryName}
              label={t("archivedDelete")}
              confirmLabel={t("archivedDeleteAsk")}
              onArm={() => setAskingPurge(row.entryName)}
              onConfirm={() => { setAskingPurge(null); return doPurge(row.entryName); }}
              onDisarm={() => setAskingPurge(null)}
              testId="trash-purge"
              confirmTestId="trash-purge-confirm"
            />
          </div>
        </Row>
      ))}
      {failure && (
        <Alert data-testid="trash-failure" variant="destructive">
          <AlertIcon />
          <AlertContent>
            <AlertTitle>{t("trashActionFailed")}</AlertTitle>
            <AlertDescription>{failure}</AlertDescription>
          </AlertContent>
        </Alert>
      )}
    </Card>
  );
}

export function DataPage({ overview, settings, session, change, section }: {
  overview: Overview | null;
  settings: Record<string, unknown>;
  session: SessionState | null;
  // Required, not optional: a control that writes a setting must not be able to render on a page
  // that was never given the write, which is how the side-question switch came to do nothing.
  change: (key: string, value: unknown) => void;
  section?: DataPageSection;
}) {
  const { t } = useSettingsStrings();
  const show = (part: DataPageSection) => section === undefined || section === part;
  const projects = overview?.projects ?? [];
  const paths = (settings.paths ?? {}) as Record<string, string>;
  // The conversations put away: each can be brought back to its project or deleted for good.
  const [archived, setArchived] = useState<SessionRow[] | null>(null);
  useEffect(() => {
    let alive = true;
    void api.archived()
      .then((data) => { if (alive) setArchived(data.sessions); })
      .catch(() => { if (alive) setArchived([]); });
    return () => { alive = false; };
  }, []);
  const keep = (id: string) => setArchived((current) => (current ?? []).filter((row) => row.id !== id));
  // A conversation leaves the list only once the service has done what was asked of it; when that
  // fails the row stays and the card says why.
  const [failure, setFailure] = useState<string | null>(null);
  const [askingDelete, setAskingDelete] = useState<string | null>(null);
  const [worktreeBusy, setWorktreeBusy] = useState<string | null>(null);
  const [worktreeFailure, setWorktreeFailure] = useState<string | null>(null);
  const makeWorktree = async (folder: string): Promise<boolean> => {
    setWorktreeBusy(folder);
    setWorktreeFailure(null);
    try {
      const made = await api.createSession(folder, { worktree: true });
      window.dispatchEvent(new CustomEvent("nexon:open-session", { detail: { id: made.id } }));
      return true;
    } catch (error: unknown) {
      setWorktreeFailure(why(error));
      return false;
    } finally {
      setWorktreeBusy(null);
    }
  };
  const act = async (id: string, action: () => Promise<unknown>): Promise<boolean> => {
    setFailure(null);
    try {
      await action();
      keep(id);
      return true;
    } catch (error: unknown) {
      setFailure(error instanceof Error ? error.message : String(error));
      return false;
    }
  };
  return (
    <>
      {show("sessions") ? (
        <>
          <Card title={t("cardSideQuestions")}>
            <Row label={t("sideQuestions")} hint={t("sideQuestionsHint")}>
              <Switch
                checked={settings.side_questions === true}
                ariaLabel={t("sideQuestions")}
                data-testid="side-questions"
                onCheckedChange={(on) => change("side_questions", on)}
              />
            </Row>
          </Card>
          <Card title={t("cardArchived")}>
        {archived === null ? null : archived.length === 0 ? <Empty>{t("archivedEmpty")}</Empty> : archived.map((row) => (
          <Row key={row.id} label={row.title || t("archivedUntitled")} hint={row.project}>
            <div className="flex gap-2">
              <ActionButton
                variant="secondary"
                size="sm"
                data-testid="archived-restore"
                onAction={() => act(row.id, () => api.flag(row.id, "archived", false))}
              >
                {t("archivedRestore")}
              </ActionButton>
              <ConfirmButton
                armed={askingDelete === row.id}
                label={t("archivedDelete")}
                confirmLabel={t("archivedDeleteAsk")}
                onArm={() => setAskingDelete(row.id)}
                onConfirm={() => { setAskingDelete(null); return act(row.id, () => api.remove(row.id)); }}
                onDisarm={() => setAskingDelete(null)}
                testId="archived-delete"
                confirmTestId="archived-delete-confirm"
              />
            </div>
          </Row>
        ))}
        {failure && (
          <Alert data-testid="archived-failure" variant="destructive">
            <AlertIcon />
            <AlertContent>
              <AlertTitle>{t("archivedActionFailed")}</AlertTitle>
              <AlertDescription>{failure}</AlertDescription>
            </AlertContent>
          </Alert>
        )}
      </Card>
      <TrashCard settings={settings} change={change} onRestored={() => {}} />
      <Card title={t("cardWorkspaces")}>
        {worktreeFailure ? (
          <Alert data-testid="worktree-failure" variant="destructive">
            <AlertIcon />
            <AlertContent>
              <AlertTitle>{t("toolsReadFailed")}</AlertTitle>
              <AlertDescription>{worktreeFailure}</AlertDescription>
            </AlertContent>
          </Alert>
        ) : null}
        {projects.length === 0 ? <Empty>{t("workspacesEmpty")}</Empty> : projects.map((project) => (
          <Row key={project.path ?? project.name} label={project.name} hint={project.path ?? undefined}>
            <div className="flex items-center gap-2">
              <Value>{t("sessionsCount", { count: project.count })}</Value>
              {project.path ? (
                <ActionButton
                  size="sm"
                  variant="outline"
                  data-testid={`project-worktree-${project.name}`}
                  disabled={worktreeBusy !== null}
                  onAction={() => makeWorktree(project.path as string)}
                >
                  {t("worktreeNew")}
                </ActionButton>
              ) : null}
            </div>
          </Row>
        ))}
      </Card>
          <BranchesCard />
          <SessionDirsCard session={session} />
        </>
      ) : null}
      {show("import") ? <ImportAgentsCard /> : null}
      {show("advanced") ? (
        <>
          <Card title={t("cardAdvanced")}>
            <Row label={t("dataFolder")}><Value>{String(settings.home ?? "")}</Value></Row>
            <Row label={t("configPath")}><Value>{paths.config ?? ""}</Value></Row>
            <Row label={t("sessionsPath")}><Value>{paths.sessions ?? ""}</Value></Row>
          </Card>
          <DeveloperCard settings={settings} change={change ?? (() => undefined)} />
        </>
      ) : null}
    </>
  );
}
