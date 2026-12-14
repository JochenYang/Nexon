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
  const ready = /^[A-Za-z0-9._-]+(@[A-Za-z0-9._-]+)?$/.test(destination)
    && Number.isInteger(portValue) && portValue >= 1 && portValue <= 65535
    && folder.trim().startsWith("/");
  const add = () => {
    if (!ready || busy) return;
    setBusy(true);
    setProblem(null);
    void api.sshConnectionCreate(destination, folder.trim(), portValue, keyPath.trim() || undefined)
      .then((data) => { setConnections(data.connections); setFolder(""); })
      .catch((error: unknown) => setProblem(why(error)))
      .finally(() => setBusy(false));
  };
  const drop = (id: string) => {
    void api.sshConnectionDrop(id)
      .then((data) => setConnections(data.connections))
      .catch((error: unknown) => setProblem(why(error)));
  };
  return (
    <Card title={t("cardSsh")}>
      <div className="flex flex-col gap-4 p-4" data-testid="ssh-card">
        <p className="text-caption text-tertiary">{t("sshHint")}</p>
        {connections.length === 0 ? <Empty>{t("sshNone")}</Empty> : connections.map((row) => (
          <Row key={row.id} label={`${row.alias}${row.port ? `:${row.port}` : ""} · ${row.remoteCwd}`} hint={row.verified ? t("sshVerified") : t("sshUnverified")}>
            <Button size="sm" variant="ghost" data-testid={`ssh-drop-${row.id}`} onClick={() => drop(row.id)}>{t("sshRemove")}</Button>
          </Row>
        ))}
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
        <Field label={t("sshKeyPath")}>
          <Input data-testid="ssh-new-key" value={keyPath} onChange={setKeyPath} placeholder={t("sshKeyPlaceholder")} />
        </Field>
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
        <div>
          <Button size="sm" data-testid="ssh-add" disabled={!ready || busy} onClick={add}>{t("sshAdd")}</Button>
        </div>
      </div>
    </Card>
  );
}
