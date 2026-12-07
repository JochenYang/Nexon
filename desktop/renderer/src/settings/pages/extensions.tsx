"use client";

/**
 * Extensions: the plugins installed on this machine and the ones this folder brings. A plugin is a
 * package of what Nexon already extends with — MCP servers, skills, commands, hooks — so this page
 * installs, switches on and removes packages; it runs nothing itself.
 *
 * Installing takes two steps on purpose: a source is read first and what it would bring is shown,
 * and only then is it written to `~/.nexon/plugins/`. A plugin's MCP servers start programs, so
 * the person sees what they are about to get.
 */

import { useEffect, useState } from "react";
import { api, type PluginManifest, type PluginRow } from "../../api";
import { Button } from "@/components/motion/button";
import { Alert, AlertContent, AlertDescription, AlertIcon, AlertTitle } from "@/components/motion/alert";
import { Switch } from "@/components/motion/switch";
import { Card, ConfirmSlot, Empty, Input, Row, Value } from "../shared";
import { useSettingsStrings, type SettingsTranslate } from "../use-settings-strings";

type Contributes = { mcpServers: string[]; skills: string[]; commands: string[]; hooks: string[] };

/** What a plugin brings, as the four counts the page shows. */
function counts(row: Contributes, t: SettingsTranslate): string {
  return t("pluginsContributes", {
    servers: row.mcpServers.length,
    skills: row.skills.length,
    commands: row.commands.length,
    hooks: row.hooks.length,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * What each MCP server in a manifest would start, one line per server: the program and its
 * arguments, or the address it answers on. A credential in an address is left out; nothing else of
 * the entry is shown, so a key in `env` or `headers` never reaches the page.
 */
function serverLines(manifest: PluginManifest): string[] {
  return Object.entries(manifest.mcpServers ?? {}).map(([name, config]) => {
    if (!isRecord(config)) return name;
    const command = typeof config.command === "string" ? config.command : "";
    if (command) {
      const args = Array.isArray(config.args) ? config.args.filter((arg): arg is string => typeof arg === "string") : [];
      return `${name}: ${[command, ...args].join(" ")}`;
    }
    if (typeof config.url === "string") {
      try {
        const url = new URL(config.url);
        url.username = "";
        url.password = "";
        return `${name}: ${url.toString()}`;
      } catch {
        return name;
      }
    }
    return name;
  });
}

export function ExtensionsPage() {
  const { t } = useSettingsStrings();
  const [plugins, setPlugins] = useState<PluginRow[] | null>(null);
  /** Why the list could not be read; null while it is being read for the first time. */
  const [failure, setFailure] = useState<string | null>(null);
  const [source, setSource] = useState("");
  /** What a source would install, the source it was read from, and the digest of what was read. */
  const [preview, setPreview] = useState<{
    source: string;
    manifest: PluginManifest;
    files: string[];
    contributes: Contributes;
    digest: string;
  } | null>(null);
  /** The plugin whose removal is being confirmed; one at a time. */
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** Bumped to read the list again, after a change the service accepted. */
  const [again, setAgain] = useState(0);

  useEffect(() => {
    let alive = true;
    void api.plugins()
      .then((data) => { if (alive) { setPlugins(data.plugins); setFailure(null); } })
      .catch((error: unknown) => { if (alive) setFailure(error instanceof Error ? error.message : String(error)); });
    return () => { alive = false; };
  }, [again]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await action();
    } catch (error: unknown) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  const look = () => run(async () => {
    const from = source.trim();
    const data = await api.previewPlugin(from);
    setPreview({
      source: from,
      manifest: data.manifest,
      files: data.files,
      contributes: data.contributes,
      digest: data.digest,
    });
  });
  const install = () => run(async () => {
    if (!preview) return;
    // The digest is what binds this step to the preview: a source that changed in between is refused.
    await api.installPlugin(preview.source, preview.digest);
    setPreview(null);
    setSource("");
    setAgain((count) => count + 1);
  });

  return (
    <>
      <Card title={t("cardPlugins")}>
        {failure ? (
          <Alert data-testid="plugins-failure" variant="destructive">
            <AlertIcon />
            <AlertContent>
              <AlertTitle>{t("toolsReadFailed")}</AlertTitle>
              <AlertDescription>{failure}</AlertDescription>
            </AlertContent>
          </Alert>
        ) : plugins === null ? null : plugins.length === 0 ? <Empty>{t("pluginsEmpty")}</Empty> : plugins.map((row) => {
          const own = row.scope !== "project";
          const hint = [row.blocked || row.description || row.source, own ? null : t("sourceProject")]
            .filter((part): part is string => Boolean(part))
            .join(" · ");
          return (
            <Row key={`${row.scope}:${row.name}`} label={`${row.name} ${row.version}`} hint={hint}>
              <div className="flex items-center gap-2">
                <Value>{row.blocked ? t("stateBlocked") : counts(row.contributes, t)}</Value>
                {own && (
                  <>
                    <Switch
                      checked={row.enabled}
                      disabled={busy}
                      ariaLabel={t("pluginsEnabled", { name: row.name })}
                      onCheckedChange={(on) => run(async () => {
                        await api.setPluginEnabled(row.name, on);
                        setAgain((count) => count + 1);
                      })}
                    />
                    <ConfirmSlot
                      asking={asking === row.name}
                      plain={(
                        <Button
                          variant="outline"
                          size="sm"
                          data-testid={`plugin-uninstall-${row.name}`}
                          disabled={busy}
                          onClick={() => setAsking(row.name)}
                        >
                          {t("pluginsUninstall")}
                        </Button>
                      )}
                      confirm={(
                        <>
                          <Button
                            size="sm"
                            data-testid={`plugin-uninstall-confirm-${row.name}`}
                            disabled={busy}
                            onClick={() => run(async () => {
                              await api.removePlugin(row.name);
                              setAsking(null);
                              setAgain((count) => count + 1);
                            })}
                          >
                            {t("pluginsUninstallAsk")}
                          </Button>
                          <Button variant="outline" size="sm" disabled={busy} onClick={() => setAsking(null)}>
                            {t("pluginsCancel")}
                          </Button>
                        </>
                      )}
                    />
                  </>
                )}
              </div>
            </Row>
          );
        })}
      </Card>

      <Card title={t("cardInstall")}>
        <Row label={t("pluginsSource")} hint={t("pluginsSourceHint")}>
          <div className="flex items-center gap-2">
            <Input
              data-testid="plugin-source"
              className="w-72"
              value={source}
              // While a preview is up, the field holds the source it was read from: installing
              // something else than what was shown would make the preview say nothing.
              disabled={preview !== null}
              onChange={setSource}
            />
            <Button
              size="sm"
              data-testid="plugin-preview-button"
              disabled={busy || preview !== null || source.trim() === ""}
              onClick={() => void look()}
            >
              {t("pluginsPreview")}
            </Button>
          </div>
        </Row>
        {preview && (
          <div className="space-y-2 px-4 py-3" data-testid="plugin-preview">
            <p className="text-body text-foreground">
              {t("pluginsPreviewTitle", { name: preview.manifest.name, version: preview.manifest.version })}
            </p>
            {preview.manifest.description ? (
              <p className="text-caption text-tertiary">{preview.manifest.description}</p>
            ) : null}
            {/* What the source would really bring, counted as the installed row counts it: a
                manifest path that is missing or of the wrong kind contributes nothing. */}
            <p className="text-caption text-muted-foreground">{counts(preview.contributes, t)}</p>
            <p className="text-caption text-muted-foreground">{t("pluginsFiles", { count: preview.files.length })}</p>
            {/* What would start on this machine once the plugin is switched on: the programs its
                MCP servers run and the hook files that are read. A count alone does not say that. */}
            {serverLines(preview.manifest).length > 0 ? (
              <div className="space-y-1" data-testid="plugin-preview-servers">
                <p className="text-caption text-muted-foreground">{t("pluginsPreviewRuns")}</p>
                <ul className="space-y-0.5">
                  {serverLines(preview.manifest).map((line) => (
                    <li key={line} className="break-all font-mono text-caption text-tertiary">{line}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {preview.contributes.hooks.length > 0 ? (
              <div className="space-y-1" data-testid="plugin-preview-hooks">
                <p className="text-caption text-muted-foreground">{t("pluginsPreviewHooks")}</p>
                <ul className="space-y-0.5">
                  {preview.contributes.hooks.map((file) => (
                    <li key={file} className="break-all font-mono text-caption text-tertiary">{file}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div className="flex gap-2">
              <Button size="sm" data-testid="plugin-install" disabled={busy} onClick={() => void install()}>
                {t("pluginsInstallConfirm")}
              </Button>
              <Button variant="outline" size="sm" data-testid="plugin-preview-cancel" disabled={busy} onClick={() => setPreview(null)}>
                {t("pluginsCancel")}
              </Button>
            </div>
          </div>
        )}
      </Card>

      {problem && (
        <Alert data-testid="plugins-problem" variant="destructive">
          <AlertIcon />
          <AlertContent>
            <AlertTitle>{t("pluginsActionFailed")}</AlertTitle>
            <AlertDescription>{problem}</AlertDescription>
          </AlertContent>
        </Alert>
      )}
    </>
  );
}
