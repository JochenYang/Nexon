"use client";

/**
 * The providers a session can reach: the profiles on the left, and on the right either the built-in
 * presets to add from or the settings of the profile that is selected.
 *
 * A profile never holds a key: the page shows what the service says about one (set, from the
 * environment, or missing) and lets a key be written, probed against, or removed. Everything that
 * changes a profile goes through the service, which owns the files.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/motion/button";
import {
  api,
  type ProviderDraft,
  type ProviderModel,
  type ProviderProtocol,
  type ProviderRow,
  type ProviderTemplate,
} from "../../api";
import {
  ProviderView,
  type ProviderChanges,
  type ProviderPresetView,
  type ProviderViewRow,
} from "../provider-view";
import { useI18n } from "../../i18n";
import { Card, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

function normalizeBase(value: string): string {
  return value.trim().replace(/\/+$/, "").toLowerCase();
}

/** The whole profile, with the fields the service replaces rather than merges. */
function draftOf(row: ProviderRow, changes: Partial<ProviderDraft> = {}): ProviderDraft {
  return {
    id: row.id,
    name: row.name,
    protocol: row.protocol,
    apiBase: row.apiBase,
    keyRef: row.keyRef || null,
    models: row.models?.length ? row.models : null,
    defaultModel: row.defaultModel || null,
    pinned: row.pinned ?? null,
    enabled: row.enabled ?? true,
    ...changes,
  };
}

