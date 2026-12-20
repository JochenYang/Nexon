"use client";

/**
 * What the service remembers between conversations. The model only ever reads the index; entries
 * are written here, by the user, so nothing a prompt says can persist itself. Each project keeps
 * its own set, and one set belongs to no project at all: what the assistant remembers across all
 * of them.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/motion/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Switch } from "@/components/motion/switch";
import { Textarea } from "@/components/motion/textarea";
import { api, type LedgerKind, type LedgerRow, type LedgerStatus, type MemoryEntry, type MemoryKind, type ProjectGroup } from "../../api";
import { ActionButton, Card, Empty, Field, Input, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

const KINDS: MemoryKind[] = ["user", "feedback", "project", "reference"];
const KIND_LABELS: Record<MemoryKind, string> = {
  user: "memoryKindUser",
  feedback: "memoryKindFeedback",
  project: "memoryKindProject",
  reference: "memoryKindReference",
};
const LEDGER_KIND_LABELS: Record<LedgerKind, string> = {
  correction: "ledgerKindCorrection",
  constraint: "ledgerKindConstraint",
  "open-question": "ledgerKindOpenQuestion",
  "context-gap": "ledgerKindContextGap",
};
const LEDGER_GROUPS: Array<{ status: LedgerStatus; label: string }> = [
  { status: "active", label: "ledgerActive" },
  { status: "superseded", label: "ledgerSuperseded" },
  { status: "completed", label: "ledgerCompleted" },
];

/** The scope that is not a folder: the one set the assistant reads in every project. */
const GLOBAL = "__global__";

