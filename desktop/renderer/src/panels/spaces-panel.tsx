"use client";

/**
 * The Spaces (worklines) panel: an objective that can span several conversations, with the
 * projects and sessions that belong to it, one shared context.md whose revision guards concurrent
 * edits, and the deliverables (Library) collected along the way. Storage lives under Nexon's home,
 * so the panel is the same list in every window.
 */

import { useCallback, useEffect, useState } from "react";
import { FolderKanban, Plus } from "lucide-react";
import { api, type SpaceArtifact, type SpaceBundle, type SpaceView } from "../api";
import { parseSpaceBrief } from "../lib/space-brief";
import { Button } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { Textarea } from "@/components/motion/textarea";
import { PanelEmpty, PanelError, errorText } from "./shared";
import { usePanelStrings } from "./use-panel-strings";

export function SpacesPanel() {
  const { t } = usePanelStrings();
  const [spaces, setSpaces] = useState<SpaceView[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [bundle, setBundle] = useState<SpaceBundle | null>(null);
  const [name, setName] = useState("");
  const [contextDraft, setContextDraft] = useState("");
  const [artifactPath, setArtifactPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);

  const loadBundle = useCallback(async (id: string) => {
    try {
      const data = await api.space(id);
      setBundle(data);
      setContextDraft(data.context.content);
      setError(null);
    } catch (failure) {
      setError(errorText(failure));
    }
  }, []);

  const refresh = useCallback(async () => {
    try {
      const data = await api.spaces();
      setSpaces(data.spaces);
      setSelected((current) => current && data.spaces.some((row) => row.id === current)
        ? current
        : data.spaces[0]?.id ?? null);
      setError(null);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    if (selected) void loadBundle(selected);
    else setBundle(null);
  }, [selected, loadBundle]);

  const create = async () => {
    const clean = name.trim();
    if (!clean || busy) return;
    setBusy(true);
    try {
      const made = await api.createSpace({ name: clean });
      setName("");
      setSelected(made.space.id);
      await refresh();
      await loadBundle(made.space.id);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  const saveContext = async () => {
    if (!selected || !bundle || busy) return;
    setBusy(true);
    try {
      await api.writeSpaceContext(selected, contextDraft, bundle.context.revision);
      await loadBundle(selected);
    } catch (failure) {
      setError(errorText(failure));
      // A revision conflict means the server holds a newer context. Refresh its revision and
      // content preview for the message, but keep the person's unsaved draft in the editor.
      try {
        const latest = await api.space(selected);
        setBundle(latest);
      } catch {
        // Keep what is on screen; the save error is already shown.
      }
    } finally {
      setBusy(false);
    }
  };

  const addArtifact = async () => {
    const clean = artifactPath.trim();
    if (!selected || !clean || busy) return;
    setBusy(true);
    try {
      await api.addSpaceArtifact(selected, { path: clean });
      setArtifactPath("");
      await loadBundle(selected);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  const removeArtifact = async (artifact: SpaceArtifact) => {
    if (!selected) return;
    try {
      await api.removeSpaceArtifact(selected, artifact.id);
      await loadBundle(selected);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  if (!loaded) return null;
  const brief = bundle ? parseSpaceBrief(bundle.context.content) : null;
  return (
    <div className="flex flex-col gap-3" data-testid="spaces-panel">
      {error ? <PanelError message={error} onRetry={() => void refresh()} /> : null}

      <div className="flex items-center gap-1.5">
        <Input
          value={name}
          onChange={setName}
          aria-label={t("spacesNamePlaceholder")}
          placeholder={t("spacesNamePlaceholder")}
          data-testid="spaces-name"
          classNames={{ field: "h-8", input: "text-caption" }}
          onKeyDown={(event) => { if (event.key === "Enter") void create(); }}
        />
        <Button variant="secondary" size="sm" data-testid="spaces-create" disabled={busy || !name.trim()} onClick={() => void create()}>
          <Plus className="size-icon-xs" aria-hidden="true" />
          {t("spacesCreate")}
        </Button>
      </div>

      {spaces.length === 0 ? (
        <PanelEmpty>{t("spacesEmpty")}</PanelEmpty>
      ) : (
        <>
          <ul className="flex flex-col gap-1" data-testid="spaces-list">
            {spaces.map((space) => (
              <li key={space.id}>
                <Button
                  variant={space.id === selected ? "secondary" : "ghost"}
                  size="sm"
                  data-testid={`space-row-${space.id}`}
                  aria-current={space.id === selected ? "true" : undefined}
                  onClick={() => setSelected(space.id)}
                  className="h-auto w-full items-start justify-start gap-2 rounded-md px-2 py-1.5 text-left font-normal"
                >
                  <FolderKanban className="mt-0.5 size-icon-xs shrink-0 text-tertiary" aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-caption font-medium text-foreground">{space.name}</span>
                    {space.objective ? (
                      <span className="block truncate text-caption text-tertiary">{space.objective}</span>
                    ) : null}
                  </span>
                </Button>
              </li>
            ))}
          </ul>

          {bundle ? (
            <div className="flex flex-col gap-2 rounded-md border border-border bg-card p-2" data-testid="space-detail">
              <div>
                <p className="text-caption font-medium text-foreground">{bundle.space.name}</p>
                {bundle.space.objective ? (
                  <p className="mt-0.5 text-caption text-muted-foreground" data-testid="space-objective">{bundle.space.objective}</p>
                ) : null}
                {bundle.space.projects.length > 0 ? (
                  <p className="mt-1 truncate text-caption text-tertiary" data-testid="space-projects">
                    {bundle.space.projects.join(" · ")}
                  </p>
                ) : null}
              </div>

              <div>
                <p className="mb-1 text-caption font-medium text-foreground">{t("spacesSessions")} · {bundle.space.sessions.length}</p>
                {bundle.space.sessions.length === 0 ? null : (
                  <ul className="flex flex-col gap-1">
                    {bundle.space.sessions.map((id) => (
                      <li key={id} className="flex items-center gap-2">
                        <span className="min-w-0 flex-1 truncate font-mono text-caption text-tertiary">{id}</span>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-5 px-1.5 text-caption"
                          onClick={() => window.dispatchEvent(new CustomEvent("nexon:open-session", { detail: { id } }))}
                        >
                          {t("spacesOpen")}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {brief && (brief.progress || brief.advice) ? (
                <div className="flex flex-col gap-2 rounded-md border border-border bg-card p-2" data-testid="space-brief">
                  {brief.progress ? (
                    <div data-testid="space-brief-progress">
                      <p className="mb-0.5 text-caption font-medium text-foreground">{t("spacesBriefProgress")}</p>
                      <p className="whitespace-pre-wrap break-words text-caption text-muted-foreground">{brief.progress}</p>
                    </div>
                  ) : null}
                  {brief.advice ? (
                    <div data-testid="space-brief-advice">
                      <p className="mb-0.5 text-caption font-medium text-foreground">{t("spacesBriefAdvice")}</p>
                      <p className="whitespace-pre-wrap break-words text-caption text-muted-foreground">{brief.advice}</p>
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="text-caption font-medium text-foreground">{t("spacesContext")}</span>
                  <span className="text-caption tabular-nums text-tertiary" data-testid="space-context-revision">
                    {t("spacesRevision", { revision: bundle.context.revision })}
                  </span>
                </div>
                <Textarea
                  value={contextDraft}
                  onChange={setContextDraft}
                  rows={4}
                  aria-label={t("spacesContext")}
                  data-testid="space-context"
                  className="[&_textarea]:min-h-20 [&_textarea]:text-caption"
                />
                <div className="mt-1 flex justify-end">
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="space-context-save"
                    disabled={busy || contextDraft === bundle.context.content}
                    onClick={() => void saveContext()}
                  >
                    {t("spacesSaveContext")}
                  </Button>
                </div>
              </div>

              <div>
                <p className="mb-1 text-caption font-medium text-foreground">{t("spacesArtifacts")} · {bundle.artifacts.length}</p>
                <ul className="flex flex-col gap-1" data-testid="space-artifacts">
                  {bundle.artifacts.map((artifact) => (
                    <li key={artifact.id} className="flex items-center gap-2" data-testid="space-artifact-row">
                      <span className="min-w-0 flex-1 truncate font-mono text-caption text-foreground">{artifact.title || artifact.path}</span>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-5 px-1.5 text-caption"
                        onClick={() => void removeArtifact(artifact)}
                      >
                        ×
                      </Button>
                    </li>
                  ))}
                </ul>
                <div className="mt-1 flex items-center gap-1.5">
                  <Input
                    value={artifactPath}
                    onChange={setArtifactPath}
                    aria-label={t("spacesArtifactPlaceholder")}
                    placeholder={t("spacesArtifactPlaceholder")}
                    data-testid="space-artifact-path"
                    classNames={{ field: "h-8", input: "text-caption" }}
                    onKeyDown={(event) => { if (event.key === "Enter") void addArtifact(); }}
                  />
                  <Button variant="secondary" size="sm" data-testid="space-artifact-add" disabled={busy || !artifactPath.trim()} onClick={() => void addArtifact()}>
                    {t("spacesAddArtifact")}
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
