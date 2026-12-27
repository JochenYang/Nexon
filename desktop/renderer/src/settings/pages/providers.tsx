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
import { Plus } from "lucide-react";
import { normalizeBase } from "@/lib/utils";
import { Button } from "@/components/motion/button";
import { Loader } from "@/components/motion/loader";
import { Checkbox } from "@/components/motion/checkbox";
import { CenterMorphModal, CenterMorphModalContent } from "@/components/motion/center-morph-modal";
import {
  api,
  type ProviderDraft,
  type ProviderModel,
  type ProviderModelInfo,
  type ProviderProtocol,
  type ProviderRow,
  type ProviderTemplate,
} from "../../api";
import {
  ProviderView,
  type ModelCatalogueEntry,
  type ProviderChanges,
  type ProviderNote,
  type ProviderPresetView,
  type ProviderViewRow,
} from "../provider-view";
import { useI18n } from "../../i18n";
import { ActionButton, Card, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

export { normalizeBase };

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
    sessionAffinity: row.sessionAffinity ?? "auto",
    promptCacheKey: row.promptCacheKey ?? "auto",
    enabled: row.enabled ?? true,
    ...(row.auth === "oauth" && row.oauthDescriptor ? { auth: "oauth" as const, oauth: row.oauthDescriptor } : {}),
    ...changes,
  };
}

