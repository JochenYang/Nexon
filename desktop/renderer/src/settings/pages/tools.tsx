"use client";

/**
 * Tools: what this folder offers the model, and what Nexon keeps on this machine. The page is a
 * strip of cards that each name one part — web search, MCP servers, tools, skills, hooks — and
 * show that part alone, so nothing has to be scrolled past to reach a setting.
 */

import { Fragment, useEffect, useRef, useState } from "react";
import { BookOpen, Globe, Server, Webhook, Wrench, type LucideIcon } from "lucide-react";
import { api, type HookRow, type KeyDescription, type McpServerRow, type Overview, type SessionRow, type SessionState } from "../../api";
import { Button } from "@/components/motion/button";
import { Alert, AlertContent, AlertDescription, AlertIcon, AlertTitle } from "@/components/motion/alert";
import { Switch } from "@/components/motion/switch";
import { Textarea } from "@/components/motion/textarea";
import { cn } from "@/lib/utils";
import { Card, ConfirmButton, Empty, Field, Input, Row, useScrollRestore, Value } from "../shared";
import { useSettingsStrings, type SettingsTranslate } from "../use-settings-strings";

type McpData = Awaited<ReturnType<typeof api.mcp>>;
type SkillsData = Awaited<ReturnType<typeof api.skills>>;
type HooksData = Awaited<ReturnType<typeof api.hooks>>;

const STATE_LABELS: Record<string, string> = {
  starting: "stateStarting",
  ready: "stateReady",
  failed: "stateFailed",
  stopped: "stateStopped",
};

/** The events a hook can run on; the service ignores any other name. */
const HOOK_EVENTS = ["SessionStart", "PreToolUse", "PostToolUse", "TurnEnd"] as const;

