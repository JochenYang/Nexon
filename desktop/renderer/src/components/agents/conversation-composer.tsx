"use client";

// The composer owns the live draft while the person types: the field, the panels that open from it
// and the text they read all live here, so each keystroke redraws only this component. The page
// keeps a live ref for sends, predictions and lifecycle actions and is not redrawn per character.

import {
  Children,
  forwardRef,
  isValidElement,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { api, type SavedTeamView, type TeamsPayload } from "@/api";
import { AddContextPanel, type AddContextSkill } from "@/components/add-context-panel";
import { MentionPanel } from "@/components/mention-panel";
import { SlashKindIcon, SlashPanel, slashMatches, type SlashPanelSubagent } from "@/components/slash-panel";
import { TeamTemplatePanel } from "@/components/teams/team-template-panel";
import { PromptInput } from "./prompt-input";
import { useI18n } from "@/i18n";
import { deriveMentionFolders, findMentionMatch, insertMentionToken } from "@/lib/mentions";
import { builtinCompactActive, insertPickerToken } from "@/lib/composer-input";
import { cn } from "@/lib/utils";

export interface SlashCommand {
  value: string;
  label: string;
  description?: string;
  argumentHint?: string;
  expandable?: boolean;
  source?: string;
}

export function commandItems(rows: ReadonlyArray<{
  name: string; description?: string; argumentHint?: string; expandable?: boolean; source?: string;
}>): SlashCommand[] {
  return rows.map((row) => ({
    value: row.name, label: row.name, description: row.description || row.argumentHint || "",
    ...(row.argumentHint ? { argumentHint: row.argumentHint } : {}),
    ...(row.expandable ? { expandable: row.expandable } : {}), source: row.source,
  }));
}

const BUILTIN_COMMAND_DESC: Record<string, string> = {
  browser: "cmdBrowserDesc",
  team: "cmdTeamDesc",
  computer: "cmdComputerDesc",
  goal: "cmdGoalDesc",
  compact: "cmdCompactDesc",
  init: "cmdInitDesc",
};

export interface ComposerHandle {
  /** Replaces the draft from outside, optionally placing the caret (position counts the full draft). */
  setDraft: (next: string, caret?: number) => void;
  /** Clears the draft only when it still holds what was sent. */
  clearIfClean: (clean: string) => void;
  /** Restores words after a failed send only when nothing new was typed since. */
  restoreIfEmpty: (text: string) => void;
  /** Replaces the draft from a function of its live value. */
  updateDraft: (update: (current: string) => string) => void;
}

/**
 * Named slot for the composer's toolbar row. It is written among the composer's children by the
 * page, and the composer lifts it into the input's leadingAction so the row keeps the page's own
 * props and callbacks without being redrawn by the composer's local state.
 */
export function ComposerToolbar({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

export interface ConversationComposerProps {
  sessionId: string | null;
  running: boolean;
  working: boolean;
  placeholder?: string;
  runningMode: "steer" | "queue";
  onSubmit: (value: string, mode?: "steer" | "queue") => void;
  onStop: () => void;
  /** Every draft edit, for the page's live ref and empty/non-empty flag. */
  onDraftChange: (text: string) => void;
  prediction: string;
  onPredictionAccept: () => void;
  skills: AddContextSkill[];
  commands: SlashCommand[];
  subagents: SlashPanelSubagent[];
  teamsPayload: TeamsPayload | null;
  mentionCwd: string;
  addOpen: boolean;
  pickerOpen: boolean;
  onCloseAdd: () => void;
  onClosePicker: () => void;
  onAttach: () => void;
  onSlashOpenChange: (open: boolean) => void;
  onMentionOpenChange: (open: boolean) => void;
  onPaste?: (event: ClipboardEvent<HTMLDivElement>) => void;
  children?: ReactNode;
}

export const ConversationComposer = forwardRef<ComposerHandle, ConversationComposerProps>(
  function ConversationComposer({
    sessionId,
    running,
    working,
    placeholder,
    runningMode,
    onSubmit,
    onStop,
    onDraftChange,
    prediction,
    onPredictionAccept,
    skills,
    commands,
    subagents,
    teamsPayload,
    mentionCwd,
    addOpen,
    pickerOpen,
    onCloseAdd,
    onClosePicker,
    onAttach,
    onSlashOpenChange,
    onMentionOpenChange,
    onPaste,
    children,
  }, ref) {
    const { t } = useI18n();
    const childNodes = Children.toArray(children);
    const toolbarSlot = childNodes.find((child) => isValidElement(child) && child.type === ComposerToolbar);
    const leadingAction = isValidElement(toolbarSlot)
      ? (toolbarSlot.props as { children?: ReactNode }).children
      : undefined;
    const statusRows = childNodes.filter((child) => child !== toolbarSlot);
    const [draft, setDraft] = useState("");
    const draftRef = useRef("");
    const [draftCaret, setDraftCaret] = useState(0);
    const [selectionRequest, setSelectionRequest] = useState<{ start: number; end: number; nonce: number } | null>(null);
    const selectionNonce = useRef(0);

    const applyDraft = useCallback((next: string) => {
      draftRef.current = next;
      setDraft(next);
      onDraftChange(next);
    }, [onDraftChange]);

    /** Length of the leading chip prefix a draft shows as a chip (0 when it has none). */
    const chipPrefixLengthOf = useCallback((text: string): number => {
      const skill = /^\$([A-Za-z0-9._-]+) /.exec(text);
      if (skill && skills.some((entry) => entry.name === skill[1])) return skill[0].length;
      const subagent = /^@agent:([A-Za-z0-9-]+) /.exec(text);
      if (subagent && subagents.some((entry) => entry.name === subagent[1])) return subagent[0].length;
      const command = /^\/([A-Za-z0-9._-]+) /.exec(text);
      if (command && (command[1] === "worktree" || command[1] === "handoff" || commands.some((entry) => entry.value === command[1]))) return command[0].length;
      return 0;
    }, [skills, subagents, commands]);

    const placeDraft = useCallback((next: string, caret: number) => {
      applyDraft(next);
      // The caret state counts the displayed text, which leaves out a leading chip's prefix.
      setDraftCaret(Math.max(0, caret - chipPrefixLengthOf(next)));
      selectionNonce.current += 1;
      setSelectionRequest({ start: caret, end: caret, nonce: selectionNonce.current });
    }, [applyDraft, chipPrefixLengthOf]);

    useImperativeHandle(ref, () => ({
      setDraft: (next, caret) => {
        if (caret === undefined) {
          applyDraft(next);
          return;
        }
        placeDraft(next, caret);
      },
      clearIfClean: (clean) => {
        if (draftRef.current.trim() === clean) applyDraft("");
      },
      restoreIfEmpty: (text) => {
        if (draftRef.current.trim() === "") applyDraft(text);
      },
      updateDraft: (update) => applyDraft(update(draftRef.current)),
    }), [applyDraft, placeDraft]);

    // Derived panels ---------------------------------------------------------
    const fullDraftCaret = useMemo(() => {
      // The caret is reported in the displayed text, which leaves out a leading chip's prefix. The
      // head is a chip only when it names a known skill, sub-agent or command (same test as below).
      const chipPrefixLength = chipPrefixLengthOf(draft);
      return Math.max(0, Math.min(draft.length, draftCaret + chipPrefixLength));
    }, [draft, draftCaret, chipPrefixLengthOf]);
    const slashMatch = useMemo(() => {
      const before = draft.slice(0, fullDraftCaret);
      const found = /(?:^|\s)\/([\p{L}\p{N}._-]*)$/u.exec(before);
      if (!found) return null;
      return { query: found[1] ?? "", start: found.index + found[0].indexOf("/"), end: fullDraftCaret };
    }, [draft, fullDraftCaret]);
    const slashQuery = slashMatch ? slashMatch.query : null;
    // Keyed by where the token starts, like the mention panel: after a pick that leaves the caret
    // right before a newline the token still ends at the caret, and the panel must stay closed for
    // that token instead of reopening and catching the next Enter.
    const slashKey = slashMatch ? String(slashMatch.start) : null;
    const [slashDismissed, setSlashDismissed] = useState<string | null>(null);
    useEffect(() => {
      if (slashKey === null || (slashDismissed !== null && slashDismissed !== slashKey)) {
        setSlashDismissed(null);
      }
    }, [slashKey, slashDismissed]);
    const slashOpen = slashMatch !== null && slashKey !== slashDismissed;
    const composerPanelRef = useRef<HTMLDivElement>(null);
    const [panelRoom, setPanelRoom] = useState<number | null>(null);
    // `@` mentions never open alongside the `/` panel so only one autocomplete owns the keyboard.
    const mentionMatch = useMemo(
      () => (slashMatch ? null : findMentionMatch(draft, fullDraftCaret)),
      [draft, fullDraftCaret, slashMatch],
    );
    // Keyed by where the token starts, not by what has been typed since: Escape has to keep the panel
    // closed for the rest of this token, and one more character is still the same token.
    const mentionKey = mentionMatch ? String(mentionMatch.start) : null;
    const [mentionDismissed, setMentionDismissed] = useState<string | null>(null);
    useEffect(() => {
      if (mentionKey === null || (mentionDismissed !== null && mentionDismissed !== mentionKey)) {
        setMentionDismissed(null);
      }
    }, [mentionKey, mentionDismissed]);
    const mentionQuery = mentionMatch ? mentionMatch.query : null;
    const mentionOpen = mentionMatch !== null && mentionKey !== mentionDismissed;
    const [mentionFiles, setMentionFiles] = useState<string[]>([]);
    const [mentionLoading, setMentionLoading] = useState(false);
    const [mentionError, setMentionError] = useState<string | null>(null);
    const [mentionNote, setMentionNote] = useState<string | null>(null);
    const [mentionActive, setMentionActive] = useState(0);
    useEffect(() => { setMentionFiles([]); setMentionNote(null); setMentionError(null); }, [mentionCwd]);
    useEffect(() => { setMentionActive(0); }, [mentionQuery, mentionOpen]);
    const mentionFolders = useMemo(
      () => deriveMentionFolders(mentionFiles, mentionQuery ?? "", 8),
      [mentionFiles, mentionQuery],
    );
    const mentionSubagents = useMemo(() => {
      const raw = (mentionQuery ?? "").trim();
      const needle = raw.startsWith("agent:") ? raw.slice("agent:".length) : raw;
      return subagents.filter((row) => slashMatches(needle, row.name, row.description));
    }, [subagents, mentionQuery]);
    const localizedCommands = useMemo(() => {
      const base = commands.map((row) => ({
        ...row,
        description: row.source === "builtin" && BUILTIN_COMMAND_DESC[row.value]
          ? t(BUILTIN_COMMAND_DESC[row.value])
          : (row.description ?? ""),
      }));
      if (!base.some((row) => row.value === "worktree")) {
        base.push({
          value: "worktree",
          label: t("composerWorktree"),
          description: t("composerWorktreeHint"),
          source: "builtin",
        });
      }
      if (!base.some((row) => row.value === "handoff")) {
        base.push({
          value: "handoff",
          label: t("composerHandoff"),
          description: t("composerHandoffHint"),
          source: "builtin",
        });
      }
      return base;
    }, [commands, t]);
    const slashCommands = useMemo(
      () => localizedCommands.filter((row) => slashMatches(slashQuery ?? "", row.value, row.description ?? "", row.label)),
      [localizedCommands, slashQuery],
    );
    // A prompt that starts with an expandable template command shows what the service will send
    // before it is sent: `$1`, `${N:-default}` and quoted arguments resolved the same way.
    const [commandPreview, setCommandPreview] = useState<{ name: string; text: string; error?: string } | null>(null);
    useEffect(() => {
      const match = /^\/([A-Za-z0-9._-]+)[ \t]+([^\n]*)$/.exec(draft.trim());
      // The built-in `/compact` is a page action (it compacts directly) and never expands into a
      // sent prompt; a same-name user, project or plugin command still previews like any other.
      const builtinCompact = builtinCompactActive(commands);
      const command = match
        ? commands.find((row) => row.value === match[1] && row.expandable && !(row.value === "compact" && builtinCompact))
        : null;
      if (!match || !command) {
        setCommandPreview(null);
        return;
      }
      let alive = true;
      const timer = window.setTimeout(() => {
        void api.commandPreview(match[1]!, match[2]!, mentionCwd || undefined)
          .then((data) => {
            if (!alive) return;
            const text = data.text.trim();
            setCommandPreview(text || data.error
              ? { name: match[1]!, text, ...(data.error ? { error: data.error } : {}) }
              : null);
          })
          .catch(() => { if (alive) setCommandPreview(null); });
      }, 180);
      return () => {
        alive = false;
        window.clearTimeout(timer);
      };
    }, [draft, commands, mentionCwd]);
    const slashSkills = useMemo(
      () => skills.filter((row) => slashMatches(slashQuery ?? "", row.name, row.description)),
      [skills, slashQuery],
    );
    const slashSubagents = useMemo(
      () => subagents.filter((row) => slashMatches(slashQuery ?? "", row.name, row.description)),
      [subagents, slashQuery],
    );
    const [slashActive, setSlashActive] = useState(0);
    useEffect(() => { setSlashActive(0); }, [slashQuery]);
    // `/team ` opens the template picker: its first row lets the Lead assemble a team, followed by
    // the person's own templates and the enabled built-in presets. Typing a task closes it.
    const [teamPickerActive, setTeamPickerActive] = useState(0);
    const [teamPickerDismissed, setTeamPickerDismissed] = useState(false);
    const teamPickerOpen = draft === "/team " && !teamPickerDismissed;
    const teamPickerUserTemplates = teamsPayload?.templates ?? [];
    const teamPickerBuiltinTemplates = (teamsPayload?.builtin_templates ?? []).filter((row) => row.enabled === true);
    const teamPickerTemplates: Array<SavedTeamView | null> = [
      null,
      ...teamPickerUserTemplates,
      ...teamPickerBuiltinTemplates,
    ];
    useEffect(() => { if (draft !== "/team ") setTeamPickerDismissed(false); }, [draft]);
    useEffect(() => { setTeamPickerActive(0); }, [teamPickerOpen, teamPickerUserTemplates.length, teamPickerBuiltinTemplates.length]);
    const pickTeamTemplate = (template: SavedTeamView | null) => {
      if (template?.command) applyDraft(`/team ${template.command} `);
      else if (template) applyDraft(`/team "${template.name}" `);
      else applyDraft("/team ");
      setTeamPickerDismissed(true);
    };
    useLayoutEffect(() => {
      const box = composerPanelRef.current;
      if (!box) return;
      const measure = () => {
        const rect = box.getBoundingClientRect();
        // The floating layer's bottom sits 2.5rem below this box's top; its top padding is 2.5rem.
        // A max of box.top + 1.5rem leaves the panel content 3.5rem below the viewport top (clear
        // of the title bar) and scrolls inside when the content is taller.
        setPanelRoom(Math.max(140, Math.floor(rect.top + 24)));
      };
      measure();
      const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
      observer?.observe(box);
      window.addEventListener("resize", measure);
      return () => {
        observer?.disconnect();
        window.removeEventListener("resize", measure);
      };
    }, [sessionId, slashOpen, mentionOpen, addOpen, teamPickerOpen, pickerOpen]);
    useEffect(() => {
      if (!mentionOpen) {
        setMentionLoading(false);
        setMentionError(null);
        setMentionNote(null);
        return;
      }
      if (!mentionCwd) {
        setMentionFiles([]);
        setMentionLoading(false);
        setMentionError(null);
        setMentionNote(null);
        return;
      }
      let alive = true;
      // The rows have to belong to the query in the header: while the answer for a new query is still
      // on its way, the previous rows would be the ones Enter picks, so they are dropped, not shown.
      setMentionFiles([]);
      setMentionNote(null);
      setMentionLoading(true);
      setMentionError(null);
      const timer = window.setTimeout(() => {
        void api.mentionFiles(mentionCwd, mentionQuery ?? "", 50).then(
          (listing) => {
            if (!alive) return;
            setMentionFiles(listing.files);
            setMentionNote(listing.note);
            setMentionLoading(false);
          },
          (failure: unknown) => {
            if (!alive) return;
            setMentionFiles([]);
            setMentionNote(null);
            setMentionError(failure instanceof Error ? failure.message : String(failure));
            setMentionLoading(false);
          },
        );
      }, 100);
      return () => {
        alive = false;
        window.clearTimeout(timer);
      };
    }, [mentionOpen, mentionCwd, mentionQuery]);
    const leadingChip = useMemo((): { chip: ReactNode; prefix: string } | undefined => {
      const skill = /^\$([A-Za-z0-9._-]+) /.exec(draft);
      if (skill) {
        const row = skills.find((entry) => entry.name === skill[1]);
        if (!row) return undefined;
        return {
          prefix: skill[0],
          chip: (
            <span data-testid="draft-chip-skill" className="inline-flex h-6 items-center gap-1.5 rounded-md bg-muted px-2 text-xs font-medium text-foreground">
              <SlashKindIcon name={row.name} skill />
              {row.name}
            </span>
          ),
        };
      }
      const subagent = /^@agent:([A-Za-z0-9-]+) /.exec(draft);
      if (subagent) {
        const row = subagents.find((entry) => entry.name === subagent[1]);
        if (!row) return undefined;
        return {
          prefix: subagent[0],
          chip: (
            <span data-testid="draft-chip-subagent" className="inline-flex h-6 items-center gap-1.5 rounded-md bg-muted px-2 text-xs font-medium text-foreground">
              <SlashKindIcon name={row.name} subagent />
              {row.name}
            </span>
          ),
        };
      }
      const command = /^\/([A-Za-z0-9._-]+) /.exec(draft);
      if (command) {
        const row = localizedCommands.find((entry) => entry.value === command[1]);
        if (!row) return undefined;
        return {
          prefix: command[0],
          chip: (
            <span data-testid="draft-chip-command" className="inline-flex h-6 items-center gap-1.5 rounded-md bg-muted px-2 text-xs font-medium text-foreground">
              <SlashKindIcon name={row.value} />
              {row.label.charAt(0).toUpperCase() + row.label.slice(1)}
            </span>
          ),
        };
      }
      return undefined;
    }, [draft, localizedCommands, skills, subagents]);

    /**
     * A picked slash token replaces the token being typed wherever it sits: the words before and
     * after stay in order, so a token picked after text (`让 /advisor 进行复审`) is not moved to
     * the head. The service expands a token written inside a sentence the same way it expands a
     * leading one, with the rest of the message as its arguments or request.
     */
    const insertSlashToken = (token: string) => {
      if (!slashMatch) return;
      const next = insertPickerToken(draft, slashMatch.start, slashMatch.end, token);
      placeDraft(next.text, next.caret);
      setSlashDismissed(String(slashMatch.start));
      // A sub-agent token picked from the `/` panel is an `@agent:…` token: when the caret stays
      // right before a newline, the mention panel would open on it and take the next Enter.
      if (token.startsWith("@")) setMentionDismissed(String(slashMatch.start));
    };
    const pickSlash = (index: number) => {
      const command = slashCommands[index];
      if (command) {
        insertSlashToken(`/${command.value}`);
        return;
      }
      const skill = slashSkills[index - slashCommands.length];
      if (skill) {
        insertSlashToken(`$${skill.name}`);
        return;
      }
      const subagent = slashSubagents[index - slashCommands.length - slashSkills.length];
      if (subagent) insertSlashToken(`@agent:${subagent.name}`);
    };
    const applyMentionToken = (token: string) => {
      if (!mentionMatch) return;
      const next = insertMentionToken(draft, mentionMatch, token);
      setMentionDismissed(String(mentionMatch.start));
      placeDraft(next.text, next.caret);
    };
    const pickMention = (index: number) => {
      const file = mentionFiles[index];
      if (file) {
        applyMentionToken(`@${file}`);
        return;
      }
      const folder = mentionFolders[index - mentionFiles.length];
      if (folder) {
        applyMentionToken(`@${folder}`);
        return;
      }
      const subagent = mentionSubagents[index - mentionFiles.length - mentionFolders.length];
      if (subagent) applyMentionToken(`@agent:${subagent.name}`);
    };
    /**
     * A skill picked from the panel goes in at the caret as `$name`, wherever the caret is; the
     * service expands the skill and keeps the words around the token in order.
     */
    const pickSkill = (name: string) => {
      const next = insertPickerToken(draftRef.current, fullDraftCaret, fullDraftCaret, `$${name}`);
      placeDraft(next.text, next.caret);
      onCloseAdd();
    };

    // Tell the page when a panel opens so it can refresh the lists those panels read.
    useEffect(() => { onSlashOpenChange(slashOpen); }, [slashOpen, onSlashOpenChange]);
    useEffect(() => { onMentionOpenChange(mentionOpen); }, [mentionOpen, onMentionOpenChange]);

    const handleComposerKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.nativeEvent.isComposing) return;
      // An IME composition owns Escape and the other keys until its candidate is committed.
      if (event.key === "Escape" && (addOpen || pickerOpen || slashOpen || mentionOpen)) {
        event.preventDefault();
        event.stopPropagation();
        onCloseAdd();
        onClosePicker();
        // The `/` panel follows the prompt: it closes when the slash is taken back out.
        if (slashOpen && slashMatch) {
          const next = draft.slice(0, slashMatch.start) + draft.slice(slashMatch.end);
          placeDraft(next, slashMatch.start);
        } else if (mentionOpen && mentionKey !== null) {
          // Dismiss without deleting `@...` so literal mentions can stay in the prompt.
          setMentionDismissed(mentionKey);
        }
      }
    };

    const handlePromptKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.nativeEvent.isComposing) return;
      // Current draft from the DOM-backed state, so Ctrl+Enter sends what is on screen now.
      const live = draftRef.current;
      const rows = slashCommands.length + slashSkills.length + slashSubagents.length;
      if (teamPickerOpen && ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(event.key)) {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Escape") { setTeamPickerDismissed(true); return; }
        const count = teamPickerTemplates.length;
        if (event.key === "ArrowDown") setTeamPickerActive((at) => (at + 1) % count);
        else if (event.key === "ArrowUp") setTeamPickerActive((at) => (at - 1 + count) % count);
        else pickTeamTemplate(teamPickerTemplates[Math.min(count - 1, teamPickerActive)] ?? null);
        return;
      }
      if (slashOpen && rows > 0 && ["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(event.key)) {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "ArrowDown") setSlashActive((at) => (at + 1) % rows);
        else if (event.key === "ArrowUp") setSlashActive((at) => (at - 1 + rows) % rows);
        else pickSlash(Math.min(rows - 1, slashActive));
        return;
      }
      const mentionRows = mentionFiles.length + mentionFolders.length + mentionSubagents.length;
      if (mentionOpen && mentionRows > 0 && ["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(event.key)) {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "ArrowDown") setMentionActive((at) => (at + 1) % mentionRows);
        else if (event.key === "ArrowUp") setMentionActive((at) => (at - 1 + mentionRows) % mentionRows);
        else pickMention(Math.min(mentionRows - 1, mentionActive));
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && live.trim()) {
        event.preventDefault();
        event.stopPropagation();
        onSubmit(live, runningMode === "queue" ? "steer" : "queue");
      }
    };

    const handleValueChange = applyDraft;

    return (
      <div ref={composerPanelRef} className="relative mx-auto w-full max-w-[var(--conversation-width)]" onKeyDownCapture={handleComposerKeyDownCapture}>
        {statusRows}
        {/* The transient panels that open from the composer (context picker, slash, mention,
            team, command preview) float above it, over the conversation, the way a menu opens
            from its control: the conversation keeps its height while one is open. The wrapper
            takes no clicks itself where a panel is closed. It is no taller than the room above
            the composer, and scrolls when a panel is longer than that. Its padding is the room
            a panel's shadow needs: without it the scroll box would cut the shadow off at the
            panel's own edge. */}
        <div className="pointer-events-none absolute -inset-x-10 bottom-[calc(100%-2.5rem)] z-20 max-h-[calc(100dvh-10rem)] overflow-y-auto px-10 pb-10 pt-10 [&>*]:pointer-events-auto"
          style={panelRoom === null ? undefined : { maxHeight: panelRoom }}>
          <AddContextPanel
            open={addOpen}
            skills={skills}
            labels={{
              title: t("addContextTitle"),
              search: t("addContextSearch"),
              attachments: t("addContextAttachments"),
              skills: t("addContextSkills"),
              noSkills: t("addContextNoSkills"),
              noMatches: t("addContextNoMatches"),
              pick: t("addContextPick"),
              slash: t("addContextSlash"),
            }}
            sourceLabels={{
              builtin: t("slashBuiltin"),
              user: t("slashUser"),
              project: t("slashProject"),
              plugin: t("slashPlugin"),
            }}
            onClose={onCloseAdd}
            onAttach={onAttach}
            onPickSkill={pickSkill}
          />
          {slashOpen ? (
            <SlashPanel
              query={slashQuery ?? ""}
              commands={slashCommands.map((row) => ({
                name: row.value, description: row.description ?? "",
                ...(row.label && row.label !== row.value ? { label: row.label } : {}),
                ...(row.argumentHint ? { argumentHint: row.argumentHint } : {}), source: row.source,
              }))}
              skills={slashSkills.map((row) => ({ name: row.name, description: row.description, source: row.source }))}
              subagents={slashSubagents}
              active={slashActive}
              labels={{
                commands: t("slashCommands"),
                skills: t("slashSkills"),
                subagents: t("slashSubagents"),
                noMatches: t("slashNoMatches"),
                hint: t("slashHint"),
                builtin: t("slashBuiltin"),
                user: t("slashUser"),
                project: t("slashProject"),
                plugin: t("slashPlugin"),
              }}
              onPickCommand={(name) => insertSlashToken(`/${name}`)}
              onPickSkill={(name) => insertSlashToken(`$${name}`)}
              onPickSubagent={(name) => insertSlashToken(`@agent:${name}`)}
            />
          ) : null}
          {mentionOpen ? (
            <MentionPanel
              query={mentionQuery ?? ""}
              files={mentionFiles}
              folders={mentionFolders}
              subagents={mentionSubagents}
              active={mentionActive}
              loading={mentionLoading}
              hasWorkspace={Boolean(mentionCwd)}
              error={mentionError}
              note={mentionNote}
              labels={{
                files: t("mentionFiles"),
                folders: t("mentionFolders"),
                subagents: t("mentionSubagents"),
                noMatches: t("mentionNoMatches"),
                loading: t("mentionLoading"),
                noWorkspace: t("mentionNoWorkspace"),
                hint: t("mentionHint"),
                builtin: t("slashBuiltin"),
                user: t("slashUser"),
                project: t("slashProject"),
                plugin: t("slashPlugin"),
              }}
              onPickFile={(file) => applyMentionToken(`@${file}`)}
              onPickFolder={(folder) => applyMentionToken(`@${folder}`)}
              onPickSubagent={(name) => applyMentionToken(`@agent:${name}`)}
            />
          ) : null}
          {teamPickerOpen ? (
            <TeamTemplatePanel
              userTemplates={teamPickerUserTemplates}
              builtinTemplates={teamPickerBuiltinTemplates}
              active={teamPickerActive}
              onPick={pickTeamTemplate}
            />
          ) : null}
          {commandPreview && (commandPreview.text || commandPreview.error) ? (
            <div
              data-testid="command-preview"
              className="mx-2 mb-2 rounded-lg border border-border bg-muted/40 px-2.5 py-1.5 text-caption"
            >
              <span className="text-tertiary">{t("commandPreviewLabel")}</span>
              {commandPreview.error ? (
                <span className="ml-2 text-pen-orange" data-testid="command-preview-error">{commandPreview.error}</span>
              ) : null}
              {commandPreview.text ? (
                <p className="mt-0.5 line-clamp-3 whitespace-pre-wrap break-words font-mono text-foreground">
                  {commandPreview.text}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="@container" onKeyDownCapture={handlePromptKeyDownCapture} onPaste={onPaste}>
          <PromptInput
            value={draft}
            minRows={sessionId ? 2 : 3}
            className={cn(!sessionId && "p-2.5")}
            onValueChange={handleValueChange}
            onCaretChange={setDraftCaret}
            reportPlainCaret={addOpen}
            selectionRequest={selectionRequest}
            prediction={prediction}
            onPredictionAccept={onPredictionAccept}
            leadingChip={leadingChip?.chip}
            leadingChipPrefix={leadingChip?.prefix}
            // While a turn runs the composer still sends: Enter steers it, Ctrl+Enter queues
            // the message for after it. The button is the stop button until something is typed.
            running={running}
            working={working}
            placeholder={placeholder}
            onStop={onStop}
            onSubmit={(value) => onSubmit(value)}
            // The `/` panel above the input replaces the composer's own command list: it
            // groups commands and skills, and narrows both by what was typed.
            commands={[]}
            leadingAction={leadingAction}
            labels={{
              placeholder: t("composerPlaceholder"),
              send: t("send"),
              stop: t("stop"),
            }}
          />
        </div>
      </div>
    );
  },
);