export function ProvidersCard({ settings, change }: {
  settings: Record<string, unknown>;
  change: (key: string, value: unknown) => Promise<unknown> | void;
}) {
  const { t } = useSettingsStrings();
  const { locale } = useI18n();
  const [providers, setProviders] = useState<ProviderRow[]>([]);
  const [templates, setTemplates] = useState<ProviderTemplate[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  /** The catalogue is showing instead of a profile: the person asked for it, so no profile falls back into its place. */
  const [catalogue, setCatalogue] = useState(false);
  /** The custom-provider form is showing in the right pane. */
  const [creating, setCreating] = useState(false);
  const [notes, setNotes] = useState<Record<string, ProviderNote>>({});
  const [error, setError] = useState("");
  const [importing, setImporting] = useState(false);
  /** A change the service will not make until the person says a key may be sent to another host. */
  const [redirect, setRedirect] = useState<{ id: string; changes: ProviderChanges; host: string } | null>(null);
  /**
   * What a fetch listed, waiting for the person to say which of them the profile gets. A fetch
   * never adds models on its own: a provider that lists dozens of them would bury the ones in use,
   * and which ones a profile offers is the person's to say.
   */
  const [pick, setPick] = useState<{ id: string; models: ProviderModelInfo[]; chosen: Set<string> } | null>(null);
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

  // The first list decides what the right pane shows: the profile at the top of the list, so the
  // page opens on a profile rather than on the catalogue. After that the selection is the person's.
  useEffect(() => {
    if (didInit.current || providers.length === 0) return;
    didInit.current = true;
    setSelected(providers[0].id);
  }, [providers]);

  const messageOf = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));
  /** Set by the service when the providers file exists but cannot be read; empty while it is healthy. */
  const broken = String(settings.providers_error ?? "").trim();
  const note = (id: string, value: string | ProviderNote) =>
    setNotes((current) => ({
      ...current,
      [id]: typeof value === "string" ? { text: value } : value,
    }));
  /** One action on one profile, in the queue: it reports, then the list is re-read. Resolves false when the action failed. */
  const run = (id: string, work: () => Promise<string | ProviderNote>, quiet?: (failure: unknown) => boolean): Promise<boolean> => {
    const next = saves.current.then(async () => {
      let failure: unknown = null;
      try {
        note(id, await work());
      } catch (error) {
        note(id, "");
        failure = error;
      }
      // The list is re-read first: what the action said is the message to keep, unless the reload itself failed.
      if (await reload()) setError(failure === null || quiet?.(failure) ? "" : messageOf(failure));
      return failure === null;
    });
    saves.current = next.catch(() => undefined);
    return next;
  };

  /** A preset by its endpoint and format: a profile made from one keeps both, whatever its name. */
  const presetKey = (row: { apiBase: string; protocol: ProviderProtocol }) =>
    `${normalizeBase(row.apiBase)}\u0000${row.protocol}`;
  const presetByBase = useMemo(() => {
    const map = new Map<string, ProviderTemplate>();
    for (const row of templates) {
      const key = presetKey(row);
      const current = map.get(key);
      // An account preset shares the endpoint of the keyed preset it signs in to; the keyed one
      // keeps the "get an API key" link for profiles that still use a key.
      if (current && current.auth !== "oauth" && row.auth === "oauth") continue;
      map.set(key, row);
    }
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
      sessionAffinity: row.sessionAffinity,
      promptCacheKey: row.promptCacheKey,
      enabled: row.enabled,
      keyUrl: preset?.keyUrl,
      logoKey: preset?.logoKey,
      auth: row.auth === "oauth" ? "oauth" : "apiKey",
      oauth: row.oauth,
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
    auth: row.auth,
    oauth: row.oauth,
  }));

  /** What the provider itself lists, asked once per profile and kept for the dialog's lookups. */
  const ownModels = useRef(new Map<string, Promise<ProviderModelInfo[]>>());
  const listedBy = useCallback((providerId: string) => {
    const known = ownModels.current.get(providerId);
    if (known) return known;
    const asked = api.providerModels(providerId).then((data) => data.models).catch(() => {
      // A provider that will not list its models is asked again next time, not remembered as empty.
      ownModels.current.delete(providerId);
      return [] as ProviderModelInfo[];
    });
    ownModels.current.set(providerId, asked);
    return asked;
  }, []);
  /** The list belongs to an endpoint and a key: a change to either makes the copy stale. */
  const forgetModels = (id: string) => {
    ownModels.current.delete(id);
  };

  /** A save the service refused because a key would be sent to another host; the person is asked first. */
  const isKeyRedirect = (failure: unknown): failure is Error & { host?: string } =>
    (failure as { code?: unknown } | null)?.code === "key-redirect";

  const patch = (id: string, changes: ProviderChanges): Promise<boolean> => {
    if (changes.apiBase !== undefined || changes.protocol !== undefined) forgetModels(id);
    // The row shows what was asked for at once: a second click before the reload would otherwise
    // compute its next value from the state the first click has not replaced yet, and a switch
    // clicked twice quickly would send the same value twice.
    const apply = (row: ProviderRow) => (row.id === id ? { ...row, ...changes } : row);
    providersRef.current = providersRef.current.map(apply);
    setProviders((current) => current.map(apply));
    return run(id, async () => {
      const row = providersRef.current.find((item) => item.id === id);
      if (!row) return "";
      try {
        await api.saveProvider(draftOf(row, changes));
      } catch (failure) {
        // The service will not point a profile with a key at another host on its own: the question
        // is put to the person, and the same change is sent again once it is answered.
        if (isKeyRedirect(failure)) setRedirect({ id, changes, host: failure.host ?? "" });
        throw failure;
      }
      return "";
    }, isKeyRedirect);
  };

  /**
   * What is known about an id: what the provider itself says first, the public catalogue for what
   * the provider left unsaid. A field the provider did state wins, an empty level list included.
   * The output limit is the exception: only the provider's own figure is filled in, because a
   * catalogue figure saved into the entry would be sent as though this endpoint had stated it.
   * The dialog asks as the id is typed.
   */
  const lookupModel = useCallback(async (model: string, providerId: string): Promise<ModelCatalogueEntry | null> => {
    const [own, catalogue] = await Promise.all([
      listedBy(providerId),
      api.modelCatalog(model).catch((): { found: boolean; contextWindow?: number; maxOutput?: number; efforts?: string[]; inputs?: string[] } => ({ found: false })),
    ]);
    const mine = own.find((row) => row.id === model);
    const answer: ModelCatalogueEntry = {
      contextWindow: mine?.contextWindow ?? catalogue.contextWindow,
      maxOutput: mine?.maxOutput,
      catalogueMaxOutput: catalogue.maxOutput,
      efforts: mine?.efforts ?? catalogue.efforts,
      inputs: mine?.inputs ?? catalogue.inputs,
    };
    const known = answer.contextWindow !== undefined || answer.maxOutput !== undefined
      || answer.catalogueMaxOutput !== undefined || answer.efforts !== undefined || answer.inputs !== undefined;
    return known ? answer : null;
  }, [listedBy]);

  const setKey = (id: string, key: string): Promise<void> => run(id, async () => {
    await api.setProviderKey(id, key);
    forgetModels(id);
    return "";
  }).then(() => undefined);

  const clearKey = (id: string) => run(id, async () => {
    await api.clearProviderKey(id);
    forgetModels(id);
    return "";
  });

  const probe = (id: string) => run(id, async () => {
    const answer = await api.probeProvider(id);
    // Which check was made is part of the answer: reading the model list says nothing about whether
    // a message can be sent.
    if (answer.checked === "chat") {
      return answer.ok
        ? { text: t("providersProbeOkChat", { model: answer.model ?? "", status: answer.status ?? 200, ms: answer.ms }), ok: true }
        : { text: t("providersTestModelFail", { status: answer.status ? ` ${answer.status}` : "", error: answer.error || "" }), ok: false };
    }
    return answer.ok
      ? { text: t("providersProbeOkModels", { status: answer.status ?? 0, ms: answer.ms }), ok: true }
      : { text: answer.error || `HTTP ${answer.status ?? "?"}`, ok: false };
  });

  /** Lists what the provider offers. Which of them the profile gets is asked, not assumed. */
  const fetchModels = (id: string) => run(id, async () => {
    const row = providersRef.current.find((item) => item.id === id);
    if (!row) return "";
    const found = await api.providerModels(id);
    // What was just listed is what the dialog's lookups answer from now on.
    forgetModels(id);
    const known = new Set((row.models ?? []).map((model) => model.id));
    // A model the profile already has is not offered again, and nothing is taken out of it:
    // fetching never deletes something the person typed.
    const fresh = found.models.filter((info) => !known.has(info.id));
    if (!fresh.length) return t("providersModelsNoneNew", { count: found.models.length });
    setPick({ id, models: fresh, chosen: new Set() });
    return "";
  });

  /** Adds the chosen models to the profile, with what the provider said about each of them. */
  const addChosen = async (): Promise<boolean> => {
    const asked = pick;
    if (!asked) return false;
    const ok = await run(asked.id, async () => {
      const row = providersRef.current.find((item) => item.id === asked.id);
      if (!row) return "";
      const known = new Set((row.models ?? []).map((model) => model.id));
      const merged: ProviderModel[] = [...(row.models ?? [])];
      let added = 0;
      for (const info of asked.models) {
        // One that was added by hand while the list was open is left as it is.
        if (!asked.chosen.has(info.id) || known.has(info.id)) continue;
        merged.push({
          id: info.id,
          enabled: true,
          ...(info.contextWindow !== undefined ? { contextWindow: info.contextWindow } : {}),
          ...(info.maxOutput !== undefined ? { maxOutput: info.maxOutput } : {}),
          ...(info.efforts !== undefined ? { efforts: info.efforts } : {}),
          ...(info.inputs !== undefined ? { inputs: info.inputs, vision: info.inputs.includes("image") } : {}),
        });
        added += 1;
      }
      if (!added) return "";
      await api.saveProvider(draftOf(row, { models: merged }));
      return t("providersModelsAdded", { count: added });
    });
    if (ok) setPick(null);
    return ok;
  };

  const remove = (id: string, withKey: boolean) => run(id, async () => {
    await api.deleteProvider(id, withKey);
    setSelected((current) => (current === id ? null : current));
    return "";
  });

  const created = (work: () => Promise<ProviderRow>): Promise<boolean> => {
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
      if (made) {
        setSelected(made.id);
        setCatalogue(false);
        setCreating(false);
      }
      return failure === null && made !== null;
    });
    saves.current = next.catch(() => undefined);
    return next;
  };

  const createFromPreset = (preset: ProviderPresetView) => created(async () => {
    const answer = await api.saveProvider({
      name: preset.name,
      protocol: preset.protocol,
      apiBase: preset.apiBase,
      // The provider's own model list comes with the preset, so a new profile is usable at once.
      models: preset.models?.length ? preset.models : null,
      ...(preset.auth === "oauth" && preset.oauth ? { auth: "oauth" as const, oauth: preset.oauth } : {}),
    });
    return answer.provider;
  });

  const createCustom = (draft: { name: string; protocol: ProviderProtocol; apiBase: string; key: string }) =>
    created(async () => {
      const answer = await api.saveProvider({ name: draft.name, protocol: draft.protocol, apiBase: draft.apiBase });
      if (draft.key) await api.setProviderKey(answer.provider.id, draft.key);
      return answer.provider;
    });

  const exportAll = async (): Promise<boolean> => {
    try {
      const data = await api.exportProviders();
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "nexon-providers.json";
      link.click();
      URL.revokeObjectURL(url);
      return true;
    } catch (failure) {
      setError(messageOf(failure));
      return false;
    }
  };

  const importAll = async (file: File | undefined): Promise<boolean> => {
    if (!file) return false;
    let failure: unknown = null;
    try {
      await api.importProviders(JSON.parse(await file.text()));
    } catch (error) {
      failure = error;
    }
    const reloaded = await reload();
    if (reloaded) setError(failure === null ? "" : messageOf(failure));
    return failure === null && reloaded;
  };

  return (
      <Card
        title={t("cardProviders")}
        className="shrink-0"
        actions={(
          <Button
            variant={catalogue && !creating ? "secondary" : "outline"}
            size="sm"
            data-testid="provider-add"
            aria-current={catalogue && !creating ? "true" : undefined}
            onClick={() => { setCreating(false); setCatalogue(true); }}
            className="h-7 gap-1.5 px-2.5 text-caption font-normal"
          >
            <Plus className="size-icon-xs shrink-0" aria-hidden="true" />
            <span className="truncate">{t("providersAdd")}</span>
          </Button>
        )}
      >
        <div className="p-3">
        <ProviderView
          providers={rows}
          presets={presets}
          selectedId={catalogue || creating ? null : (rows.find((row) => row.id === selected)?.id ?? rows[0]?.id ?? null)}
          creating={creating}
          onStartCustom={() => setCreating(true)}
          onCancelCustom={() => setCreating(false)}
          onSelect={(id) => {
            // Nothing selected is the catalogue: the person asked for it and it stays until a
            // profile is picked or made, so a reload cannot drop them back onto a profile.
            setCreating(false);
            if (id === null) {
              setCatalogue(true);
              return;
            }
            setCatalogue(false);
            setSelected(id);
          }}
          onCreateFromPreset={createFromPreset}
          onCreateCustom={createCustom}
          onChange={patch}
          onSetKey={setKey}
          onRevealKey={(id) => api.revealProviderKey(id).then((data) => data.key)}
          onClearKey={clearKey}
          onProbe={probe}
          onTestModel={(id, model) => api.probeModel(id, model)}
          onLookupModel={lookupModel}
          onFetchModels={fetchModels}
          onMakeDefault={async (id) => {
            const reason = await Promise.resolve(change("provider", id));
            return !reason;
          }}
          onDelete={remove}
          onOAuthLogin={async (id) => (await api.providerOAuthLogin(id)).status}
          onOAuthStatus={(id) => api.providerOAuthStatus(id)}
          onOAuthCancel={async (id) => { await api.providerOAuthCancel(id); }}
          onOAuthLogout={async (id) => {
            await api.providerOAuthLogout(id);
            forgetModels(id);
            await reload();
            return true;
          }}
          onReload={async () => { await reload(); }}
          defaultId={String(settings.provider ?? "")}
          notes={notes}
          error={error && error !== broken ? error : undefined}
          broken={broken || undefined}
        />
        {redirect ? (
          <CenterMorphModal open onOpenChange={(next) => { if (!next) setRedirect(null); }}>
            <CenterMorphModalContent
              ariaLabel={t("providersKeyRedirectTitle")}
              className="w-full max-w-md border border-border bg-card p-0 shadow-elevation-high"
            >
              <div className="p-5" data-testid="provider-key-redirect">
                <h3 className="text-subtitle font-medium text-foreground">{t("providersKeyRedirectTitle")}</h3>
                <p className="mt-2 text-body text-muted-foreground">
                  {t(/^http:\/\//i.test(redirect.changes.apiBase ?? "") ? "providersKeyRedirectPlainBody" : "providersKeyRedirectBody", { host: redirect.host })}
                </p>
                <div className="mt-5 flex justify-end gap-2">
                  <Button variant="ghost" size="sm" data-testid="provider-key-redirect-cancel" onClick={() => setRedirect(null)}>
                    {t("providersCancel")}
                  </Button>
                  <ActionButton size="sm" data-testid="provider-key-redirect-confirm" onAction={async () => {
                    const asked = redirect;
                    if (!asked) return false;
                    const ok = await patch(asked.id, { ...asked.changes, confirmKeyRedirect: true });
                    if (ok) setRedirect(null);
                    return ok;
                  }}>
                    {t("providersKeyRedirectConfirm")}
                  </ActionButton>
                </div>
              </div>
            </CenterMorphModalContent>
          </CenterMorphModal>
        ) : null}
        {pick ? (
          <CenterMorphModal open onOpenChange={(next) => { if (!next) setPick(null); }}>
            <CenterMorphModalContent
              ariaLabel={t("providersPickTitle")}
              className="w-full max-w-lg border border-border bg-card p-0 shadow-elevation-high"
            >
              <div className="p-5" data-testid="provider-model-pick">
                <h3 className="text-subtitle font-medium text-foreground">{t("providersPickTitle")}</h3>
                <p className="mt-2 text-body text-muted-foreground">{t("providersPickBody", { count: pick.models.length })}</p>
                <div className="mt-3 flex items-center justify-between gap-2">
                  <Checkbox
                    checked={pick.chosen.size === pick.models.length}
                    indeterminate={pick.chosen.size > 0 && pick.chosen.size < pick.models.length}
                    onCheckedChange={(all) => setPick((current) => (current
                      ? { ...current, chosen: all ? new Set(current.models.map((info) => info.id)) : new Set() }
                      : current))}
                    label={t("providersPickAll")}
                  />
                  <span className="text-caption text-tertiary">{t("providersPickChosen", { count: pick.chosen.size })}</span>
                </div>
                <ul
                  className="mt-2 max-h-72 divide-y divide-border overflow-y-auto rounded-md border border-border"
                  data-testid="provider-model-pick-list"
                >
                  {pick.models.map((info) => (
                    <li key={info.id} className="px-3 py-2">
                      <Checkbox
                        checked={pick.chosen.has(info.id)}
                        onCheckedChange={(on) => setPick((current) => {
                          if (!current) return current;
                          const chosen = new Set(current.chosen);
                          if (on) chosen.add(info.id); else chosen.delete(info.id);
                          return { ...current, chosen };
                        })}
                        label={info.id}
                        className="w-full"
                      />
                    </li>
                  ))}
                </ul>
                <div className="mt-5 flex justify-end gap-2">
                  <Button variant="ghost" size="sm" data-testid="provider-model-pick-cancel" onClick={() => setPick(null)}>
                    {t("providersCancel")}
                  </Button>
                  <ActionButton
                    size="sm"
                    data-testid="provider-model-pick-confirm"
                    disabled={pick.chosen.size === 0}
                    onAction={addChosen}
                  >
                    {t("providersPickConfirm", { count: pick.chosen.size })}
                  </ActionButton>
                </div>
              </div>
            </CenterMorphModalContent>
          </CenterMorphModal>
        ) : null}
      </div>

      <Row label={t("providersTransfer")} hint={t("providersTransferHint")}>
        <div className="flex gap-2">
          <ActionButton variant="secondary" size="sm" onAction={exportAll}>{t("providersExport")}</ActionButton>
          <Button variant="secondary" size="sm" disabled={importing} aria-busy={importing} onClick={() => fileRef.current?.click()}>
            <span className="inline-flex items-center gap-1.5">
              {importing ? <Loader variant="spinner" size={14} label={t("providersImport")} /> : null}
              {t("providersImport")}
            </span>
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (!file) return;
              setImporting(true);
              void importAll(file).finally(() => setImporting(false));
            }}
          />
        </div>
      </Row>
    </Card>
  );
}