export function MemoryPage({ projects, current, settings, change }: {
  projects: ProjectGroup[];
  current: string;
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => Promise<string | null>;
}) {
  const { t } = useSettingsStrings();
  const folders = useMemo(() => projects.filter((row) => row.path), [projects]);
  // The open folder when it is one of the projects; otherwise the first project, since memory is
  // kept per project and a folder nobody added has nothing to show. With no project at all the
  // page starts on the global set, which is there whatever the projects are.
  const [scope, setScope] = useState(
    () => folders.find((row) => row.path === current)?.path ?? folders[0]?.path ?? GLOBAL,
  );
  /** Whether the person picked the scope; until then a project that arrives late is taken. */
  const [chosen, setChosen] = useState(false);
  const global = scope === GLOBAL;
  const folder = global ? "" : scope;
  const [entries, setEntries] = useState<MemoryEntry[]>([]);
  const [trusted, setTrusted] = useState(true);
  const [truncated, setTruncated] = useState(false);
  const [ledgerRows, setLedgerRows] = useState<LedgerRow[]>([]);
  const [ledgerAction, setLedgerAction] = useState<{ id: string; status: "superseded" | "completed" } | null>(null);
  const [ledgerReason, setLedgerReason] = useState("");
  const [ledgerBusy, setLedgerBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ name: "", description: "", type: "project" as MemoryKind, body: "" });
  const [askDelete, setAskDelete] = useState<string | null>(null);
  const [error, setError] = useState("");
  const missing = !global && folders.find((row) => row.path === folder)?.missing === true;

  // The projects can arrive after this page is drawn (the overview is still being read): a page
  // that started on the global set because there was nothing else to show takes the open project
  // then — unless the person has already chosen a scope for themselves.
  useEffect(() => {
    if (chosen || !global || projects.length === 0) return;
    const next = folders.find((row) => row.path === current)?.path ?? folders[0]?.path ?? GLOBAL;
    if (next !== scope) setScope(next);
  }, [chosen, global, projects, folders, current, scope]);

  const messageOf = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));

  /** Re-read the list. A load failure is reported; a success leaves the last action's message alone. */
  const reload = useCallback(async (): Promise<boolean> => {
    setAskDelete(null);
    setLedgerAction(null);
    setLedgerReason("");
    if (!global && (!folder || missing)) {
      setEntries([]);
      setTruncated(false);
      setLedgerRows([]);
      return true;
    }
    try {
      const [data, ledger] = await Promise.all([
        global ? api.memory(undefined, "global") : api.memory(folder),
        global ? api.memoryLedger(undefined, "global") : api.memoryLedger(folder),
      ]);
      setEntries(data.entries);
      setTrusted(data.trusted);
      setTruncated(data.truncated);
      setLedgerRows(ledger.rows);
      return true;
    } catch (failure) {
      setError(messageOf(failure));
      return false;
    }
  }, [global, folder, missing]);

  useEffect(() => {
    setError("");
    setAdding(false);
    void reload();
  }, [reload]);

  const create = async (): Promise<boolean> => {
    let failure: unknown = null;
    try {
      await api.saveMemory({
        name: form.name.trim(),
        description: form.description.trim(),
        type: form.type,
        body: form.body,
        ...(global ? { scope: "global" as const } : { cwd: folder }),
      });
      setAdding(false);
      setForm({ name: "", description: "", type: "project", body: "" });
    } catch (error) {
      failure = error;
    }
    const reloaded = await reload();
    if (reloaded) setError(failure === null ? "" : messageOf(failure));
    return failure === null && reloaded;
  };

  const remove = async (name: string): Promise<boolean> => {
    let failure: unknown = null;
    try {
      await api.deleteMemory(name, global ? undefined : folder, global ? "global" : undefined);
    } catch (error) {
      failure = error;
    }
    const reloaded = await reload();
    if (reloaded) setError(failure === null ? "" : messageOf(failure));
    return failure === null && reloaded;
  };

  const commitLedgerAction = async (): Promise<boolean> => {
    if (!ledgerAction) return false;
    const reason = ledgerReason.trim();
    if (!reason) return false;
    setLedgerBusy(true);
    let failure: unknown = null;
    try {
      await api.updateLedgerStatus({
        id: ledgerAction.id,
        status: ledgerAction.status,
        reason,
        ...(global ? { scope: "global" as const } : { cwd: folder }),
      });
    } catch (error) {
      failure = error;
    }
    setLedgerBusy(false);
    const reloaded = await reload();
    if (reloaded) setError(failure === null ? "" : messageOf(failure));
    return failure === null && reloaded;
  };

  const writable = global || (folders.length > 0 && !missing && trusted);

  return (
    <>
    <Card title={t("cardMemory")}>
      <Row label={t("workingLedger")} hint={t("workingLedgerHint")}>
        <Switch
          checked={settings.working_ledger === true}
          ariaLabel={t("workingLedger")}
          data-testid="working-ledger"
          onCheckedChange={(on) => void change("working_ledger", on)}
        />
      </Row>
      <Row label={t("memoryScope")} hint={global ? t("memoryGlobalHint") : folder}>
        <Select
          value={scope}
          onValueChange={(value) => {
            setChosen(true);
            setScope(value);
          }}
        >
          <SelectTrigger compact className="w-64" aria-label={t("memoryScope")} data-testid="memory-scope">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={GLOBAL}>{t("memoryGlobal")}</SelectItem>
            {folders.map((row) => (
              <SelectItem key={row.path ?? row.name} value={row.path ?? ""}>{row.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Row>

      {missing ? <Empty>{t("memoryMissing")}</Empty> : null}
      {!missing && entries.length === 0 ? (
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
              <ActionButton variant="outline" size="sm" className="text-destructive" data-testid="memory-delete-confirm"
                onAction={() => remove(entry.name)}>{t("providersDelete")}</ActionButton>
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
                <SelectTrigger compact className="w-full" aria-label={t("memoryType")} data-testid="memory-type"><SelectValue /></SelectTrigger>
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
            <ActionButton size="sm" data-testid="memory-save" onAction={create}>{t("providersSave")}</ActionButton>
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

    <Card title={t("cardLedger")}>
      {ledgerRows.length === 0 ? <Empty>{t("ledgerEmpty")}</Empty> : null}
      {LEDGER_GROUPS.map((group) => {
        const rows = ledgerRows.filter((row) => row.status === group.status);
        if (rows.length === 0) return null;
        return (
          <div key={group.status} data-ledger-group={group.status}>
            <p className="px-4 pt-3 text-caption font-medium text-tertiary">
              {t(group.label)} · {rows.length}
            </p>
            {rows.map((row) => (
              <div key={row.id} data-ledger-id={row.id} data-ledger-status={row.status}>
                <Row
                  label={row.name}
                  hint={[
                    t(LEDGER_KIND_LABELS[row.kind]),
                    row.description,
                    row.closeReason ? t("ledgerClosedReason", { reason: row.closeReason }) : "",
                  ].filter(Boolean).join(" · ")}
                >
                  {group.status === "active" && ledgerAction?.id !== row.id ? (
                    <div className="flex items-center gap-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        data-testid="ledger-supersede"
                        onClick={() => { setLedgerAction({ id: row.id, status: "superseded" }); setLedgerReason(""); }}
                      >
                        {t("ledgerSupersede")}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        data-testid="ledger-close"
                        onClick={() => { setLedgerAction({ id: row.id, status: "completed" }); setLedgerReason(""); }}
                      >
                        {t("ledgerClose")}
                      </Button>
                    </div>
                  ) : null}
                </Row>
                {ledgerAction?.id === row.id ? (
                  <div className="flex flex-wrap items-center gap-2 px-4 pb-3" data-testid="ledger-action">
                    <Input
                      value={ledgerReason}
                      onChange={setLedgerReason}
                      placeholder={t("ledgerReasonPlaceholder")}
                      aria-label={t("ledgerReason")}
                      className="min-w-48 flex-1"
                      data-testid="ledger-reason"
                    />
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => { setLedgerAction(null); setLedgerReason(""); }}
                    >
                      {t("providersCancel")}
                    </Button>
                    <ActionButton
                      size="sm"
                      disabled={ledgerBusy || ledgerReason.trim() === ""}
                      data-testid="ledger-action-save"
                      onAction={commitLedgerAction}
                    >
                      {t("providersSave")}
                    </ActionButton>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        );
      })}
    </Card>
    </>
  );
}
