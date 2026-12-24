"use client";

/**
 * Computer control: whether the model may drive this computer's desktop at all, plus the
 * session-scoped app grants the person gave on approval cards. The switch is the master one —
 * off, the tool is not offered and a direct call is refused with the same words. The permission
 * mode still decides each batch on top of it; grants are memory-only and end with the session.
 */

import { useEffect, useState } from "react";
import { api, type ComputerGrantRow } from "../../api";
import { Switch } from "@/components/motion/switch";
import { ActionButton, Card, Empty, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

export function ComputerPage({ settings, change, session }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => void;
  /** The conversation this settings page was opened from, if any: labels its own grant. */
  session?: { id?: string } | null;
}) {
  const { t } = useSettingsStrings();
  const [grants, setGrants] = useState<ComputerGrantRow[] | null>(null);
  const [error, setError] = useState("");

  const load = async (): Promise<boolean> => {
    try {
      const result = await api.computerGrants();
      setGrants(result.grants);
      setError("");
      return true;
    } catch {
      setError(t("computerGrantsLoadFailed"));
      return false;
    }
  };

  useEffect(() => {
    let alive = true;
    void api.computerGrants()
      .then((result) => { if (alive) { setGrants(result.grants); setError(""); } })
      .catch(() => { if (alive) setError(t("computerGrantsLoadFailed")); });
    return () => { alive = false; };
    // Mount-time read: grants only change from this page or from another window's card.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const clear = async (filter: { session_id?: string; key?: string }): Promise<boolean> => {
    try {
      const result = await api.clearComputerGrants(filter);
      setGrants(result.grants);
      setError("");
      return true;
    } catch {
      setError(t("computerGrantsClearFailed"));
      return false;
    }
  };

  return (
    <>
      <Card title={t("cardComputer")}>
        <div data-testid="computer-card">
          <Row label={t("computerEnabled")} hint={t("computerEnabledHint")}>
            <Switch
              checked={settings.computer_enabled !== false}
              ariaLabel={t("computerEnabled")}
              onCheckedChange={(on) => change("computer_enabled", on)}
            />
          </Row>
          <p className="px-4 pb-3 text-caption text-tertiary">{t("computerPlatform")}</p>
        </div>
      </Card>
      <Card
        title={t("cardComputerGrants")}
        actions={grants && grants.length > 0 ? (
          <ActionButton variant="outline" size="sm" data-testid="computer-grants-clear-all" onAction={() => clear({})}>
            {t("computerGrantsClearAll")}
          </ActionButton>
        ) : undefined}
      >
        <p className="px-4 py-3 text-caption text-tertiary">{t("computerGrantsHint")}</p>
        {grants === null && !error ? (
          <p data-testid="computer-grants-loading" className="px-4 py-3 text-caption text-tertiary">{t("computerGrantsLoading")}</p>
        ) : null}
        {error ? (
          <div className="flex items-center gap-3 px-4 py-3">
            <p role="alert" data-testid="computer-grants-error" className="min-w-0 flex-1 text-caption text-pen-pink">{error}</p>
            <ActionButton
              variant="outline"
              size="sm"
              data-testid="computer-grants-retry"
              onAction={() => load()}
            >
              {t("computerGrantsRetry")}
            </ActionButton>
          </div>
        ) : null}
        {grants !== null && grants.length === 0 ? <Empty>{t("computerGrantsNone")}</Empty> : null}
        {grants?.map((grant) => (
          <Row
            key={`${grant.session_id}:${grant.key}`}
            label={grant.name}
            hint={(
              <span className="grid gap-0.5">
                <span className="break-all font-mono">{grant.path}</span>
                <span data-testid="computer-grant-session">
                  {grant.session_id === session?.id
                    ? t("computerGrantsCurrentSession")
                    : t("computerGrantsSession", { id: grant.session_id.slice(0, 8) })}
                </span>
              </span>
            )}
          >
            <ActionButton
              variant="outline"
              size="sm"
              data-testid="computer-grant-clear"
              onAction={() => clear({ session_id: grant.session_id, key: grant.key })}
            >
              {t("computerGrantsClear")}
            </ActionButton>
          </Row>
        ))}
      </Card>
    </>
  );
}
