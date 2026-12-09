"use client";

/** Terminal: the shell Nexon starts, and how its prompt looks. */

import { useEffect, useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/motion/select";
import { Switch } from "@/components/motion/switch";
import { api } from "../../api";
import type { ChoicePageProps } from "./general";
import { Card, Empty, Row } from "../shared";
import { useSettingsStrings } from "../use-settings-strings";

interface ShellOption {
  id: string;
  label: string;
  kind: string;
}

/** The shells this machine has, asked for once while the page is open, with the one the service starts when nothing is chosen. */
function useShells(): { shells: ShellOption[]; fallback: string } {
  const [state, setState] = useState<{ shells: ShellOption[]; fallback: string }>({ shells: [], fallback: "" });
  useEffect(() => {
    let alive = true;
    api.terminalShells().then(
      (data) => { if (alive) setState({ shells: data.shells, fallback: data.default }); },
      // A failure only costs the names: the default is still offered, by what the service calls it.
      () => { if (alive) setState({ shells: [], fallback: "" }); },
    );
    return () => { alive = false; };
  }, []);
  return state;
}

export function TerminalPage({ settings, change }: ChoicePageProps) {
  const { t } = useSettingsStrings();
  const { shells, fallback } = useShells();
  // With nothing chosen the service starts the machine's first shell, so that is what the picker
  // shows: a person opening the page sees which shell a new terminal will run, not an empty field.
  // The choice itself stays unset until it is made, so the first shell stays the default if the
  // machine's shells change.
  const chosen = typeof settings.terminal_shell === "string" && settings.terminal_shell !== "" ? settings.terminal_shell : fallback;

  return (
    <>
      <Card title={t("cardTerminalShell")}>
        <Row label={t("terminalShell")} hint={t("terminalShellHint")}>
          <Select
            value={chosen}
            onValueChange={(value) => change("terminal_shell", value)}
          >
            <SelectTrigger compact className="w-56" aria-label={t("terminalShell")} data-testid="terminal-shell"><SelectValue /></SelectTrigger>
            <SelectContent>
              {shells.map((option) => (
                <SelectItem key={option.id} value={option.id}>{option.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Row>
        {shells.length === 0 ? (
          <Empty>{t("terminalShellUnknown")}</Empty>
        ) : null}
      </Card>
      <Card title={t("cardTerminalPrompt")}>
        <Row label={t("terminalPrompt")} hint={t("terminalPromptHint")}>
          {/* The library's switch takes no test id; it is found by its accessible name, as the other
              settings rows' switches are. */}
          <Switch
            checked={settings.terminal_prompt !== false}
            ariaLabel={t("terminalPrompt")}
            onCheckedChange={(on) => change("terminal_prompt", on)}
          />
        </Row>
      </Card>
    </>
  );
}