/** The reason a request gave, as one line for a card to show. */
function why(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The name of a source as the page shows it: the user's own, or this folder's. */
function sourceLabel(source: string, t: SettingsTranslate): string {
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

/**
 * The built-in web search: the endpoint it calls and the key it sends. The key is kept with the
 * provider keys, so this card only ever sees its status and a mask.
 */
function SearchCard({ settings, reloadSettings }: {
  settings: Record<string, unknown>;
  reloadSettings: () => Promise<void>;
}) {
  const { t } = useSettingsStrings();
  const saved = String(settings.search_url ?? "");
  const [url, setUrl] = useState(saved);
  const [key, setKey] = useState("");
  const [status, setStatus] = useState<KeyDescription | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // A change of host the service refused because the saved key would travel there. The card keeps
  // the typed address and offers the one way forward: say that it is what the person means.
  const [redirect, setRedirect] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // The field follows what the service holds, so a refused save never leaves a value the service
  // does not have on screen.
  useEffect(() => { setUrl(saved); }, [saved]);
  useEffect(() => {
    let alive = true;
    void api.searchKey()
      .then((data) => { if (alive) setStatus(data.key); })
      .catch((error: unknown) => { if (alive) setFailure(error instanceof Error ? error.message : String(error)); });
    return () => { alive = false; };
  }, []);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setFailure(null);
    try {
      await action();
    } catch (error: unknown) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  const saveUrl = (confirm = false) => run(async () => {
    if (!confirm) setRedirect(null);
    try {
      await api.saveSetting("search_url", url.trim() === "" ? null : url.trim(), confirm);
      setRedirect(null);
      await reloadSettings();
    } catch (error: unknown) {
      const refusal = error as { code?: string; host?: string } | null;
      if (refusal?.code !== "search-key-redirect") throw error;
      setRedirect(refusal.host ?? "");
    }
  });
  const saveKey = () => run(async () => {
    const data = await api.saveSearchKey(key.trim());
    setStatus(data.key);
    setKey("");
  });
  const clearKey = () => run(async () => {
    const data = await api.saveSearchKey(null);
    setStatus(data.key);
    setKey("");
  });

  return (
    <Card title={t("cardSearch")}>
      <Row label={t("searchEndpoint")} hint={t("searchEndpointHint")}>
        <div className="flex items-center gap-2">
          <Input
            data-testid="search-url"
            className="w-72"
            value={url}
            onChange={setUrl}
            // While the service is asking about a new host, the field holds exactly the address the
            // question is about: editing it would make the answer apply to something else.
            disabled={redirect !== null}
            placeholder="https://api.search.example/search"
          />
          <Button size="sm" data-testid="search-url-save" disabled={busy || redirect !== null} onClick={() => void saveUrl()}>
            {t("searchSave")}
          </Button>
        </div>
      </Row>
      <Row
        label={t("searchKey")}
        hint={status?.configured ? `${t("searchKeySaved")} ${status.masked ?? ""}` : t("searchKeyHint")}
      >
        <div className="flex items-center gap-2">
          <Input
            type="password"
            data-testid="search-key"
            className="w-72"
            value={key}
            onChange={setKey}
          />
          <Button size="sm" data-testid="search-key-save" disabled={busy || key.trim() === ""} onClick={() => void saveKey()}>
            {t("searchSave")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            data-testid="search-key-clear"
            disabled={busy || !status?.configured}
            onClick={() => void clearKey()}
          >
            {t("searchKeyClear")}
          </Button>
        </div>
      </Row>
      {redirect !== null && (
        <Alert data-testid="search-redirect" variant="warning">
          <AlertIcon />
          <AlertContent>
            <AlertTitle>{t("searchRedirectTitle")}</AlertTitle>
            <AlertDescription>
              {t("searchRedirectBody", { host: redirect })}
              <div className="mt-2 flex gap-2">
                <Button size="sm" data-testid="search-redirect-confirm" disabled={busy} onClick={() => void saveUrl(true)}>
                  {t("searchRedirectConfirm")}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="search-redirect-cancel"
                  disabled={busy}
                  onClick={() => { setRedirect(null); setUrl(saved); }}
                >
                  {t("searchRedirectCancel")}
                </Button>
              </div>
            </AlertDescription>
          </AlertContent>
        </Alert>
      )}
      {failure && (
        <Alert data-testid="search-failure" variant="destructive">
          <AlertIcon />
          <AlertContent>
            <AlertTitle>{t("searchFailed")}</AlertTitle>
            <AlertDescription>{failure}</AlertDescription>
          </AlertContent>
        </Alert>
      )}
    </Card>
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
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // Leaving the editor must not leave the row a person was working on somewhere else: the editor
  // opens where that row stands, and the page's scroll is put back when it closes.
  useScrollRestore(editor !== null, "[data-testid=mcp-editor]");

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await action();
    } catch (error: unknown) {
      setProblem(why(error));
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
        <Button size="sm" data-testid="mcp-save" disabled={busy} onClick={() => void save()}>
          {t("mcpSave")}
        </Button>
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
          <Button
            variant="outline"
            size="sm"
            data-testid="mcp-reload"
            disabled={busy}
            onClick={() => run(async () => {
              if (sessionId) await api.reloadMcp(sessionId);
              else await api.reloadMcpWithoutSession();
              reload();
            })}
          >
            {t("mcpReload")}
          </Button>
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
        const own = server.scope !== "project";
        return (
          <Row
            key={server.name}
            label={server.name}
            hint={server.blocked || server.error || (own ? server.type : `${server.type} · ${t("mcpReadOnly")}`)}
          >
            <div className="flex items-center gap-2">
              <Value>
                {server.blocked ? t("stateBlocked") : t(STATE_LABELS[server.state] ?? server.state)}
                {" · "}
                {t("toolsCount", { count: server.tools })}
              </Value>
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
        );
      })}
      {problem && <Problem reason={problem} title={t("mcpActionFailed")} testId="mcp-problem" />}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/**
 * Every tool this conversation offers the model, with a switch for each. The switches show what
 * the service applies, so a save it refused leaves the tool as it was.
 */
function ToolsCard({ mcp, change, note }: {
  mcp: McpData;
  change: (key: string, value: unknown) => void;
  /** Said under the rows when the list is not the whole story, as it is with no conversation open. */
  note?: string;
}) {
  const { t } = useSettingsStrings();
  const rows = [
    ...(mcp.builtin ?? []).map((tool) => ({ name: tool.name, description: tool.description, disabled: tool.disabled })),
    ...mcp.tools.map((tool) => ({
      name: tool.qualified,
      description: tool.description,
      disabled: tool.disabled === true,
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
    // The names come from what the service says is off now, not from the saved setting: a name
    // that no longer belongs to any tool must not be carried along.
    const off = new Set(rows.filter((row) => row.disabled).map((row) => row.name));
    pending.current.set(name, !on);
    for (const [pendingName, disabled] of pending.current) {
      if (disabled) off.add(pendingName);
      else off.delete(pendingName);
    }
    change("disabled_tools", [...off]);
  };
  return (
    <Card title={t("cardTools")}>
      {rows.length === 0 ? <Empty>{t("toolsNone")}</Empty> : rows.map((row) => (
        <Row key={row.name} label={row.name} hint={row.description}>
          <Switch
            checked={!row.disabled}
            ariaLabel={t("toolsUse", { name: row.name })}
            onCheckedChange={(on) => switchTool(row.name, on)}
          />
        </Row>
      ))}
      {note ? <p className="px-4 pb-3 text-caption text-tertiary" data-testid="tools-note">{note}</p> : null}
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

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await action();
    } catch (error: unknown) {
      setProblem(why(error));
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
  const saveEditor = () => {
    if (!editor) return;
    const command = editor.command.trim();
    if (command === "") { setProblem(t("hooksCommandRequired")); return; }
    const timeout = editor.timeout.trim() === "" ? undefined : Number(editor.timeout);
    if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
      setProblem(t("hooksTimeoutInvalid"));
      return;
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
    void saveRows(next);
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
              <Button
                size="sm"
                data-testid="hooks-save"
                disabled={locked}
                onClick={() => {
                  let next: HookRow[];
                  try {
                    next = hooksFromJson(JSON.parse(text) as unknown, t);
                  } catch (error: unknown) {
                    setProblem(error instanceof SyntaxError ? t("hooksImportNotJson") : why(error));
                    return;
                  }
                  void saveRows(next);
                }}
              >
                {t("hooksSave")}
              </Button>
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
                onConfirm={() => void saveRows(rows.filter((_, at) => at !== index))}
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
              <Button size="sm" data-testid="hooks-form-save" disabled={busy} onClick={saveEditor}>
                {t("hooksSave")}
              </Button>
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

type ToolTab = "search" | "mcp" | "tools" | "skills" | "hooks";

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
    <button
      type="button"
      role="tab"
      aria-selected={active}
      data-testid={testId}
      onClick={onClick}
      className={cn(
        "flex min-w-0 items-center gap-2 rounded-lg border border-border px-3 py-2 text-left outline-none transition-colors",
        "focus-visible:ring-2 focus-visible:ring-ring",
        active ? "bg-muted text-foreground" : "bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground",
      )}
    >
      <Icon className="size-icon-s shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-caption">{label}</span>
      {count === null ? null : <span className="shrink-0 text-caption text-tertiary">{count}</span>}
    </button>
  );
}

export function ToolsPage({ session, settings, change, reloadSettings }: {
  session: SessionState | null;
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => void;
  reloadSettings: () => Promise<void>;
}) {
  const { t } = useSettingsStrings();
  const [tab, setTab] = useState<ToolTab>("mcp");
  const [data, setData] = useState<{ mcp: McpData | null; skills: SkillsData | null; hooks: HooksData | null } | null>(null);
  /** Why one of the three reads failed; a card whose read failed says so instead of showing nothing. */
  const [failures, setFailures] = useState<{ mcp: string | null; skills: string | null; hooks: string | null }>({ mcp: null, skills: null, hooks: null });
  /** Bumped to read the three again, after a change to a server. */
  const [again, setAgain] = useState(0);
  const reload = () => setAgain((count) => count + 1);
  // The list of tools follows the saved setting: when it changes the page asks the service what
  // it applies now, and a refused save shows up as the tools it kept.
  const off = Array.isArray(settings.disabled_tools) ? (settings.disabled_tools as unknown[]).join("\n") : "";

  useEffect(() => {
    let alive = true;
    const read = async <T,>(ask: () => Promise<T>): Promise<{ value: T | null; error: string | null }> => {
      try {
        return { value: await ask(), error: null };
      } catch (error: unknown) {
        return { value: null, error: why(error) };
      }
    };
    // With no conversation open the page still works: the servers, the skills and the hooks are
    // read from this folder's files, and nothing is started for a conversation that does not exist.
    const id = session?.id;
    void (async () => {
      const [mcp, skills, hooks] = await Promise.all([
        read(() => (id ? api.mcp(id) : api.mcpWithoutSession())),
        read(() => (id ? api.skills(id) : api.skillsWithoutSession())),
        read(() => (id ? api.hooks(id) : api.hooksWithoutSession())),
      ]);
      if (!alive) return;
      setData({ mcp: mcp.value, skills: skills.value, hooks: hooks.value });
      setFailures({ mcp: mcp.error, skills: skills.error, hooks: hooks.error });
    })();
    return () => { alive = false; };
  }, [session?.id, again, off]);

  const servers = data?.mcp?.servers ?? [];
  const skills = data?.skills?.skills ?? [];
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
    { id: "search", label: t("cardSearch"), icon: Globe, count: null },
    { id: "mcp", label: t("cardMcp"), icon: Server, count: count(servers.length, failures.mcp !== null) },
    { id: "tools", label: t("cardTools"), icon: Wrench, count: count(toolCount, failures.mcp !== null) },
    { id: "skills", label: t("cardSkills"), icon: BookOpen, count: count(skills.length, failures.skills !== null) },
    { id: "hooks", label: t("cardHooks"), icon: Webhook, count: count(hooks.length, failures.hooks !== null) },
  ];

  return (
    <>
      <div role="tablist" aria-label={t("pageTools")} className="grid grid-cols-5 gap-2">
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
      {tab === "search" ? <SearchCard settings={settings} reloadSettings={reloadSettings} /> : null}
      {tab === "mcp" ? (
        <McpCard sessionId={session?.id ?? null} servers={servers} failure={failures.mcp ?? data?.mcp?.error ?? null} reload={reload} />
      ) : null}
      {tab === "tools" ? (
        data?.mcp
          ? <ToolsCard mcp={data.mcp} change={change} note={session ? undefined : t("toolsNoSessionMcp")} />
          : <Card title={t("cardTools")}><Empty>{t("toolsNone")}</Empty></Card>
      ) : null}
      {tab === "skills" ? (
        <Card title={t("cardSkills")}>
          {failures.skills ? <ReadFailed reason={failures.skills} /> : skills.length === 0 ? <Empty>{t("skillsEmpty")}</Empty> : skills.map((skill) => (
            <Row key={skill.path} label={skill.name} hint={skill.description || skill.error}>
              <Value>{sourceLabel(skill.source, t)}</Value>
            </Row>
          ))}
        </Card>
      ) : null}
      {tab === "hooks" ? (
        <HooksCard others={data?.hooks ?? null} othersFailed={failures.hooks} reload={reload} />
      ) : null}
    </>
  );
}

export function DataPage({ overview, settings }: {
  overview: Overview | null;
  settings: Record<string, unknown>;
}) {
  const { t } = useSettingsStrings();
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
  const act = (id: string, action: () => Promise<unknown>) => {
    setFailure(null);
    void action()
      .then(() => keep(id))
      .catch((error: unknown) => setFailure(error instanceof Error ? error.message : String(error)));
  };
  return (
    <>
      <Card title={t("cardArchived")}>
        {archived === null ? null : archived.length === 0 ? <Empty>{t("archivedEmpty")}</Empty> : archived.map((row) => (
          <Row key={row.id} label={row.title || t("archivedUntitled")} hint={row.project}>
            <div className="flex gap-2">
              <Button
                variant="secondary"
                size="sm"
                data-testid="archived-restore"
                onClick={() => act(row.id, () => api.flag(row.id, "archived", false))}
              >
                {t("archivedRestore")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                data-testid="archived-delete"
                onClick={() => act(row.id, () => api.remove(row.id))}
              >
                {t("archivedDelete")}
              </Button>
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
      <Card title={t("cardWorkspaces")}>
        {projects.length === 0 ? <Empty>{t("workspacesEmpty")}</Empty> : projects.map((project) => (
          <Row key={project.path ?? project.name} label={project.name} hint={project.path ?? undefined}>
            <Value>{t("sessionsCount", { count: project.count })}</Value>
          </Row>
        ))}
      </Card>
      <Card title={t("cardAdvanced")}>
        <Row label={t("dataFolder")}><Value>{String(settings.home ?? "")}</Value></Row>
        <Row label={t("configPath")}><Value>{paths.config ?? ""}</Value></Row>
        <Row label={t("sessionsPath")}><Value>{paths.sessions ?? ""}</Value></Row>
      </Card>
    </>
  );
}
