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
import { api, type PluginManifest, type PluginRow, type SearchEngineStatus, type SearchStatus } from "../../api";
import { Button } from "@/components/motion/button";
import { Alert, AlertContent, AlertDescription, AlertIcon, AlertTitle } from "@/components/motion/alert";
import { Switch } from "@/components/motion/switch";
import { Card, ConfirmButton, Empty, Input, Row, Value } from "../shared";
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

/** The built-in search engines, by the name each one is known under. */
const ENGINE_LABELS: Record<SearchEngineStatus["id"], string> = {
  anysearch: "AnySearch",
  exa: "Exa",
  parallel: "Parallel",
};

/**
 * The search that ships with Nexon: one switch, the source that answers first, and the keys of
 * each engine. With no key an engine is called anonymously, which is its free quota; the keys a
 * person adds are used in turn, and one that runs out of quota is left alone for a while. The page
 * is told how many keys are stored and how each is masked, never a key itself.
 *
 * These are the rows of the built-in card, not a card of their own: everything Nexon ships with
 * lives under one heading, and the name of this part is a line inside it.
 */
function WebSearchRows() {
  const { t } = useSettingsStrings();
  const [status, setStatus] = useState<SearchStatus | null>(null);
  /** Why the status could not be read; null while it is being read. */
  const [failure, setFailure] = useState<string | null>(null);
  /** Why the last change was refused. */
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** What is typed into each engine's key field; a stored key is never put back into it. */
  const [typed, setTyped] = useState<Record<string, string>>({});
  /** The key whose removal is being confirmed; one at a time. */
  const [asking, setAsking] = useState<string | null>(null);
  const [tested, setTested] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let alive = true;
    void api.searchStatus()
      .then((data) => { if (alive) { setStatus(data); setFailure(null); } })
      .catch((error: unknown) => { if (alive) setFailure(error instanceof Error ? error.message : String(error)); });
    return () => { alive = false; };
  }, []);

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
  const toggle = (on: boolean) => run(async () => {
    await api.saveSetting("websearch_enabled", on);
    setStatus(await api.searchStatus());
  });
  const addKey = (engine: string) => run(async () => {
    setStatus(await api.saveSearchEngineKey(engine, (typed[engine] ?? "").trim()));
    setTyped((old) => ({ ...old, [engine]: "" }));
  });
  const removeKey = (engine: string, keyId: string) => run(async () => {
    setStatus(await api.removeSearchEngineKey(engine, keyId));
    setAsking(null);
  });
  const test = () => run(async () => {
    const result = await api.testSearch();
    // A source that answered with nothing is not a failure, and it has no name to show: say so
    // in the page's own words instead of " answered with 0 results".
    setTested(!result.ok
      ? { ok: false, text: t("webSearchTestFailed", { message: result.message }) }
      : result.results === 0
        ? { ok: true, text: t("webSearchTestEmpty") }
        : { ok: true, text: t("webSearchTestOk", { engine: result.engine ?? "", count: result.results, ms: result.ms }) });
  });

  return (
    <>
      {failure ? (
        <Alert data-testid="websearch-failure" variant="destructive">
          <AlertIcon />
          <AlertContent>
            <AlertTitle>{t("toolsReadFailed")}</AlertTitle>
            <AlertDescription>{failure}</AlertDescription>
          </AlertContent>
        </Alert>
      ) : status === null ? null : (
        <>
          <Row label={t("webSearchEnabled")} hint={t("webSearchEnabledHint")}>
            <Switch
              checked={status.enabled}
              disabled={busy}
              ariaLabel={t("webSearchEnabled")}
              onCheckedChange={(on) => void toggle(on)}
            />
          </Row>
          <Row label={t("webSearchSource")} hint={t("webSearchEndpointNote")}>
            <span data-testid="websearch-source">
              <Value>
                {!status.enabled
                  ? t("webSearchSourceOff")
                  : status.endpoint.url ? t("webSearchSourceEndpoint") : t("webSearchSourceBuiltin")}
              </Value>
            </span>
          </Row>
          <Row
            label={t("networkTitle")}
            hint={status.network === undefined
              ? t("networkHintUnknown")
              : status.network.allowlist === null ? t("networkHintUnset") : t("networkHintSet")}
          >
            <span data-testid="network-allowlist">
              <Value>
                {status.network === undefined
                  ? t("networkUnknown")
                  : status.network.allowlist === null
                    ? t("networkOpen")
                    : status.network.allowlist.length === 0
                      ? t("networkClosed")
                      : t("networkListed", { hosts: status.network.allowlist.join(", ") })}
              </Value>
            </span>
          </Row>
          {status.quota ? (
            // The person's own endpoint is refused for its own reasons (a wrong key, its own
            // limit): saying "free quota used up" there would point at the wrong thing.
            status.quota.engine === "endpoint" ? (
              <Row label={t("webSearchQuotaEndpoint")} hint={t("webSearchEndpointNote")}>
                <span data-testid="websearch-quota" className="text-caption text-pen-pink">
                  {t("webSearchQuotaEndpointBody")}
                </span>
              </Row>
            ) : (
              <Row label={t("webSearchQuota")} hint={t("webSearchQuotaHint")}>
                <span data-testid="websearch-quota" className="text-caption text-pen-pink">
                  {t("webSearchQuotaBody", { engine: ENGINE_LABELS[status.quota.engine as SearchEngineStatus["id"]] ?? status.quota.engine })}
                </span>
              </Row>
            )
          ) : null}
          {/* A search that ended with nothing is the other thing the page must say: the reason is
              the source's own words, shown as text, never as something to act on. */}
          {status.failure ? (
            <Row label={t("webSearchFailure")} hint={t("webSearchFailureHint")}>
              <span data-testid="websearch-failure-reason" className="text-caption text-pen-pink">
                {t("webSearchFailureBody", {
                  source: status.failure.source === "endpoint"
                    ? t("webSearchSourceEndpoint")
                    : ENGINE_LABELS[status.failure.source as SearchEngineStatus["id"]] ?? status.failure.source,
                  reason: status.failure.reason,
                })}
              </span>
            </Row>
          ) : null}
          {status.engines.map((engine) => (
            <Row
              key={engine.id}
              label={ENGINE_LABELS[engine.id] ?? engine.id}
              hint={engine.keys.length > 0 ? t("webSearchKeysSaved", { count: engine.keys.length }) : t("webSearchEngineFree")}
            >
              <div className="flex flex-col items-end gap-2">
                <div className="flex items-center gap-2">
                  <Input
                    type="password"
                    data-testid={`websearch-key-${engine.id}`}
                    className="w-72"
                    value={typed[engine.id] ?? ""}
                    onChange={(value) => setTyped((old) => ({ ...old, [engine.id]: value }))}
                  />
                  <Button
                    size="sm"
                    data-testid={`websearch-key-add-${engine.id}`}
                    disabled={busy || (typed[engine.id] ?? "").trim() === ""}
                    onClick={() => void addKey(engine.id)}
                  >
                    {t("webSearchKeyAdd")}
                  </Button>
                </div>
                {/* One chip per stored key: the mask is all the page ever sees, and removing one
                    asks first, because a key that is gone has to be typed again. */}
                {engine.keys.length > 0 ? (
                  <ul className="flex flex-wrap justify-end gap-1" data-testid={`websearch-keys-${engine.id}`}>
                    {engine.keys.map((stored) => {
                      const name = `${engine.id}:${stored.id}`;
                      return (
                        <li key={stored.id}>
                          <ConfirmButton
                            armed={asking === name}
                            label={stored.masked}
                            confirmLabel={t("webSearchKeyRemoveAsk")}
                            testId={`websearch-key-remove-${engine.id}-${stored.id}`}
                            confirmTestId={`websearch-key-remove-confirm-${engine.id}-${stored.id}`}
                            disabled={busy}
                            onArm={() => setAsking(name)}
                            onDisarm={() => setAsking(null)}
                            onConfirm={() => void removeKey(engine.id, stored.id)}
                          />
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </div>
            </Row>
          ))}
          <Row label={t("webSearchTest")} hint={t("webSearchTestHint")}>
            <div className="flex items-center gap-2">
              {/* With the switch off the tool is not offered at all, so a test would only send a
                  query the person switched off; the service refuses it as well. */}
              <Button size="sm" variant="outline" data-testid="websearch-test" disabled={busy || !status.enabled} onClick={() => void test()}>
                {t("webSearchTest")}
              </Button>
              {tested ? (
                <span
                  data-testid="websearch-test-result"
                  className={tested.ok ? "text-caption text-tertiary" : "text-caption text-pen-pink"}
                >
                  {tested.text}
                </span>
              ) : null}
            </div>
          </Row>
        </>
      )}
      {problem && (
        <Alert data-testid="websearch-problem" variant="destructive">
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

  // Two groups, each already in the order the service gave: what the person installed, then what
  // this folder brings. A heading is drawn only when both are present: one group needs no label.
  const ownPlugins = (plugins ?? []).filter((row) => row.scope !== "project");
  const folderPlugins = (plugins ?? []).filter((row) => row.scope === "project");
  const pluginRow = (row: PluginRow) => {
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
              <ConfirmButton
                armed={asking === row.name}
                label={t("pluginsUninstall")}
                confirmLabel={t("pluginsUninstallAsk")}
                testId={`plugin-uninstall-${row.name}`}
                confirmTestId={`plugin-uninstall-confirm-${row.name}`}
                disabled={busy}
                onArm={() => setAsking(row.name)}
                onDisarm={() => setAsking(null)}
                onConfirm={() => run(async () => {
                  await api.removePlugin(row.name);
                  setAsking(null);
                  setAgain((count) => count + 1);
                })}
              />
            </>
          )}
        </div>
      </Row>
    );
  };

  return (
    <>
      {/* Everything Nexon ships with lives under this one heading, so that what cannot be removed
          is never mistaken for a package the person installed. A new built-in is one more named
          part inside this card. */}
      <Card title={t("cardBuiltin")} actions={<span className="text-caption text-tertiary">{t("builtinNote")}</span>}>
        <div className="px-4 py-2 text-caption font-medium text-muted-foreground">{t("cardWebSearch")}</div>
        <WebSearchRows />
      </Card>
      <Card title={t("cardPlugins")}>
        {failure ? (
          <Alert data-testid="plugins-failure" variant="destructive">
            <AlertIcon />
            <AlertContent>
              <AlertTitle>{t("toolsReadFailed")}</AlertTitle>
              <AlertDescription>{failure}</AlertDescription>
            </AlertContent>
          </Alert>
        ) : plugins === null ? null : plugins.length === 0 ? <Empty>{t("pluginsEmpty")}</Empty> : (
          <>
            {ownPlugins.length > 0 ? (
              <>
                {folderPlugins.length > 0 ? <div className="px-4 py-2 text-caption text-tertiary">{t("pluginsScopeUser")}</div> : null}
                {ownPlugins.map(pluginRow)}
              </>
            ) : null}
            {folderPlugins.length > 0 ? (
              <>
                {ownPlugins.length > 0 ? <div className="px-4 py-2 text-caption text-tertiary">{t("pluginsScopeProject")}</div> : null}
                {folderPlugins.map(pluginRow)}
              </>
            ) : null}
          </>
        )}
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
