"use client";

/** Tools and Data: what this folder offers the model, and what Nexon keeps on this machine. */

import { useEffect, useState } from "react";
import { api, type Overview, type SessionState } from "../../api";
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

export function ToolsPage({ session }: { session: SessionState | null }) {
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
  return (
    <>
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

