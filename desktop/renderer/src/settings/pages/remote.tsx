"use client";

/**
 * Remote connections: the SSH hosts this machine can reach, saved once for every conversation.
 * A conversation picks one in its composer; removing a connection sends the sessions using it
 * back to this computer. A connection is a destination — an alias from the person's own ssh
 * configuration, or a literal host (optionally `user@host`) with its port — plus the folder
 * commands start in. Authentication is the person's ssh setup (keys/agent); no password is
 * ever asked or stored.
 */

import { useEffect, useState } from "react";
import { api } from "../../api";
import { Button } from "@/components/motion/button";
import { Alert, AlertContent, AlertDescription, AlertIcon, AlertTitle } from "@/components/motion/alert";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Card, Empty, Field, Input, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

function why(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
  const [password, setPassword] = useState("");
  const [serverName, setServerName] = useState("");
  const [probeNotes, setProbeNotes] = useState<Record<string, string>>({});
  const [probing, setProbing] = useState<Record<string, boolean>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingAuth, setEditingAuth] = useState<"key" | "password" | null>(null);
  const [folder, setFolder] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    void api.sshConnections().then((data) => { if (alive) setConnections(data.connections); }).catch((error: unknown) => { if (alive) setProblem(why(error)); });
    void api.sshHosts().then((data) => { if (alive) setHosts(data.hosts); }).catch(() => undefined);
    return () => { alive = false; };
  }, []);
  const portValue = Number.parseInt(port.trim(), 10);
  const destination = user.trim() ? `${user.trim()}@${host.trim()}` : host.trim();
  const needsPassword = auth === "password" && !(editingId !== null && editingAuth === "password");
  const ready = /^[A-Za-z0-9._-]+(@[A-Za-z0-9._-]+)?$/.test(destination)
    && Number.isInteger(portValue) && portValue >= 1 && portValue <= 65535
    && folder.trim().startsWith("/")
    && (!needsPassword || password.length > 0);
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
    setPassword("");
    setFolder(row.remoteCwd);
    setProblem(null);
  };
  const cancelEdit = () => {
    setEditingId(null);
    setEditingAuth(null);
    setAuth("key");
    setServerName("");
    setHost("");
    setUser("");
    setPort("22");
    setKeyPath("");
    setPassword("");
    setFolder("");
  };
  const add = () => {
    if (!ready || busy) return;
    setBusy(true);
    setProblem(null);
    const updatedId = editingId;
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
          password: auth === "password" && password ? password : undefined,
        })
      : api.sshConnectionCreate(destination, folder.trim(), portValue, keyPath.trim() || undefined, auth, password || undefined, serverName.trim() || undefined);
    void request
      .then((data) => { setConnections(data.connections); done(); })
      .catch((error: unknown) => setProblem(why(error)))
      .finally(() => setBusy(false));
  };
  const drop = (id: string) => {
    void api.sshConnectionDrop(id)
      .then((data) => {
        setConnections(data.connections);
        if (editingId === id) cancelEdit();
      })
      .catch((error: unknown) => setProblem(why(error)));
  };
  return (
    <Card title={t("cardSsh")}>
      <div className="flex flex-col gap-4 p-4" data-testid="ssh-card">
        <p className="text-caption text-tertiary">{t("sshHint")}</p>
        {connections.length === 0 ? <Empty>{t("sshNone")}</Empty> : connections.map((row) => (
          <Row
            key={row.id}
            label={row.name ? `${row.name} · ${row.alias}${row.port ? `:${row.port}` : ""}` : `${row.alias}${row.port ? `:${row.port}` : ""}`}
            hint={[row.remoteCwd, row.verified ? t("sshVerified") : t("sshUnverified"), probeNotes[row.id]].filter(Boolean).join(" · ")}
          >
            <div className="flex items-center gap-1">
              <Button
                size="sm"
                variant="ghost"
                data-testid={`ssh-test-${row.id}`}
                disabled={probing[row.id] === true}
                onClick={() => {
                  setProbing((current) => ({ ...current, [row.id]: true }));
                  void api.sshConnectionProbe(row.id)
                    .then((answer) => {
                      setProbeNotes((current) => ({
                        ...current,
                        [row.id]: answer.status === "ok" ? t("sshTestOk") : t("sshTestFailed", { reason: answer.detail ?? answer.status }),
                      }));
                    })
                    .catch((error: unknown) => {
                      setProbeNotes((current) => ({ ...current, [row.id]: t("sshTestFailed", { reason: why(error) }) }));
                    })
                    .finally(() => setProbing((current) => ({ ...current, [row.id]: false })));
                }}
              >
                {probing[row.id] ? t("sshTesting") : t("sshTest")}
              </Button>
              <Button size="sm" variant="ghost" data-testid={`ssh-edit-${row.id}`} onClick={() => beginEdit(row)}>{t("sshEdit")}</Button>
              <Button size="sm" variant="ghost" data-testid={`ssh-drop-${row.id}`} onClick={() => drop(row.id)}>{t("sshRemove")}</Button>
            </div>
          </Row>
        ))}
        <Field label={t("sshServerName")}>
          <Input data-testid="ssh-new-name" value={serverName} onChange={setServerName} placeholder={t("sshServerNamePlaceholder")} />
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
            <Field label={t("sshHostLabel")}>
              <Input data-testid="ssh-new-host" value={host} onChange={setHost} placeholder={t("sshHostPlaceholder")} />
            </Field>
          </div>
          <div className="w-24 shrink-0">
            <Field label={t("sshPort")}>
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
        <Field label={t("sshFolderLabel")} hint={t("sshAuthHint")}>
          <Input data-testid="ssh-new-folder" value={folder} onChange={setFolder} placeholder="/srv/app" />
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
          <Button size="sm" data-testid="ssh-add" disabled={!ready || busy} onClick={add}>
            {editingId ? t("sshSaveEdit") : t("sshAdd")}
          </Button>
          {editingId ? (
            <Button size="sm" variant="ghost" data-testid="ssh-cancel-edit" onClick={cancelEdit}>{t("sshCancelEdit")}</Button>
          ) : null}
        </div>
      </div>
    </Card>
  );
}
