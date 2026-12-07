"use client";

/**
 * What the service remembers for a project between conversations. The model only ever reads the
 * index; entries are written here, by the user, so nothing a prompt says can persist itself. Each
 * project keeps its own set, so the page names the folder before it lists anything.
 */

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/motion/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Textarea } from "@/components/motion/textarea";
import { api, type MemoryEntry, type MemoryKind, type ProjectGroup } from "../../api";
import { Card, Empty, Field, Input, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

const KINDS: MemoryKind[] = ["user", "feedback", "project", "reference"];
const KIND_LABELS: Record<MemoryKind, string> = {
  user: "memoryKindUser",
  feedback: "memoryKindFeedback",
  project: "memoryKindProject",
  reference: "memoryKindReference",
};

export function MemoryPage({ projects, current }: { projects: ProjectGroup[]; current: string }) {
  const { t } = useSettingsStrings();
  const folders = projects.filter((row) => row.path);
  // The open folder when it is one of the projects; otherwise the first project, since memory is
  // kept per project and a folder nobody added has nothing to show.
  const [folder, setFolder] = useState(
    () => folders.find((row) => row.path === current)?.path ?? folders[0]?.path ?? "",
  );
  const [entries, setEntries] = useState<MemoryEntry[]>([]);
  const [trusted, setTrusted] = useState(true);
  const [truncated, setTruncated] = useState(false);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ name: "", description: "", type: "project" as MemoryKind, body: "" });
  const [askDelete, setAskDelete] = useState<string | null>(null);
  const [error, setError] = useState("");
  const missing = folders.find((row) => row.path === folder)?.missing === true;

  // The projects can arrive after this page is drawn (the overview is still being read): a page
  // that chose nothing because there was nothing to choose from takes the first project then.
  useEffect(() => {
    if (folder || projects.length === 0) return;
    setFolder(folders.find((row) => row.path === current)?.path ?? folders[0]?.path ?? "");
  }, [folder, projects, current]);

  const messageOf = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));

  /** Re-read the list. A load failure is reported; a success leaves the last action's message alone. */
  const reload = useCallback(async (): Promise<boolean> => {
    setAskDelete(null);
    if (!folder || missing) {
      setEntries([]);
      setTruncated(false);
      return true;
    }
    try {
      const data = await api.memory(folder);
      setEntries(data.entries);
      setTrusted(data.trusted);
      setTruncated(data.truncated);
      return true;
    } catch (failure) {
      setError(messageOf(failure));
      return false;
    }
  }, [folder, missing]);

  useEffect(() => {
    setError("");
    setAdding(false);
    void reload();
  }, [reload]);

  const create = async () => {
    let failure: unknown = null;
    try {
      await api.saveMemory({
        name: form.name.trim(),
        description: form.description.trim(),
        type: form.type,
        body: form.body,
        cwd: folder,
      });
      setAdding(false);
      setForm({ name: "", description: "", type: "project", body: "" });
    } catch (error) {
      failure = error;
    }
    if (await reload()) setError(failure === null ? "" : messageOf(failure));
  };

  const remove = async (name: string) => {
    let failure: unknown = null;
    try {
      await api.deleteMemory(name, folder);
    } catch (error) {
      failure = error;
    }
    if (await reload()) setError(failure === null ? "" : messageOf(failure));
  };

  const writable = folders.length > 0 && !missing && trusted;

  return (
    <Card title={t("cardMemory")}>
      {folders.length === 0 ? (
        <Empty>{t("memoryNoProject")}</Empty>
      ) : (
        <Row label={t("memoryProject")} hint={folder}>
          <Select value={folder} onValueChange={setFolder}>
            <SelectTrigger className="w-64" aria-label={t("memoryProject")} data-testid="memory-project">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {folders.map((row) => (
                <SelectItem key={row.path ?? row.name} value={row.path ?? ""}>{row.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Row>
      )}

      {missing ? <Empty>{t("memoryMissing")}</Empty> : null}
      {folders.length > 0 && !missing && entries.length === 0 ? (
        <Empty>{trusted ? t("memoryEmpty") : t("memoryUntrusted")}</Empty>
      ) : null}

      {entries.map((entry) => (
        <div key={entry.name} data-memory-name={entry.name}>
          <Row label={entry.name} hint={`${t(KIND_LABELS[entry.type])} · ${t("memorySize", { bytes: entry.bytes })}`}>
            <div className="flex items-center gap-2">
              <span className="max-w-72 truncate text-caption text-tertiary">{entry.description}</span>
              <Button variant="ghost" size="sm" data-testid="memory-delete" onClick={() => setAskDelete(entry.name)}>
                {t("providersDelete")}
              </Button>
            </div>
          </Row>
          {askDelete === entry.name ? (
            <div className="flex items-center gap-2 px-4 pb-3" data-testid="memory-delete-ask">
              <span className="text-caption text-muted-foreground">{t("memoryDeleteAsk")}</span>
              <Button variant="ghost" size="sm" onClick={() => setAskDelete(null)}>{t("providersCancel")}</Button>
              <Button variant="outline" size="sm" className="text-destructive" data-testid="memory-delete-confirm"
                onClick={() => void remove(entry.name)}>{t("providersDelete")}</Button>
            </div>
          ) : null}
        </div>
      ))}

      {truncated ? (
        <p className="px-4 pb-3 text-caption text-tertiary">{t("memoryTruncated", { count: entries.length })}</p>
      ) : null}

      {adding ? (
        <div className="space-y-3 px-4 py-3">
          <div className="grid gap-3 md:grid-cols-2">
            <Field label={t("memoryName")}>
              <Input data-testid="memory-name" value={form.name} spellCheck={false}
                onChange={(value) => setForm((c) => ({ ...c, name: value }))} />
            </Field>
            <Field label={t("memoryType")}>
              <Select value={form.type} onValueChange={(value) => setForm((c) => ({ ...c, type: value as MemoryKind }))}>
                <SelectTrigger className="w-full" aria-label={t("memoryType")} data-testid="memory-type"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {KINDS.map((kind) => <SelectItem key={kind} value={kind}>{t(KIND_LABELS[kind])}</SelectItem>)}
                </SelectContent>
              </Select>
            </Field>
            <Field label={t("memoryDescription")}>
              <Input data-testid="memory-description" value={form.description}
                onChange={(value) => setForm((c) => ({ ...c, description: value }))} />
            </Field>
          </div>
          <Textarea
            label={t("memoryBody")}
            data-testid="memory-body"
            value={form.body}
            onChange={(value) => setForm((c) => ({ ...c, body: value }))}
          />
          <div className="flex gap-2">
            <Button size="sm" data-testid="memory-save" onClick={() => void create()}>{t("providersSave")}</Button>
            <Button variant="ghost" size="sm" onClick={() => setAdding(false)}>{t("providersCancel")}</Button>
          </div>
        </div>
      ) : writable ? (
        <Row label={t("memoryAdd")}>
          <Button variant="secondary" size="sm" data-testid="memory-add" onClick={() => setAdding(true)}>
            {t("memoryAdd")}
          </Button>
        </Row>
      ) : null}

      {error ? <p data-testid="memory-error" className="px-4 pb-3 text-caption text-pen-pink">{error}</p> : null}
    </Card>
  );
}
