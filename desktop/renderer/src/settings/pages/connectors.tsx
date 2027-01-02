"use client";

/**
 * Connectors: the host-managed catalog of external apps, grouped into collaboration & docs and
 * mail. Each card shows its brand mark, state badge and the actions that fit that state; a mail
 * card keeps its address + authorization code form inline and only reports Connected after the
 * service verified the login. Custom connectors (a remote URL or a local command) are added,
 * edited and deleted on this page and never appear in the MCP manager.
 */

import { useEffect, useState } from "react";
import { AlertCircle, Check } from "lucide-react";
import { api, type ConnectorRow, type CustomConnectorInput } from "../../api";
import { Button } from "@/components/motion/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Switch } from "@/components/motion/switch";
import { Card, ConfirmButton, Empty, Input } from "../shared";
import { Textarea } from "@/components/motion/textarea";
import { PasswordReveal } from "@/components/motion/password-reveal";
import { useSettingsStrings } from "../use-settings-strings";
import { useI18n } from "../../i18n";
import { ConnectorIcon } from "./connector-icons";

function openExternalUrl(url: string): void {
  const bridge = (window as { nexonDesktop?: { openExternal?: (url: string) => Promise<unknown> } }).nexonDesktop;
  if (bridge?.openExternal) {
    void bridge.openExternal(url).catch(() => undefined);
    return;
  }
  window.open(url, "_blank", "noopener");
}

function labelOf(row: ConnectorRow, locale: string): string {
  return row.name[locale] ?? row.name["zh-CN"] ?? row.connectorId;
}

function descriptionOf(row: ConnectorRow, locale: string): string {
  return row.description[locale] ?? row.description["zh-CN"] ?? "";
}

interface CustomFormState {
  /** Set when editing an existing custom connector. */
  id?: string;
  name: string;
  description: string;
  transport: "http" | "stdio";
  url: string;
  headersText: string;
  command: string;
  argsText: string;
  envText: string;
}

const EMPTY_CUSTOM_FORM: CustomFormState = {
  name: "",
  description: "",
  transport: "http",
  url: "",
  headersText: "",
  command: "",
  argsText: "",
  envText: "",
};

function parseKeyValueLines(text: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const at = line.search(/[:=]/);
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    if (key) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Split a command line of arguments, keeping quoted runs (including spaces) in one token. */
function parseArgsLine(text: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < text.length) {
        i += 1;
        current += text[i]!;
      } else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) out.push(current);
  return out;
}

/** Quote an argument for display in the args field when it contains whitespace or quotes. */
function quoteArg(arg: string): string {
  return /[\s"']/.test(arg) ? `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : arg;
}

function customToForm(custom: CustomConnectorInput | undefined, id?: string): CustomFormState {
  if (!custom) return { ...EMPTY_CUSTOM_FORM, id };
  return {
    id,
    name: custom.name,
    description: custom.description ?? "",
    transport: custom.transport,
    url: custom.url ?? "",
    headersText: custom.headers ? Object.entries(custom.headers).map(([k, v]) => `${k}: ${v}`).join("\n") : "",
    command: custom.command ?? "",
    argsText: (custom.args ?? []).map(quoteArg).join(" "),
    envText: custom.env ? Object.entries(custom.env).map(([k, v]) => `${k}=${v}`).join("\n") : "",
  };
}

function formToCustom(form: CustomFormState): { ok: true; value: CustomConnectorInput } | { ok: false; error: "name" | "url" | "command" } {
  const name = form.name.trim();
  if (!name) return { ok: false, error: "name" };
  const description = form.description.trim();
  const base = { name, ...(description ? { description } : {}) };
  if (form.transport === "http") {
    const url = form.url.trim();
    if (!url) return { ok: false, error: "url" };
    const headers = parseKeyValueLines(form.headersText);
    return { ok: true, value: { ...base, transport: "http", url, ...(headers ? { headers } : {}) } };
  }
  const command = form.command.trim();
  if (!command) return { ok: false, error: "command" };
  const args = form.argsText.trim() ? parseArgsLine(form.argsText.trim()) : undefined;
  const env = parseKeyValueLines(form.envText);
  return {
    ok: true,
    value: { ...base, transport: "stdio", command, ...(args ? { args } : {}), ...(env ? { env } : {}) },
  };
}

function Badge({ row, t, authorizing }: { row: ConnectorRow; t: (key: string, values?: Record<string, string | number>) => string; authorizing: boolean }) {
  const state = authorizing ? "authorizing" : row.state;
  if (state === "connected") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-pen-green/10 px-2 py-0.5 text-[11px] font-medium text-pen-green">
        <Check className="size-3" aria-hidden="true" />
        {t("connectorConnected")}
      </span>
    );
  }
  if (state === "authorizing") {
    return <span className="rounded-full bg-pen-orange/10 px-2 py-0.5 text-[11px] font-medium text-pen-orange">{t("connectorAuthInProgress")}</span>;
  }
  if (state === "starting") {
    return <span className="rounded-full bg-pen-orange/10 px-2 py-0.5 text-[11px] font-medium text-pen-orange">{t("connectorStarting")}</span>;
  }
  if (state === "disabled") {
    return <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground">{t("connectorDisabled")}</span>;
  }
  if (state === "needs-reauth") {
    return <span className="rounded-full bg-pen-orange/10 px-2 py-0.5 text-[11px] font-medium text-pen-orange">{t("connectorNeedsReauth")}</span>;
  }
  if (state === "dependency-missing") {
    return <span className="rounded-full bg-pen-orange/10 px-2 py-0.5 text-[11px] font-medium text-pen-orange">{t("connectorDependencyMissing")}</span>;
  }
  if (state === "error") {
    return <span className="rounded-full bg-pen-pink/10 px-2 py-0.5 text-[11px] font-medium text-pen-pink">{t("connectorError")}</span>;
  }
  return <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground">{t("connectorNeedsAuth")}</span>;
}

