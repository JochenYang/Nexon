"use client";

/** Tools and Data: what this folder offers the model, and what Nexon keeps on this machine. */

import { useEffect, useState } from "react";
import { api, type KeyDescription, type Overview, type SessionRow, type SessionState } from "../../api";
import { Button } from "@/components/motion/button";
import { Alert, AlertContent, AlertDescription, AlertIcon, AlertTitle } from "@/components/motion/alert";
import { Input } from "@/components/motion/input";
import { Card, Empty, Row, Value } from "../shared";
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

/** The name of a source as the page shows it: the user's own, or this folder's. */
function sourceLabel(source: string, t: SettingsTranslate): string {
  return source === "project" ? t("sourceProject") : t("sourceUser");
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

export function ToolsPage({ session, settings, reloadSettings }: {
  session: SessionState | null;
  settings: Record<string, unknown>;
  reloadSettings: () => Promise<void>;
}) {
  const { t } = useSettingsStrings();
  const [data, setData] = useState<{ mcp: McpData | null; skills: SkillsData | null; hooks: HooksData | null } | null>(null);

  useEffect(() => {
    if (!session) return;
    let alive = true;
    void (async () => {
      const [mcp, skills, hooks] = await Promise.all([
        api.mcp(session.id).catch(() => null),
        api.skills(session.id).catch(() => null),
        api.hooks(session.id).catch(() => null),
      ]);
      if (alive) setData({ mcp, skills, hooks });
    })();
    return () => { alive = false; };
  }, [session?.id]);

  const servers = data?.mcp?.servers ?? [];
  const skills = data?.skills?.skills ?? [];
  const hooks = data?.hooks?.specs ?? [];

  return (
    <>
      <SearchCard settings={settings} reloadSettings={reloadSettings} />
      <Card title={t("cardMcp")}>
        {servers.length === 0 ? <Empty>{t("mcpEmpty")}</Empty> : servers.map((server) => (
          <Row
            key={server.name}
            label={server.name}
            hint={server.blocked || server.error || sourceLabel(server.scope ?? "user", t)}
          >
            <Value>
              {server.blocked ? t("stateBlocked") : t(STATE_LABELS[server.state] ?? server.state)}
              {" · "}
              {t("toolsCount", { count: server.tools })}
            </Value>
          </Row>
        ))}
      </Card>
      <Card title={t("cardSkills")}>
        {skills.length === 0 ? <Empty>{t("skillsEmpty")}</Empty> : skills.map((skill) => (
          <Row key={skill.path} label={skill.name} hint={skill.description || skill.error}>
            <Value>{sourceLabel(skill.source, t)}</Value>
          </Row>
        ))}
      </Card>
      <Card title={t("cardHooks")}>
        {hooks.length === 0 ? <Empty>{t("hooksEmpty")}</Empty> : hooks.map((hook) => (
          <Row
            key={`${hook.event}:${hook.matcher ?? ""}:${hook.command}`}
            label={hook.event}
            hint={hook.matcher ? `${t("hookMatcher")}: ${hook.matcher}` : hook.command}
          >
            <Value>{sourceLabel(hook.source, t)}</Value>
          </Row>
        ))}
      </Card>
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

