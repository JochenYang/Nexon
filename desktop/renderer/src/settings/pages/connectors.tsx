"use client";

/**
 * Connectors: the host-managed catalog of external apps. Each row shows the connector's state
 * (connected, needs authorization, off) and offers connect / disconnect / enable. Custom MCP
 * servers stay on the MCP servers page; this page only manages the built-in catalog.
 */

import { useEffect, useState } from "react";
import { api, type ConnectorRow } from "../../api";
import { Button } from "@/components/motion/button";
import { Card, Empty, Input } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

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

export function ConnectorsPage() {
  const { t } = useSettingsStrings();
  const [rows, setRows] = useState<ConnectorRow[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string>("");
  const [mailAddress, setMailAddress] = useState<Record<string, string>>({});
  const [mailSecret, setMailSecret] = useState<Record<string, string>>({});
  const locale = typeof document !== "undefined" && document.documentElement.lang ? document.documentElement.lang : "zh-CN";

  const load = async (): Promise<void> => {
    try {
      const result = await api.connectors();
      setRows(result.connectors);
      setError("");
    } catch {
      setError(t("connectorsLoadFailed"));
    }
  };

  useEffect(() => {
    let alive = true;
    void api.connectors()
      .then((result) => { if (alive) { setRows(result.connectors); setError(""); } })
      .catch(() => { if (alive) setError(t("connectorsLoadFailed")); });
    return () => { alive = false; };
    // Mount-time read; state changes come from this page's own actions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});

  const connect = async (row: ConnectorRow): Promise<void> => {
    setRowErrors((prev) => {
      const next = { ...prev };
      delete next[row.connectorId];
      return next;
    });
    // Check inputs before calling the service so an empty form never starts a flow.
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
      if (flow.authorizationUrl) openExternalUrl(flow.authorizationUrl);
      if (row.carrier === "mail") {
        await load();
        return;
      }
      // The browser callback completes asynchronously: poll until the row reports connected or
      // error, for up to three minutes, instead of a single 2.5s read that usually misses it.
      const deadline = Date.now() + 3 * 60 * 1000;
      const poll = async (): Promise<void> => {
        while (Date.now() < deadline) {
          await new Promise((resolve) => window.setTimeout(resolve, 2500));
          try {
            const result = await api.connectors();
            setRows(result.connectors);
            const current = result.connectors.find((item) => item.connectorId === row.connectorId);
            if (current && (current.state === "connected" || current.state === "error")) return;
          } catch {
            // keep polling: a transient failure is not the end of the flow
          }
        }
      };
      void poll();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      setRowErrors((prev) => ({ ...prev, [row.connectorId]: reason }));
      setError(t("connectorConnectFailed", { reason }));
    } finally {
      setBusy("");
    }
  };

  const disconnect = async (row: ConnectorRow): Promise<void> => {
    setBusy(row.connectorId);
    try {
      await api.disconnectConnector(row.connectorId);
      await load();
    } catch {
      setError(t("connectorsLoadFailed"));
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

  return (
    <div className="flex flex-col gap-3">
      {error ? <p className="text-sm text-destructive">{error}</p> : null}
      {rows === null ? null : rows.length === 0 ? <Empty>{t("connectorsEmpty")}</Empty> : (
        <Card>
          {rows.map((row) => (
            <div key={row.connectorId} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium">{labelOf(row, locale)}</span>
                  <span className="text-xs text-muted-foreground">
                    {row.state === "connected"
                      ? t("connectorConnected") + (row.tools ? ` · ${t("connectorToolsCount", { count: row.tools })}` : "")
                      : row.state === "disabled"
                        ? t("connectorDisabled")
                        : row.state === "needs-reauth"
                          ? t("connectorNeedsReauth")
                          : row.state === "dependency-missing"
                            ? t("connectorDependencyMissing")
                            : row.state === "error"
                              ? t("connectorError")
                              : t("connectorNeedsAuth")}
                  </span>
                  {row.error ? <span className="text-xs text-destructive">{row.error}</span> : null}
                  {rowErrors[row.connectorId] ? (
                    <p className="mt-1 text-xs text-destructive">{rowErrors[row.connectorId]}</p>
                  ) : null}
                </div>
                <p className="truncate text-xs text-muted-foreground">{descriptionOf(row, locale)}</p>
                {row.carrier === "mail" && row.state !== "connected" ? (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <Input
                      value={mailAddress[row.connectorId] ?? ""}
                      onChange={(value) => setMailAddress((prev) => ({ ...prev, [row.connectorId]: value }))}
                      placeholder={t("connectorMailAddress")}
                    />
                    <Input
                      type="password"
                      value={mailSecret[row.connectorId] ?? ""}
                      onChange={(value) => setMailSecret((prev) => ({ ...prev, [row.connectorId]: value }))}
                      placeholder={t("connectorMailSecret")}
                    />
                  </div>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {row.state === "connected" ? (
                  <Button size="sm" variant="outline" disabled={busy === row.connectorId} onClick={() => void disconnect(row)}>
                    {t("connectorDisconnect")}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy === row.connectorId || !row.enabled}
                    onClick={() => void connect(row)}
                  >
                    {busy === row.connectorId ? t("actionLoading") : t("connectorConnect")}
                  </Button>
                )}
                <Button size="sm" variant="ghost" disabled={busy === row.connectorId} onClick={() => void toggle(row)}>
                  {row.enabled ? t("connectorDisable") : t("connectorEnable")}
                </Button>
              </div>
            </div>
          ))}
        </Card>
      )}
      <p className="text-xs text-muted-foreground">{t("connectorCustom")}</p>
    </div>
  );
}