export function ConnectorsPage({ settings, change }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => void;
}) {
  const { t } = useSettingsStrings();
  const { locale } = useI18n();
  const [rows, setRows] = useState<ConnectorRow[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string>("");
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [authorizing, setAuthorizing] = useState<Record<string, boolean>>({});
  const [mailAddress, setMailAddress] = useState<Record<string, string>>({});
  const [mailSecret, setMailSecret] = useState<Record<string, string>>({});
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [lastFailed, setLastFailed] = useState<Record<string, boolean>>({});
  const [customForm, setCustomForm] = useState<CustomFormState | null>(null);
  const [customError, setCustomError] = useState("");
  const [savingCustom, setSavingCustom] = useState(false);
  /** A local command connector is saved only after the person confirms it will run a program. */
  const [stdioArmed, setStdioArmed] = useState(false);
  const [deleteArmed, setDeleteArmed] = useState<string | null>(null);
  const [uninstallArmed, setUninstallArmed] = useState<string | null>(null);
  // Any edit to the form drops the stdio confirmation: the warning must match what is saved.
  useEffect(() => {
    setStdioArmed(false);
  }, [customForm]);

  const load = async (): Promise<void> => {
    try {
      const result = await api.connectors();
      setRows(result.connectors);
      setError("");
    } catch {
      setError(t("connectorsLoadFailed"));
    }
  };

  // A saved custom connector starts in the background: poll while any row is still starting so
  // the badge settles to connected or error without the person reopening the page.
  const hasStarting = rows?.some((row) => row.state === "starting") === true;
  useEffect(() => {
    if (!hasStarting) return;
    const timer = window.setTimeout(() => { void load(); }, 1500);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasStarting, rows]);

  useEffect(() => {
    let alive = true;
    let settle: number | undefined;
    void api.connectors()
      .then((result) => {
        if (!alive) return;
        setRows(result.connectors);
        setError("");
        // CLI statuses refresh in the background after the first read: re-read once shortly so
        // the card settles to the real signed-in state without reopening the page.
        if (result.connectors.some((row) => row.carrier === "cli" && row.enabled)) {
          settle = window.setTimeout(() => {
            void api.connectors().then((next) => { if (alive) setRows(next.connectors); }).catch(() => undefined);
          }, 1400);
        }
      })
      .catch(() => { if (alive) setError(t("connectorsLoadFailed")); });
    return () => { alive = false; if (settle !== undefined) window.clearTimeout(settle); };
    // Mount-time read; state changes come from this page's own actions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const clearRowError = (connectorId: string): void => {
    setRowErrors((prev) => {
      const next = { ...prev };
      delete next[connectorId];
      return next;
    });
  };

  const connect = async (row: ConnectorRow): Promise<void> => {
    clearRowError(row.connectorId);
    if (row.carrier === "mail") {
      const address = (mailAddress[row.connectorId] ?? "").trim();
      const secret = (mailSecret[row.connectorId] ?? "").trim();
      if (!address || !secret) {
        setRowErrors((prev) => ({ ...prev, [row.connectorId]: t("connectorMailFieldsRequired") }));
        return;
      }
    }
    setBusy(row.connectorId);
    try {
      const mail = row.carrier === "mail"
        ? { address: mailAddress[row.connectorId] ?? "", secret: mailSecret[row.connectorId] ?? "" }
        : undefined;
      const flow = await api.connectConnector(row.connectorId, mail);
      if (row.carrier === "mail") {
        setLastFailed((prev) => ({ ...prev, [row.connectorId]: false }));
        await load();
        return;
      }
      let openedUrl = flow.authorizationUrl ?? "";
      if (flow.authorizationUrl) openExternalUrl(flow.authorizationUrl);
      setAuthorizing((prev) => ({ ...prev, [row.connectorId]: true }));
      // The browser callback completes asynchronously: poll until the row reports connected or
      // error, for up to ten minutes. A multi-step CLI login (first-time app setup, then sign-in)
      // publishes the next link on the row, which the poll opens in turn.
      const deadline = Date.now() + 10 * 60 * 1000;
      const poll = async (): Promise<void> => {
        while (Date.now() < deadline) {
          await new Promise((resolve) => window.setTimeout(resolve, 2500));
          try {
            const result = await api.connectors();
            setRows(result.connectors);
            const current = result.connectors.find((item) => item.connectorId === row.connectorId);
            if (current?.authorizationUrl && current.authorizationUrl !== openedUrl) {
              openedUrl = current.authorizationUrl;
              openExternalUrl(current.authorizationUrl);
            }
            if (current && (current.state === "connected" || current.state === "error")) {
              setAuthorizing((prev) => ({ ...prev, [row.connectorId]: false }));
              return;
            }
          } catch {
            // keep polling: a transient failure is not the end of the flow
          }
        }
        setAuthorizing((prev) => ({ ...prev, [row.connectorId]: false }));
      };
      void poll();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      setRowErrors((prev) => ({ ...prev, [row.connectorId]: reason }));
      if (row.carrier === "mail") setLastFailed((prev) => ({ ...prev, [row.connectorId]: true }));
    } finally {
      setBusy("");
    }
  };

  const disconnect = async (row: ConnectorRow): Promise<void> => {
    setBusy(row.connectorId);
    clearRowError(row.connectorId);
    try {
      await api.disconnectConnector(row.connectorId);
      await load();
    } catch (err) {
      setRowErrors((prev) => ({ ...prev, [row.connectorId]: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusy("");
    }
  };

  const uninstallCli = async (row: ConnectorRow): Promise<void> => {
    setBusy(row.connectorId);
    clearRowError(row.connectorId);
    try {
      await api.uninstallCliConnector(row.connectorId);
      setUninstallArmed(null);
      await load();
    } catch (err) {
      setRowErrors((prev) => ({ ...prev, [row.connectorId]: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusy("");
    }
  };

  const toggle = async (row: ConnectorRow): Promise<void> => {
    setBusy(row.connectorId);
    try {
      await api.setConnectorEnabled(row.connectorId, !row.enabled);
      await load();
    } catch {
      setError(t("connectorsLoadFailed"));
    } finally {
      setBusy("");
    }
  };

  /** Retry a configured connector's service without touching any other connector or MCP server. */
  const retry = async (row: ConnectorRow): Promise<void> => {
    setBusy(row.connectorId);
    clearRowError(row.connectorId);
    try {
      const result = await api.refreshConnector(row.connectorId);
      if (result.error) setRowErrors((prev) => ({ ...prev, [row.connectorId]: result.error ?? "" }));
      await load();
    } catch (err) {
      setRowErrors((prev) => ({ ...prev, [row.connectorId]: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusy("");
    }
  };

  const offTools = new Set(
    Array.isArray(settings.disabled_tools)
      ? (settings.disabled_tools as unknown[]).filter((name): name is string => typeof name === "string")
      : [],
  );
  const policies = settings.tool_policies && typeof settings.tool_policies === "object" && !Array.isArray(settings.tool_policies)
    ? settings.tool_policies as Record<string, string>
    : {};
  const toggleTool = (qualified: string, on: boolean): void => {
    // Start from the complete saved set: tools that are not shown here (another server, a
    // connector that is offline) keep their disabled entries.
    const next = new Set(offTools);
    if (on) next.delete(qualified);
    else next.add(qualified);
    change("disabled_tools", [...next]);
  };
  const setToolPolicy = (qualified: string, value: string): void => {
    const next = { ...policies, [qualified]: value };
    for (const [key, val] of Object.entries(next)) {
      if (val === "auto") delete next[key];
    }
    change("tool_policies", next);
  };

  const saveCustom = async (): Promise<void> => {
    if (!customForm || savingCustom) return;
    const parsed = formToCustom(customForm);
    if (!parsed.ok) {
      setCustomError(t(parsed.error === "name" ? "customConnectorNameRequired" : parsed.error === "url" ? "customConnectorUrlRequired" : "customConnectorCommandRequired"));
      return;
    }
    // A stdio connector runs a local program with the user's own permissions and environment;
    // the first click only shows the warning, the second confirms.
    if (parsed.value.transport === "stdio" && !stdioArmed) {
      setStdioArmed(true);
      return;
    }
    setSavingCustom(true);
    setCustomError("");
    try {
      if (customForm.id) await api.updateCustomConnector(customForm.id, parsed.value);
      else await api.addCustomConnector(parsed.value);
      setCustomForm(null);
      setStdioArmed(false);
      await load();
    } catch (err) {
      setCustomError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingCustom(false);
    }
  };

  const deleteCustom = async (row: ConnectorRow): Promise<void> => {
    setBusy(row.connectorId);
    try {
      await api.deleteCustomConnector(row.connectorId);
      setDeleteArmed(null);
      await load();
    } catch (err) {
      setRowErrors((prev) => ({ ...prev, [row.connectorId]: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusy("");
    }
  };

  const noteFor = (row: ConnectorRow): string => {
    if (authorizing[row.connectorId]) return t("connectorAuthInBrowser");
    if (row.carrier === "custom") {
      const custom = row.custom;
      if (!custom) return "";
      return custom.transport === "http"
        ? custom.url ?? ""
        : [custom.command, ...(custom.args ?? [])].filter(Boolean).join(" ");
    }
    if (row.carrier === "cli") {
      return row.state === "connected" ? labelOf(row, locale) : t("connectorCliNote", { name: labelOf(row, locale) });
    }
    if (row.carrier === "mail") {
      if (row.state === "connected") return row.label ?? "";
      if (lastFailed[row.connectorId]) return t("connectorLastVerifyFailed");
      return busy === row.connectorId ? t("connectorMailTesting") : t("connectorMailVerify");
    }
    if (row.state === "connected") {
      return row.tools ? t("connectorToolsOnDemand", { count: row.tools }) : t("connectorConnected");
    }
    return t("connectorOAuthLabel");
  };

  const renderCard = (row: ConnectorRow) => {
    const isConnected = row.state === "connected";
    const isAuthorizing = authorizing[row.connectorId] === true;
    const rowError = rowErrors[row.connectorId] ?? row.error ?? "";
    return (
      <Card key={row.connectorId} className="flex flex-col">
        <div className="flex flex-1 flex-col gap-3 p-4">
          <div className="flex items-start gap-3">
            <ConnectorIcon id={row.connectorId} label={labelOf(row, locale)} />
            <div className="min-w-0 flex-1">
              <div className="mb-1 flex flex-wrap items-center gap-2">
                <span className="truncate text-[15px] font-semibold text-foreground">{labelOf(row, locale)}</span>
                <Badge row={row} t={t} authorizing={isAuthorizing} />
              </div>
              <p className="text-[12.5px] leading-snug text-muted-foreground">{descriptionOf(row, locale)}</p>
            </div>
          </div>
          {row.carrier === "mail" && !isConnected ? (
            <div className="flex flex-col gap-2 rounded-[10px] bg-secondary p-3">
              <div className="flex gap-2">
                <Input
                  value={mailAddress[row.connectorId] ?? ""}
                  onChange={(value) => setMailAddress((prev) => ({ ...prev, [row.connectorId]: value }))}
                  placeholder={t("connectorMailAddress")}
                />
                <PasswordReveal
                  value={mailSecret[row.connectorId] ?? ""}
                  onValueChange={(value) => setMailSecret((prev) => ({ ...prev, [row.connectorId]: value }))}
                  placeholder={t("connectorMailSecret")}
                  aria-label={t("connectorMailSecret")}
                  className="min-w-0 flex-1"
                  inputClassName="h-8 rounded-lg bg-transparent font-sans text-body"
                />
              </div>
              {rowError ? (
                <p className="flex items-start gap-1.5 text-[12px] text-pen-pink">
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span>{rowError}</span>
                </p>
              ) : null}
              <p className="text-[11.5px] text-tertiary">{row.hint?.[locale] ?? row.hint?.["zh-CN"] ?? t("connectorMailHint")}</p>
            </div>
          ) : null}
          {rowError && row.carrier !== "mail" ? (
            <p className="flex items-start gap-1.5 text-[12px] text-pen-pink">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <span>{rowError}</span>
            </p>
          ) : null}
          {row.toolDetails && row.toolDetails.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <Button
                size="sm"
                variant="ghost"
                className="w-fit px-2"
                data-testid={`connector-tools-toggle-${row.connectorId}`}
                onClick={() => setExpandedTools((prev) => ({ ...prev, [row.connectorId]: !prev[row.connectorId] }))}
              >
                {t("connectorToolsCount", { count: row.toolDetails.length })}
                {" · "}
                {row.toolDetails.filter((tool) => !offTools.has(tool.qualified)).length}/{row.toolDetails.length}
              </Button>
              {expandedTools[row.connectorId] ? (
                <div data-testid={`connector-tools-${row.connectorId}`} className="flex flex-col gap-0.5 rounded-lg border border-border p-1">
                  {row.toolDetails.map((tool) => (
                    <div key={tool.qualified} className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 hover:bg-hover">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-caption text-foreground">{tool.name}</div>
                        {tool.description ? <div className="truncate text-caption text-tertiary">{tool.description}</div> : null}
                      </div>
                      {tool.policy ? (
                        <Select value={policies[tool.qualified] ?? "auto"} onValueChange={(next) => setToolPolicy(tool.qualified, next)}>
                          <SelectTrigger compact className="w-40" aria-label={t("toolsPolicyLabel", { name: tool.qualified })} data-testid={`connector-tool-policy-${tool.qualified}`}>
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
                        checked={!offTools.has(tool.qualified)}
                        ariaLabel={t("toolsUse", { name: tool.qualified })}
                        onCheckedChange={(on) => toggleTool(tool.qualified, on)}
                      />
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-3">
          <span className="truncate text-[11.5px] text-tertiary">{noteFor(row)}</span>
          <div className="flex shrink-0 items-center gap-2">
            {row.carrier === "custom" ? (
              <>
                {(row.diagnostic?.action === "retry" || row.diagnostic?.action === "reload") ? (
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid={`connector-retry-${row.connectorId}`}
                    disabled={busy === row.connectorId}
                    onClick={() => void retry(row)}
                  >
                    {busy === row.connectorId ? t("actionLoading") : t("mcpRetry")}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy === row.connectorId}
                  onClick={() => {
                    setCustomError("");
                    setCustomForm(customToForm(row.custom, row.connectorId));
                  }}
                >
                  {t("customConnectorEdit")}
                </Button>
                <ConfirmButton
                  armed={deleteArmed === row.connectorId}
                  label={t("customConnectorDelete")}
                  confirmLabel={t("customConnectorDeleteConfirm")}
                  onArm={() => setDeleteArmed(row.connectorId)}
                  onDisarm={() => setDeleteArmed(null)}
                  onConfirm={() => deleteCustom(row)}
                  testId={`custom-delete-${row.connectorId}`}
                  confirmTestId={`custom-delete-confirm-${row.connectorId}`}
                  disabled={busy === row.connectorId}
                />
                <Button size="sm" variant="ghost" disabled={busy === row.connectorId} onClick={() => void toggle(row)}>
                  {row.enabled ? t("connectorDisable") : t("connectorEnable")}
                </Button>
              </>
            ) : (
              <>
                {isConnected ? (
                  <Button size="sm" variant="outline" disabled={busy === row.connectorId} onClick={() => void disconnect(row)}>
                    {t("connectorDisconnect")}
                  </Button>
                ) : (row.diagnostic?.action === "retry" || row.diagnostic?.action === "reload") ? (
                  <Button
                    size="sm"
                    variant="primary"
                    data-testid={`connector-retry-${row.connectorId}`}
                    disabled={busy === row.connectorId || !row.enabled}
                    onClick={() => void retry(row)}
                  >
                    {busy === row.connectorId ? t("actionLoading") : t("mcpRetry")}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy === row.connectorId || !row.enabled}
                    onClick={() => void connect(row)}
                  >
                    {busy === row.connectorId
                      ? t("actionLoading")
                      : row.carrier === "mail" && lastFailed[row.connectorId]
                        ? t("connectorRetryConnect")
                        : row.state === "needs-reauth"
                          ? t("connectorNeedsReauth")
                          : t("connectorConnect")}
                  </Button>
                )}
                <Button size="sm" variant="ghost" disabled={busy === row.connectorId} onClick={() => void toggle(row)}>
                  {row.enabled ? t("connectorDisable") : t("connectorEnable")}
                </Button>
                {row.carrier === "cli" && row.cliInstalled === true ? (
                  <ConfirmButton
                    armed={uninstallArmed === row.connectorId}
                    label={t("connectorUninstall")}
                    confirmLabel={t("connectorUninstallConfirm")}
                    onArm={() => setUninstallArmed(row.connectorId)}
                    onDisarm={() => setUninstallArmed(null)}
                    onConfirm={() => void uninstallCli(row)}
                    testId={`connector-uninstall-${row.connectorId}`}
                    confirmTestId={`connector-uninstall-confirm-${row.connectorId}`}
                    disabled={busy === row.connectorId}
                  />
                ) : null}
              </>
            )}
          </div>
        </div>
      </Card>
    );
  };

  const allRows = rows ?? [];
  const attention = allRows.filter((row) => row.configured === true && row.diagnostic !== undefined
    && ["error", "needs-reauth", "dependency-missing"].includes(row.state));
  const attentionIds = new Set(attention.map((row) => row.connectorId));
  const remaining = allRows.filter((row) => !attentionIds.has(row.connectorId));
  const collaboration = remaining.filter((row) => row.carrier !== "mail");
  const mail = remaining.filter((row) => row.carrier === "mail");

  return (
    <div className="flex flex-col gap-2">
      {error ? <p className="text-sm text-pen-pink">{error}</p> : null}
      {rows === null ? null : rows.length === 0 ? (
        <Empty>{t("connectorsEmpty")}</Empty>
      ) : (
        <>
          {attention.length > 0 ? (
            <div className="mb-5 flex flex-col gap-2" data-testid="connector-attention">
              <div className="flex items-center gap-2">
                <h3 className="text-[13px] font-semibold text-foreground">{t("connectorNeedsAttention")}</h3>
                <span className="text-[13px] text-tertiary">{attention.length}</span>
              </div>
              <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
                {attention.map(renderCard)}
              </div>
            </div>
          ) : null}
          <div className="mb-3 flex items-center gap-2">
            <h3 className="text-[13px] font-semibold text-foreground">{t("connectorSectionCollab")}</h3>
            <span className="text-[13px] text-tertiary">{collaboration.length}</span>
            <Button
              size="sm"
              variant="outline"
              className="ml-auto"
              data-testid="connector-add-custom"
              onClick={() => {
                setCustomError("");
                setCustomForm({ ...EMPTY_CUSTOM_FORM });
              }}
            >
              {t("connectorAddCustom")}
            </Button>
          </div>
          {customForm ? (
            <Card className="mb-4">
              <div className="flex flex-col gap-3 p-4">
                <h4 className="text-[14px] font-semibold text-foreground">
                  {customForm.id ? t("customConnectorEditTitle") : t("customConnectorAddTitle")}
                </h4>
                <div className="flex gap-2">
                  <Input
                    value={customForm.name}
                    onChange={(value) => setCustomForm({ ...customForm, name: value })}
                    placeholder={t("customConnectorName")}
                  />
                  <Input
                    value={customForm.description}
                    onChange={(value) => setCustomForm({ ...customForm, description: value })}
                    placeholder={t("customConnectorDescription")}
                  />
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-[12px] text-muted-foreground">{t("customConnectorTransport")}</span>
                  <Button
                    size="sm"
                    variant={customForm.transport === "http" ? "primary" : "outline"}
                    onClick={() => setCustomForm({ ...customForm, transport: "http" })}
                  >
                    {t("customConnectorTransportHttp")}
                  </Button>
                  <Button
                    size="sm"
                    variant={customForm.transport === "stdio" ? "primary" : "outline"}
                    onClick={() => setCustomForm({ ...customForm, transport: "stdio" })}
                  >
                    {t("customConnectorTransportStdio")}
                  </Button>
                </div>
                {customForm.transport === "http" ? (
                  <>
                    <Input
                      value={customForm.url}
                      onChange={(value) => setCustomForm({ ...customForm, url: value })}
                      placeholder={t("customConnectorUrl")}
                    />
                    <Textarea
                      value={customForm.headersText}
                      onChange={(value) => setCustomForm({ ...customForm, headersText: value })}
                      placeholder={t("customConnectorHeaders")}
                      className="min-h-0"
                      rows={2}
                    />
                  </>
                ) : (
                  <>
                    <div className="flex gap-2">
                      <Input
                        value={customForm.command}
                        onChange={(value) => setCustomForm({ ...customForm, command: value })}
                        placeholder={t("customConnectorCommand")}
                      />
                      <Input
                        value={customForm.argsText}
                        onChange={(value) => setCustomForm({ ...customForm, argsText: value })}
                        placeholder={t("customConnectorArgs")}
                      />
                    </div>
                    <Textarea
                      value={customForm.envText}
                      onChange={(value) => setCustomForm({ ...customForm, envText: value })}
                      placeholder={t("customConnectorEnv")}
                      className="min-h-0"
                      rows={2}
                    />
                  </>
                )}
                {customForm.transport === "stdio" ? (
                  <p className="flex items-start gap-1.5 rounded-lg bg-pen-orange/10 px-3 py-2 text-[12px] text-pen-orange" data-testid="custom-connector-stdio-warning">
                    <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                    <span>{stdioArmed ? t("customConnectorStdioConfirmWarning") : t("customConnectorStdioWarning")}</span>
                  </p>
                ) : null}
                {customError ? (
                  <p className="flex items-start gap-1.5 text-[12px] text-pen-pink">
                    <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                    <span>{customError}</span>
                  </p>
                ) : null}
                <div className="flex items-center justify-end gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={savingCustom}
                    onClick={() => {
                      setCustomForm(null);
                      setCustomError("");
                      setStdioArmed(false);
                    }}
                  >
                    {t("customConnectorCancel")}
                  </Button>
                  <Button size="sm" variant="primary" data-testid="custom-connector-save" disabled={savingCustom} onClick={() => void saveCustom()}>
                    {savingCustom
                      ? t("customConnectorSaving")
                      : customForm.transport === "stdio" && stdioArmed
                        ? t("customConnectorStdioConfirm")
                        : t("customConnectorSave")}
                  </Button>
                </div>
              </div>
            </Card>
          ) : null}
          <div className="mb-6 grid grid-cols-1 gap-3.5 lg:grid-cols-2">
            {collaboration.map(renderCard)}
          </div>
          <div className="mb-3 flex items-center gap-2">
            <h3 className="text-[13px] font-semibold text-foreground">{t("connectorSectionMail")}</h3>
            <span className="text-[13px] text-tertiary">{mail.length}</span>
          </div>
          <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
            {mail.map(renderCard)}
          </div>
          <p className="mt-2 text-[11.5px] text-tertiary">{t("connectorCustom")}</p>
        </>
      )}
    </div>
  );
}
