"use client";

/**
 * Remote connections: the SSH hosts this machine can reach, saved once for every conversation.
 * A conversation picks its default in the composer and can bind more hosts there; removing a
 * connection sends the sessions using it back to this computer. A connection is a destination —
 * an alias from the person's own ssh configuration, or a literal host (optionally `user@host`)
 * with its port — plus the folder commands start in. Authentication is the person's ssh setup
 * (keys/agent) or a password kept in the credential vault.
 */

import { useEffect, useState } from "react";
import { api } from "../../api";
import { Button } from "@/components/motion/button";
import { Alert, AlertContent, AlertDescription, AlertIcon, AlertTitle } from "@/components/motion/alert";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Card, ActionButton, ConfirmButton, Empty, Field, Input, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

function why(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function splitTags(value: string): string[] {
  return [...new Set(value.split(/[,，;；]/).map((tag) => tag.trim()).filter(Boolean))].slice(0, 10);
}

export function RemotePage() {
  const { t } = useSettingsStrings();
  const [connections, setConnections] = useState<Awaited<ReturnType<typeof api.sshConnections>>["connections"]>([]);
  const [hosts, setHosts] = useState<Awaited<ReturnType<typeof api.sshHosts>>["hosts"]>([]);
  const [host, setHost] = useState("");
  const [user, setUser] = useState("");
  const [port, setPort] = useState("22");
  const [keyPath, setKeyPath] = useState("");
  const [auth, setAuth] = useState<"key" | "password">("key");
  const [shell, setShell] = useState<"posix" | "cmd" | "powershell">("posix");
  const [password, setPassword] = useState("");
  const [serverName, setServerName] = useState("");
  const [groupValue, setGroupValue] = useState("");
  const [tagsValue, setTagsValue] = useState("");
  const [noteValue, setNoteValue] = useState("");
  const [query, setQuery] = useState("");
  const [probeNotes, setProbeNotes] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingAuth, setEditingAuth] = useState<"key" | "password" | null>(null);
  const [folder, setFolder] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [armedDrop, setArmedDrop] = useState<string | null>(null);
  const [runFor, setRunFor] = useState<string | null>(null);
  const [runCommand, setRunCommand] = useState("");
  const [runOutput, setRunOutput] = useState<Record<string, string>>({});
  const [running, setRunning] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void api.sshConnections().then((data) => { if (alive) setConnections(data.connections); }).catch((error: unknown) => { if (alive) setProblem(why(error)); });
    void api.sshHosts().then((data) => { if (alive) setHosts(data.hosts); }).catch(() => undefined);
    return () => { alive = false; };
  }, []);
  const portValue = Number.parseInt(port.trim(), 10);
  const destination = user.trim() ? `${user.trim()}@${host.trim()}` : host.trim();
  const destinationOk = /^[A-Za-z0-9._-]+(@[A-Za-z0-9._-]+)?$/.test(destination);
  const portOk = Number.isInteger(portValue) && portValue >= 1 && portValue <= 65535;
  const needsPassword = auth === "password" && !(editingId !== null && editingAuth === "password");
  const folderOk = shell === "posix"
    ? folder.trim().startsWith("/")
    : /^[A-Za-z]:[\\/]/.test(folder.trim());
  const ready = destinationOk && portOk && folderOk && (!needsPassword || password.length > 0);
  const beginEdit = (row: Awaited<ReturnType<typeof api.sshConnections>>["connections"][number]) => {
    setEditingId(row.id);
    setEditingAuth(row.auth ?? "key");
    setServerName(row.name ?? "");
    const at = row.alias.lastIndexOf("@");
    if (at >= 0) {
      setUser(row.alias.slice(0, at));
      setHost(row.alias.slice(at + 1));
    } else {
      setUser("");
      setHost(row.alias);
    }
    setPort(String(row.port ?? 22));
    setKeyPath(row.privateKeyPath ?? "");
    setAuth(row.auth ?? "key");
    setShell(row.shell ?? "posix");
    setGroupValue(row.group ?? "");
    setTagsValue((row.tags ?? []).join(", "));
    setNoteValue(row.note ?? "");
    setPassword("");
    setFolder(row.remoteCwd);
    setProblem(null);
    setArmedDrop(null);
  };
  const cancelEdit = () => {
    setEditingId(null);
    setEditingAuth(null);
    setAuth("key");
    setShell("posix");
    setServerName("");
    setHost("");
    setUser("");
    setPort("22");
    setKeyPath("");
    setPassword("");
    setFolder("");
    setGroupValue("");
    setTagsValue("");
    setNoteValue("");
  };
  const add = async (): Promise<boolean> => {
    if (!ready || busy) return false;
    setBusy(true);
    setProblem(null);
    const updatedId = editingId;
    const meta = { group: groupValue.trim(), tags: splitTags(tagsValue), note: noteValue.trim() };
    const done = () => {
      if (updatedId) {
        setProbeNotes((current) => {
          if (!(updatedId in current)) return current;
          const next = { ...current };
          delete next[updatedId];
          return next;
        });
      }
      cancelEdit();
    };
    const request = editingId
      ? api.sshConnectionUpdate(editingId, {
          name: serverName.trim(),
          alias: destination,
          remoteCwd: folder.trim(),
          port: portValue,
          identityFile: auth === "key" ? keyPath.trim() : "",
          auth,
          shell,
          group: meta.group,
          tags: meta.tags,
          note: meta.note,
          password: auth === "password" && password ? password : undefined,
        })
      : api.sshConnectionCreate(destination, folder.trim(), portValue, keyPath.trim() || undefined, auth, password || undefined, serverName.trim() || undefined, shell, meta);
    try {
      const data = await request;
      setConnections(data.connections);
      done();
      return true;
    } catch (error: unknown) {
      setProblem(why(error));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const drop = async (id: string): Promise<boolean> => {
    try {
      const data = await api.sshConnectionDrop(id);
      setConnections(data.connections);
      setArmedDrop(null);
      if (editingId === id) cancelEdit();
      if (runFor === id) setRunFor(null);
      setRunOutput((current) => {
        if (!(id in current)) return current;
        const next = { ...current };
        delete next[id];
        return next;
      });
      return true;
    } catch (error: unknown) {
      setProblem(why(error));
      return false;
    }
  };
  const runConsole = async (id: string): Promise<boolean> => {
    const command = runCommand.trim();
    if (!command || running) return false;
    setRunning(id);
    setRunOutput((current) => ({ ...current, [id]: "" }));
    try {
      const answer = await api.sshConnectionRun(id, command);
      const body = [answer.stdout, answer.stderr].filter((part) => part.trim()).join("\n").trim();
      const footer = answer.outcome !== "completed"
        ? `[${answer.outcome}${answer.detail ? `: ${answer.detail}` : ""}]`
        : `[exit ${answer.exitCode ?? "?"} · ${answer.durationMs ?? 0}ms]`;
      setRunOutput((current) => ({ ...current, [id]: `${body ? `${body}\n` : ""}${footer}` }));
      return answer.outcome === "completed";
    } catch (error: unknown) {
      setRunOutput((current) => ({ ...current, [id]: t("sshTestFailed", { reason: why(error) }) }));
      return false;
    } finally {
      setRunning(null);
    }
  };
  const probeResult = (row: (typeof connections)[number]): { ok: boolean; text: string } | null => {
    if (probeNotes[row.id]) return probeNotes[row.id]!;
    if (!row.lastTest) return null;
    return row.lastTest.status === "ok"
      ? { ok: true, text: t("sshTestOk") }
      : { ok: false, text: t("sshTestFailed", { reason: row.lastTest.detail ?? row.lastTest.status }) };
  };
  const needle = query.trim().toLowerCase();
  const visible = connections.filter((row) => {
    if (!needle) return true;
    return [row.name, row.alias, row.remoteCwd, row.group, row.note, ...(row.tags ?? [])]
      .some((value) => String(value ?? "").toLowerCase().includes(needle));
  });
  const groups = new Map<string, typeof visible>();
  for (const row of visible) {
    const key = row.group?.trim() || t("sshUngrouped");
    const rows = groups.get(key) ?? [];
    rows.push(row);
    groups.set(key, rows);
  }
  return (
    <Card title={t("cardSsh")}>
      <div className="flex flex-col gap-4 p-4" data-testid="ssh-card">
        <p className="text-caption text-tertiary">{t("sshHint")}</p>
        {connections.length > 0 ? (
          <Input data-testid="ssh-search" value={query} onChange={setQuery} placeholder={t("sshSearchPlaceholder")} />
        ) : null}
        {connections.length === 0 ? <Empty>{t("sshNone")}</Empty> : visible.length === 0 ? <Empty>{t("sshNone")}</Empty> : [...groups.entries()].map(([groupName, rows]) => (
          <div key={groupName} className="flex flex-col gap-2" data-testid="ssh-group">
            <p className="text-caption font-medium text-tertiary" data-testid="ssh-group-heading">{groupName}</p>
            {rows.map((row) => {
              const result = probeResult(row);
              const hints = [
                ...(row.tags ?? []),
                row.note,
                row.remoteCwd,
                row.verified ? t("sshVerified") : t("sshUnverified"),
              ].filter(Boolean);
              return (
                <div key={row.id} className="flex flex-col gap-2">
                  <Row
                    label={row.name ? `${row.name} · ${row.alias}${row.port ? `:${row.port}` : ""}` : `${row.alias}${row.port ? `:${row.port}` : ""}`}
                    hint={(
                      <>
                        {hints.join(" · ")}
                        {result ? (
                          <>
                            {hints.length > 0 ? " · " : ""}
                            <span
                              data-testid={`ssh-probe-result-${row.id}`}
                              data-probe-ok={result.ok ? "true" : "false"}
                              className={result.ok ? "font-medium text-pen-green" : "text-pen-pink"}
                            >
                              {result.text}
                            </span>
                          </>
                        ) : null}
                      </>
                    )}
                  >
                    <div className="flex items-center gap-1">
                      <ActionButton
                        size="sm"
                        variant="ghost"
                        data-testid={`ssh-test-${row.id}`}
                        loadingText={t("sshTesting")}
                        onAction={async () => {
                          try {
                            const answer = await api.sshConnectionProbe(row.id);
                            // The connection was changed while the probe ran: its result is for the old
                            // host, so it is not shown against the new one.
                            if (answer.stale || !answer.connection) return false;
                            setProbeNotes((current) => ({
                              ...current,
                              [row.id]: answer.status === "ok"
                                ? { ok: true, text: t("sshTestOk") }
                                : { ok: false, text: t("sshTestFailed", { reason: answer.detail ?? answer.status ?? "failed" }) },
                            }));
                            setConnections((current) => current.map((entry) => (entry.id === row.id ? answer.connection! : entry)));
                            return answer.status === "ok";
                          } catch (error: unknown) {
                            setProbeNotes((current) => ({
                              ...current,
                              [row.id]: { ok: false, text: t("sshTestFailed", { reason: why(error) }) },
                            }));
                            return false;
                          }
                        }}
                      >
                        {t("sshTest")}
                      </ActionButton>
                      <Button
                        size="sm"
                        variant="ghost"
                        data-testid={`ssh-console-open-${row.id}`}
                        onClick={() => {
                          setRunFor(runFor === row.id ? null : row.id);
                          setRunCommand("");
                          setProblem(null);
                        }}
                      >
                        {t("sshConsole")}
                      </Button>
                      <Button size="sm" variant="ghost" data-testid={`ssh-edit-${row.id}`} onClick={() => beginEdit(row)}>{t("sshEdit")}</Button>
                      <ConfirmButton
                        armed={armedDrop === row.id}
                        label={t("sshRemove")}
                        confirmLabel={t("sshDropConfirm")}
                        testId={`ssh-drop-${row.id}`}
                        confirmTestId={`ssh-drop-confirm-${row.id}`}
                        onArm={() => setArmedDrop(row.id)}
                        onDisarm={() => setArmedDrop((current) => (current === row.id ? null : current))}
                        onConfirm={() => drop(row.id)}
                      />
                    </div>
                  </Row>
                  {runFor === row.id ? (
                    <div className="rounded-lg border border-border bg-muted/20 p-3" data-testid={`ssh-console-${row.id}`}>
                      <p className="mb-2 text-caption text-tertiary">{t("sshConsoleHint")}</p>
                      <div className="flex items-center gap-2">
                        <div className="min-w-0 flex-1">
                          <Input
                            data-testid={`ssh-console-input-${row.id}`}
                            value={runCommand}
                            onChange={setRunCommand}
                            placeholder={t("sshConsole")}
                          />
                        </div>
                        <ActionButton
                          size="sm"
                          data-testid={`ssh-console-run-${row.id}`}
                          disabled={!runCommand.trim() || running === row.id}
                          loadingText={t("sshConsoleRunning")}
                          onAction={() => runConsole(row.id)}
                        >
                          {t("sshConsoleRun")}
                        </ActionButton>
                        <Button
                          size="sm"
                          variant="ghost"
                          data-testid={`ssh-console-close-${row.id}`}
                          onClick={() => setRunFor(null)}
                        >
                          {t("sshConsoleClose")}
                        </Button>
                      </div>
                      {runOutput[row.id] ? (
                        <pre
                          data-testid={`ssh-console-output-${row.id}`}
                          aria-label={t("sshConsoleOutput")}
                          className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-background p-2 font-mono text-caption text-foreground"
                        >
                          {runOutput[row.id]}
                        </pre>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ))}
        <Field label={t("sshServerName")}>
          <Input data-testid="ssh-new-name" value={serverName} onChange={setServerName} placeholder={t("sshServerNamePlaceholder")} />
        </Field>
        <div className="flex items-end gap-3">
          <div className="min-w-0 flex-1">
            <Field label={t("sshGroup")}>
              <Input data-testid="ssh-new-group" value={groupValue} onChange={setGroupValue} placeholder={t("sshGroupPlaceholder")} />
            </Field>
          </div>
          <div className="min-w-0 flex-1">
            <Field label={t("sshTags")}>
              <Input data-testid="ssh-new-tags" value={tagsValue} onChange={setTagsValue} placeholder={t("sshTagsPlaceholder")} />
            </Field>
          </div>
        </div>
        <Field label={t("sshNote")}>
          <Input data-testid="ssh-new-note" value={noteValue} onChange={setNoteValue} placeholder={t("sshNotePlaceholder")} />
        </Field>
        {hosts.length > 0 ? (
          <Field label={t("sshAlias")}>
            <Select value={host} onValueChange={setHost}>
              <SelectTrigger compact className="w-full" data-testid="ssh-new-alias" aria-label={t("sshAlias")}><SelectValue placeholder={t("sshHostPlaceholder")} /></SelectTrigger>
              <SelectContent>
                {hosts.map((row) => (
                  <SelectItem key={row.alias} value={row.alias} label={row.alias}>{row.alias}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        ) : null}
        <div className="flex items-end gap-3">
          <div className="min-w-0 flex-1">
            <Field
              label={t("sshHostLabel")}
              hint={host.trim() !== "" && !destinationOk
                ? <span className="text-pen-pink" data-testid="ssh-field-error-host">{t("sshErrHost")}</span>
                : undefined}
            >
              <Input data-testid="ssh-new-host" value={host} onChange={setHost} placeholder={t("sshHostPlaceholder")} />
            </Field>
          </div>
          <div className="w-24 shrink-0">
            <Field
              label={t("sshPort")}
              hint={port.trim() !== "" && !portOk
                ? <span className="text-pen-pink" data-testid="ssh-field-error-port">{t("sshErrPort")}</span>
                : undefined}
            >
              <Input data-testid="ssh-new-port" value={port} onChange={setPort} placeholder="22" />
            </Field>
          </div>
        </div>
        <Field label={t("sshUser")}>
          <Input data-testid="ssh-new-user" value={user} onChange={setUser} placeholder={t("sshUserPlaceholder")} />
        </Field>
        <Field label={t("sshAuth")}>
          <div className="flex gap-1" role="group" aria-label={t("sshAuth")}>
            {(["key", "password"] as const).map((mode) => (
              <Button
                key={mode}
                size="sm"
                variant={auth === mode ? "primary" : "outline"}
                data-testid={`ssh-auth-${mode}`}
                aria-pressed={auth === mode}
                onClick={() => setAuth(mode)}
                className="h-7 rounded-md px-3 text-caption"
              >
                {mode === "key" ? t("sshAuthKey") : t("sshAuthPassword")}
              </Button>
            ))}
          </div>
        </Field>
        {auth === "key" ? (
          <Field label={t("sshKeyPath")}>
            <div className="flex gap-2">
              <div className="min-w-0 flex-1">
                <Input data-testid="ssh-new-key" value={keyPath} onChange={setKeyPath} placeholder={t("sshKeyPlaceholder")} />
              </div>
              <Button
                size="sm"
                variant="outline"
                data-testid="ssh-pick-key"
                onClick={() => {
                  const bridge = (window as { nexonDesktop?: { pickFile?: () => Promise<string | null> } }).nexonDesktop;
                  void bridge?.pickFile?.()
                    .then((picked) => { if (picked) setKeyPath(picked); })
                    .catch(() => undefined);
                }}
              >
                {t("sshPickKey")}
              </Button>
            </div>
          </Field>
        ) : (
          <Field label={t("sshPassword")}>
            <Input data-testid="ssh-new-password" type="password" value={password} onChange={setPassword} placeholder={t("sshPasswordPlaceholder")} />
          </Field>
        )}
        <Field label={t("sshShell")}>
          <div className="flex gap-1" role="group" aria-label={t("sshShell")}>
            {(["posix", "cmd", "powershell"] as const).map((mode) => (
              <Button
                key={mode}
                size="sm"
                variant={shell === mode ? "primary" : "outline"}
                data-testid={`ssh-shell-${mode}`}
                aria-pressed={shell === mode}
                onClick={() => setShell(mode)}
                className="h-7 rounded-md px-3 text-caption"
              >
                {mode === "posix" ? t("sshShellPosix") : mode === "cmd" ? t("sshShellCmd") : t("sshShellPowershell")}
              </Button>
            ))}
          </div>
        </Field>
        <Field
          label={t("sshFolderLabel")}
          hint={folder.trim() !== "" && !folderOk
            ? <span className="text-pen-pink" data-testid="ssh-field-error-folder">{t("sshErrFolder")}</span>
            : t("sshAuthHint")}
        >
          <Input data-testid="ssh-new-folder" value={folder} onChange={setFolder} placeholder={shell === "posix" ? "/srv/app" : "C:\\srv\\app"} />
        </Field>
        {problem ? (
          <Alert data-testid="ssh-failure" variant="destructive">
            <AlertIcon />
            <AlertContent>
              <AlertTitle>{t("cardSsh")}</AlertTitle>
              <AlertDescription>{problem}</AlertDescription>
            </AlertContent>
          </Alert>
        ) : null}
        <div className="flex items-center gap-2">
          <ActionButton size="sm" data-testid="ssh-add" disabled={!ready || busy} onAction={add}>
            {editingId ? t("sshSaveEdit") : t("sshAdd")}
          </ActionButton>
          {editingId ? (
            <Button size="sm" variant="ghost" data-testid="ssh-cancel-edit" onClick={cancelEdit}>{t("sshCancelEdit")}</Button>
          ) : null}
        </div>
      </div>
    </Card>
  );
}