export function ProvidersCard({ settings, change }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => void;
}) {
  const { t } = useSettingsStrings();
  const { locale } = useI18n();
  const [providers, setProviders] = useState<ProviderRow[]>([]);
  const [templates, setTemplates] = useState<ProviderTemplate[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const didInit = useRef(false);
  /** The list as the last reload saw it: a queued change reads the row from here, not from a render. */
  const providersRef = useRef<ProviderRow[]>([]);
  /**
   * Every change to a profile goes through this queue, one at a time. A draft is the whole profile,
   * so two saves in flight would let the second write the first one's fields back.
   */
  const saves = useRef<Promise<unknown>>(Promise.resolve());

  /**
   * Re-read the list. A load failure is reported; a success leaves the error line alone, because the
   * action that asked for the reload has its own outcome to report and must not be wiped by it.
   */
  const reload = useCallback(async (): Promise<boolean> => {
    try {
      const data = await api.providers();
      providersRef.current = data.providers;
      setProviders(data.providers);
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      return false;
    }
  }, []);

  useEffect(() => {
    void reload();
    void api.providerTemplates().then((data) => setTemplates(data.templates)).catch(() => setTemplates([]));
  }, [reload]);

  // The first list decides what the right pane shows: the profile new conversations use, so the
  // page opens on settings rather than on the catalogue. After that the selection is the person's.
  useEffect(() => {
    if (didInit.current || providers.length === 0) return;
    didInit.current = true;
    const wanted = String(settings.provider ?? "");
    setSelected(providers.some((row) => row.id === wanted) ? wanted : providers[0].id);
  }, [providers, settings.provider]);

  const messageOf = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));
  /** Set by the service when the providers file exists but cannot be read; empty while it is healthy. */
  const broken = String(settings.providers_error ?? "").trim();
  const note = (id: string, text: string) => setNotes((current) => ({ ...current, [id]: text }));
  /** One action on one profile, in the queue: it reports, then the list is re-read. */
  const run = (id: string, work: () => Promise<string>): Promise<void> => {
    const next = saves.current.then(async () => {
      let failure: unknown = null;
      try {
        note(id, await work());
      } catch (error) {
        note(id, "");
        failure = error;
      }
      // The list is re-read first: what the action said is the message to keep, unless the reload itself failed.
      if (await reload()) setError(failure === null ? "" : messageOf(failure));
    });
    saves.current = next.catch(() => undefined);
    return next;
  };

  /** A preset by its endpoint and format: a profile made from one keeps both, whatever its name. */
  const presetKey = (row: { apiBase: string; protocol: ProviderProtocol }) =>
    `${normalizeBase(row.apiBase)}\u0000${row.protocol}`;
  const presetByBase = useMemo(() => {
    const map = new Map<string, ProviderTemplate>();
    for (const row of templates) map.set(presetKey(row), row);
    return map;
  }, [templates]);

  const rows: ProviderViewRow[] = providers.map((row) => {
    const preset = presetByBase.get(presetKey(row));
    return {
      id: row.id,
      name: row.name,
      protocol: row.protocol,
      apiBase: row.apiBase,
      key: row.key,
      models: row.models ?? [],
      defaultModel: row.defaultModel || undefined,
      pinned: row.pinned,
      enabled: row.enabled,
      keyUrl: preset?.keyUrl,
      logoKey: preset?.logoKey,
    };
  });

  // The catalogue is one list: Nexon ships no providers of its own, so no preset ranks above the
  // rest. Each shows the name in the page's language (the catalogue carries Chinese and English;
  // every other language shows the English one, which is the provider's own spelling), and the
  // search matches either name or the preset's id.
  const presets: ProviderPresetView[] = templates.map((row) => ({
    id: row.id,
    name: locale === "zh-CN" ? row.name : row.nameEn,
    keywords: [row.name, row.nameEn, row.id].join(" ").toLowerCase(),
    protocol: row.protocol,
    apiBase: row.apiBase,
    keyUrl: row.keyUrl,
    logoKey: row.logoKey,
    models: row.models,
  }));

  const patch = (id: string, changes: ProviderChanges) => {
    // The row shows what was asked for at once: a second click before the reload would otherwise
    // compute its next value from the state the first click has not replaced yet, and a switch
    // clicked twice quickly would send the same value twice.
    const apply = (row: ProviderRow) => (row.id === id ? { ...row, ...changes } : row);
    providersRef.current = providersRef.current.map(apply);
    setProviders((current) => current.map(apply));
    void run(id, async () => {
      const row = providersRef.current.find((item) => item.id === id);
      if (!row) return "";
      await api.saveProvider(draftOf(row, changes));
      return "";
    });
  };

  const setKey = (id: string, key: string) => run(id, async () => {
    await api.setProviderKey(id, key);
    return "";
  });

  const clearKey = (id: string) => void run(id, async () => {
    await api.clearProviderKey(id);
    return "";
  });

  const probe = (id: string) => void run(id, async () => {
    const answer = await api.probeProvider(id);
    return answer.ok
      ? t("providersProbeOk", { status: answer.status ?? 0, ms: answer.ms })
      : (answer.error || `HTTP ${answer.status ?? "?"}`);
  });

  const fetchModels = (id: string) => {
    void run(id, async () => {
      const row = providersRef.current.find((item) => item.id === id);
      if (!row) return "";
      const found = await api.providerModels(id);
      const known = new Map((row.models ?? []).map((model) => [model.id, model]));
      // What the provider lists comes first; a model added by hand that the list no longer has is
      // kept, so fetching never deletes something the person typed.
      const merged: ProviderModel[] = found.models.map((modelId) => known.get(modelId) ?? { id: modelId, enabled: true });
      for (const model of row.models ?? []) {
        if (!merged.some((item) => item.id === model.id)) merged.push(model);
      }
      await api.saveProvider(draftOf(row, { models: merged }));
      return t("providersModelsFound", { count: found.models.length });
    });
  };

  const remove = (id: string, withKey: boolean) => void run(id, async () => {
    await api.deleteProvider(id, withKey);
    setSelected((current) => (current === id ? null : current));
    return "";
  });

  const created = (work: () => Promise<ProviderRow>): Promise<void> => {
    const next = saves.current.then(async () => {
      let failure: unknown = null;
      let made: ProviderRow | null = null;
      try {
        made = await work();
      } catch (error) {
        failure = error;
      }
      if (await reload()) setError(failure === null ? "" : messageOf(failure));
      // A profile that was made is the one to show: the person came here to set it up.
      if (made) setSelected(made.id);
    });
    saves.current = next.catch(() => undefined);
    return next;
  };

  const createFromPreset = (preset: ProviderPresetView) => void created(async () => {
    const answer = await api.saveProvider({
      name: preset.name,
      protocol: preset.protocol,
      apiBase: preset.apiBase,
      // The provider's own model list comes with the preset, so a new profile is usable at once.
      models: preset.models?.length ? preset.models : null,
    });
    return answer.provider;
  });

  const createCustom = (draft: { name: string; protocol: ProviderProtocol; apiBase: string; key: string }) =>
    void created(async () => {
      const answer = await api.saveProvider({ name: draft.name, protocol: draft.protocol, apiBase: draft.apiBase });
      if (draft.key) await api.setProviderKey(answer.provider.id, draft.key);
      return answer.provider;
    });

  const exportAll = async () => {
    try {
      const data = await api.exportProviders();
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "nexon-providers.json";
      link.click();
      URL.revokeObjectURL(url);
    } catch (failure) {
      setError(messageOf(failure));
    }
  };

  const importAll = async (file: File | undefined) => {
    if (!file) return;
    let failure: unknown = null;
    try {
      await api.importProviders(JSON.parse(await file.text()));
    } catch (error) {
      failure = error;
    }
    if (await reload()) setError(failure === null ? "" : messageOf(failure));
  };

  return (
    <Card title={t("cardProviders")}>
      <div className="p-3">
        <ProviderView
          providers={rows}
          presets={presets}
          selectedId={selected}
          onSelect={setSelected}
          onCreateFromPreset={createFromPreset}
          onCreateCustom={createCustom}
          onChange={patch}
          onSetKey={setKey}
          onClearKey={clearKey}
          onProbe={probe}
          onTestModel={(id, model) => api.probeModel(id, model)}
          onFetchModels={fetchModels}
          onMakeDefault={(id) => change("provider", id)}
          onDelete={remove}
          defaultId={String(settings.provider ?? "")}
          notes={notes}
          error={error && error !== broken ? error : undefined}
          broken={broken || undefined}
        />
      </div>

      <Row label={t("providersTransfer")} hint={t("providersTransferHint")}>
        <div className="flex gap-2">
          <Button variant="secondary" size="sm" onClick={() => void exportAll()}>{t("providersExport")}</Button>
          <Button variant="secondary" size="sm" onClick={() => fileRef.current?.click()}>{t("providersImport")}</Button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json"
            className="hidden"
            onChange={(event) => void importAll(event.target.files?.[0])}
          />
        </div>
      </Row>
    </Card>
  );
}
