"use client";
// beui.dev/components/agents/chat-app

import { ArrowUp, ChevronDown, Plus, Square } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  type ChangeEvent,
  type ComponentProps,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
  type TextareaHTMLAttributes,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ClipResizeFrame } from "@/components/agents/clip-resize-frame";
import { Button } from "@/components/motion/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/motion/dropdown-menu";
import { MENU_ITEM_CLASS, MenuItemHighlight } from "@/components/motion/menu/menu-item-highlight";
import { Tooltip } from "@/components/motion/tooltip";
import {
  caretHasCommandToken,
  displayedCaretAfterEdit,
  leadingChipPrefixOf,
  resolveComposerPublication,
  smoothCaretRect,
} from "@/lib/composer-input";
import { EASE_OUT, SPRING_LAYOUT, SPRING_SWAP } from "@/lib/ease";
import { useRowCursor } from "@/lib/hooks/use-row-cursor";
import { useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";

/** One identity for the default, so the filtered list stays stable. */
const NO_COMMANDS: PromptCommand[] = [];

// The drawn caret glides between positions and blinks after a pause, the way a native caret does;
// the timings mirror the native one so it does not read as a custom animation.
const CARET_GLIDE_MS = 75;
const CARET_GLIDE_EASE = "cubic-bezier(.22,1,.36,1)";

// The slash list rises in and drops away faster; rows fade in and out as the
// filter changes, and the rest slide into place.
const LIST_IN = { duration: 0.18, ease: EASE_OUT } as const;
const LIST_OUT = { duration: 0.12, ease: EASE_OUT } as const;
const ROW_OUT = { duration: 0.1, ease: EASE_OUT } as const;
const ROW_MOVE = { layout: SPRING_LAYOUT, opacity: { duration: 0.16, ease: EASE_OUT } } as const;

/** English defaults. Override per instance with `labels`, or app-wide with `LocaleProvider`. */
export const promptInputMessages = {
  placeholder: "Ask the agent to do something…",
  label: "Prompt",
  addToPrompt: "Add to prompt",
  chooseModel: "Choose model",
  send: "Send prompt",
  stop: "Stop generating",
  commands: "Commands",
};

export type PromptInputMessages = typeof promptInputMessages;

export interface PromptModel {
  /** Unique key, passed to `onModelChange` and `onSubmit`. */
  value: string;
  /** Name shown in the model menu and on its trigger when selected. */
  label: ReactNode;
  /** Icon before the label in the menu and on the trigger. */
  icon?: ReactNode;
  /** Stops the model from being picked. */
  disabled?: boolean;
}

export interface PromptAction {
  /** Unique key, passed to `onAction` when the item is chosen. */
  value: string;
  /** Item text in the add menu. */
  label: ReactNode;
  /** Muted line under the label. */
  description?: ReactNode;
  /** Icon before the label. */
  icon?: ReactNode;
  /** Stops the item from being chosen. */
  disabled?: boolean;
}

export interface PromptCommand {
  /** What follows the slash: typing `/value` finds it, and picking it writes `/value ` into the prompt. */
  value: string;
  /** Name shown in the command list. Also matched while typing. */
  label: string;
  /** Muted line beside the label. */
  description?: ReactNode;
  /** Icon before the label. */
  icon?: ReactNode;
}

export interface PromptInputProps extends Omit<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  "value" | "defaultValue" | "onChange" | "onSubmit" | "children"
> {
  /** The prompt text, for controlled use. */
  value?: string;
  /** The initial prompt text when uncontrolled. Default: "" */
  defaultValue?: string;
  /** Called with the new text on every edit. */
  onValueChange?: (value: string) => void;
  /** Models listed in the model menu. Hidden when empty. */
  models?: PromptModel[];
  /** The selected model's value, for controlled use. */
  model?: string;
  /** The initial model when uncontrolled. Default: the first model */
  defaultModel?: string;
  /** Called with the model's value when a model is picked. */
  onModelChange?: (model: string) => void;
  /** Items in the add menu next to the input. Hidden when empty. */
  actions?: PromptAction[];
  /** Called with the action's value when an add menu item is chosen. */
  onAction?: (action: string) => void;
  /** Slash commands. Typing `/` at the start of a word lists them above the input. Hidden when empty. */
  commands?: PromptCommand[];
  /** Called with the command's value when a slash command is picked. */
  onCommand?: (command: string) => void;
  /** Called with the trimmed prompt and selected model on Enter or the send button. */
  onSubmit?: (value: string, model?: string) => void | Promise<void>;
  /** Swaps send for a stop button and blocks new prompts. Default: false */
  loading?: boolean;
  /** Called when the stop button is pressed while loading. */
  onStop?: () => void;
  /**
   * Added by this app: the agent is working, but the person may still send. The button is the
   * stop button until something is typed; from then on it is the send button alone, and Enter
   * still submits.
   */
  running?: boolean;
  /**
   * Whether the button's working ring shows. Defaults to `running`; the page also passes true
   * while background work (sub-agents) still runs after the turn ended, so the working state
   * stays visible without turning the send button into a stop button.
   */
  working?: boolean;
  /** Height of the empty input, in text rows. Default: 2 */
  minRows?: number;
  /** Rows the input grows to before it scrolls. Default: 8 */
  maxRows?: number;
  /** Extra controls placed between the add menu and the model menu. */
  leadingAction?: ReactNode;
  /**
   * A chip shown in place of the draft's head, for a picked slash command or skill: the head
   * text (`leadingChipPrefix`, trailing space included) stays the value sent, but the prompt
   * draws the chip there instead and the rest of the text after it. No clicks land on it.
   */
  leadingChip?: ReactNode;
  /** The exact head the chip replaces in what the prompt draws; absent, no chip is drawn. */
  leadingChipPrefix?: string;
  /**
   * Added by this app: a predicted next prompt drawn after the draft as ghost text. When the
   * draft is empty the whole prediction shows; when it is a prefix of the prediction the rest
   * shows. Tab at the end of the draft accepts it.
   */
  prediction?: string;
  /** Called once the prediction has been accepted into the draft. */
  onPredictionAccept?: () => void;
  /** Reports the caret position (in the displayed text) after edits and selection changes. */
  onCaretChange?: (caret: number) => void;
  /**
   * Report plain caret moves too, not only around tokens. Used while a panel is open that inserts
   * a token at the caret: moving the caret through ordinary text is not reported otherwise.
   */
  reportPlainCaret?: boolean;
  /** Places the caret after a programmatic draft change; positions count the full draft. */
  selectionRequest?: { start: number; end: number; nonce: number } | null;
  /** Override any built-in string. */
  labels?: Partial<PromptInputMessages>;
  /** Classes merged onto the form element. */
  className?: string;
}

export function PromptInput({
  value,
  defaultValue = "",
  onValueChange,
  models = [],
  model,
  defaultModel,
  onModelChange,
  actions = [],
  onAction,
  commands = NO_COMMANDS,
  onCommand,
  onSubmit,
  loading = false,
  running = false,
  working = running,
  onStop,
  minRows = 2,
  maxRows = 8,
  leadingAction,
  leadingChip,
  leadingChipPrefix,
  prediction = "",
  onPredictionAccept,
  onCaretChange,
  reportPlainCaret = false,
  selectionRequest,
  labels,
  className,
  disabled,
  placeholder,
  "aria-label": ariaLabel,
  onKeyDown,
  ...textareaProps
}: PromptInputProps) {
  const t = useMessages("promptInput", promptInputMessages, labels);
  const reduce = useReducedMotion() ?? false;
  // `running` takes precedence over `loading`: with it the send button stays and prompts are still
  // accepted, so passing both never draws two stop buttons.
  const blocked = loading && !running;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const measurementRef = useRef<HTMLDivElement>(null);
  // The textarea DOM is the source of truth while typing: the text below mirrors it for the
  // chip, ghost and button states, while the parent draft is only published after ordinary
  // edits and at the end of an IME composition, never for intermediate composing text.
  const initialText = value ?? defaultValue;
  // The textarea is uncontrolled, so its `defaultValue` must stay the value it mounted with.
  // Recomputing it from `value` on later renders makes React rewrite the default text node, which
  // resets Chromium's selection to offset 0 on every render (template fill, then click at end).
  const initialDisplayRef = useRef<string | null>(null);
  if (initialDisplayRef.current === null) {
    initialDisplayRef.current = initialText.slice(
      leadingChipPrefixOf(initialText, leadingChip ? leadingChipPrefix : undefined).length,
    );
  }
  const initialDisplay = initialDisplayRef.current;
  const [draftText, setDraftText] = useState(initialText);
  const draftTextRef = useRef(initialText);
  const composingRef = useRef(false);
  const [composing, setComposing] = useState(false);
  const publicationRef = useRef({
    lastPublished: initialText,
    pendingComposition: false,
  });
  const lastCaretHadTokenRef = useRef(false);
  // The last parent value this field saw, and an external replacement that arrived while a
  // composition owned the textarea. The replacement wins when the composition ends.
  const lastExternalValueRef = useRef(initialText);
  const pendingExternalRef = useRef<string | null>(null);
  const [internalModel, setInternalModel] = useState(
    defaultModel ?? models[0]?.value,
  );
  const [actionsOpen, setActionsOpen] = useState(false);
  const [modelsOpen, setModelsOpen] = useState(false);
  const currentValue = draftText;
  // The chip stands in for the draft's head (`/goal `, `$beui `): it is drawn before the
  // textarea and the textarea holds only what follows it, so the caret and the text after the
  // chip are ordinary textarea text. Sending joins the head back on.
  const chipPrefix = leadingChipPrefixOf(currentValue, leadingChip ? leadingChipPrefix : undefined);
  const chipActive = chipPrefix !== "";
  const displayValue = chipActive ? currentValue.slice(chipPrefix.length) : currentValue;
  const currentModelValue = model ?? internalModel;
  const currentModel = models.find(
    (option) => option.value === currentModelValue,
  );
  const hasText = Boolean(currentValue.trim());
  const canSubmit = hasText && !disabled && !blocked;
  // Added by this app: while the agent works the button is the stop button until something is
  // typed; from then on it is the send button alone, so the next message is the one thing it does.
  const showStop = blocked || (running && !hasText);
  // Slash commands: the word before the caret, when it starts with `/`.
  const [caret, setCaret] = useState(initialText.length);
  // Ghost prediction: shown only while the draft is still a prefix of what was predicted, the
  // caret sits at the end (where Tab accepts it), and never over a chip, while disabled or
  // while an IME composition owns the textarea.
  const predicted = !disabled && !composing && !chipActive ? prediction.trim() : "";
  const atDraftEnd = caret >= displayValue.length;
  const ghost = atDraftEnd && predicted
    && (!displayValue || predicted.toLowerCase().startsWith(displayValue.toLowerCase()))
    ? predicted.slice(displayValue.length)
    : "";
  const [inputScrollTop, setInputScrollTop] = useState(0);

  // Escape closes the list for the slash it was opened by, until another one.
  const [dismissedAt, setDismissedAt] = useState(-1);
  const baseId = useId();
  // The caret counts in the displayed text; the slash word is read in the full text.
  const fullCaret = caret + chipPrefix.length;
  const slash = commands.length
    ? /(?:^|\s)\/([\w-]*)$/.exec(currentValue.slice(0, fullCaret))
    : null;
  const query = slash ? slash[1].toLowerCase() : "";
  const slashAt = slash ? fullCaret - slash[1].length - 1 : -1;
  const matches = slash
    ? commands.filter(
        (command) =>
          command.value.toLowerCase().includes(query) ||
          command.label.toLowerCase().includes(query),
      )
    : NO_COMMANDS;
  const slashOpen = matches.length > 0 && slashAt !== dismissedAt && !disabled;
  const commandRows = matches.map((command) => ({ id: command.value }));
  const { activeIndex, moveTo, moveActive } = useRowCursor(commandRows, query);
  const activeCommand = slashOpen ? matches[activeIndex] : undefined;
  const listId = `${baseId}-commands`;
  const optionId = (value: string) => `${baseId}-command-${value}`;
  // Pointer moves glide the highlight; arrow keys jump it, a spring would
  // only trail behind fast arrowing.
  const [glide, setGlide] = useState(false);

  const prefixFor = (text: string) =>
    leadingChipPrefixOf(text, leadingChip ? leadingChipPrefix : undefined);

  // Caret moves only reach the parent when the text changes or the caret enters or leaves a
  // command/mention/skill token; plain arrow-key movement stays local to this field.
  const reportCaret = (caretShown: number, text: string, force: boolean) => {
    setCaret(caretShown);
    if (composingRef.current) return;
    const hasToken = caretHasCommandToken(text, caretShown);
    if (force || hasToken || lastCaretHadTokenRef.current || reportPlainCaret) {
      lastCaretHadTokenRef.current = hasToken;
      onCaretChange?.(caretShown);
    }
  };
  // A caret moved through plain text before the panel opened was never reported: read it from the
  // field once the panel asks, so a token picked there lands where the person's caret really is.
  useEffect(() => {
    if (!reportPlainCaret) return;
    const textarea = textareaRef.current;
    if (textarea) reportCaret(textarea.selectionStart ?? 0, textarea.value, true);
  }, [reportPlainCaret]);

  const publishText = (next: string) => {
    draftTextRef.current = next;
    setDraftText(next);
    const publication = resolveComposerPublication({
      composing: composingRef.current,
      nextText: next,
      state: publicationRef.current,
    });
    publicationRef.current = publication.state;
    if (publication.publish !== null) onValueChange?.(publication.publish);
  };

  // The parent may replace the draft (send clear, session switch, menu pick, plugin fill);
  // adopt it before this render commits so the DOM sync and selection request below see the
  // same text. A composition owns the textarea until it ends; an external value that arrives
  // meanwhile is remembered and applied when the composition ends.
  if (value !== undefined && !composingRef.current && value !== draftTextRef.current) {
    draftTextRef.current = value;
    setDraftText(value);
    publicationRef.current = { lastPublished: value, pendingComposition: false };
    lastCaretHadTokenRef.current = false;
  }
  if (value !== undefined && composingRef.current && value !== lastExternalValueRef.current) {
    pendingExternalRef.current = value;
  }
  if (value !== undefined) lastExternalValueRef.current = value;

  // The textarea is uncontrolled while typing, so React must not write its value back on every
  // render. Only a changed displayed text (chip prefix entering/leaving, an external draft) is
  // written here, and never during a composition.
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea || composingRef.current) return;
    if (textarea.value === displayValue) return;
    textarea.value = displayValue;
    const end = displayValue.length;
    if (document.activeElement === textarea) textarea.setSelectionRange(end, end);
    reportCaret(end, displayValue, true);
    caretScheduleRef.current();
  }, [displayValue]);

  const pickCommand = (command: PromptCommand) => {
    const inserted = `/${command.value} `;
    const next =
      currentValue.slice(0, slashAt) + inserted + currentValue.slice(fullCaret);
    const nextCaret = slashAt + inserted.length;
    // After the pick the chip (when the pick leads the draft) hides [/name ] from the textarea,
    // so the caret the textarea shows counts text after that head only.
    const shownPrefix = slashAt === 0 ? inserted.length : chipPrefix.length;
    publishText(next);
    setCaret(nextCaret - shownPrefix);
    onCommand?.(command.value);
    requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true });
      textareaRef.current?.setSelectionRange(nextCaret - shownPrefix, nextCaret - shownPrefix);
    });
  };

  const resizeTextarea = useCallback(() => {
    const textarea = textareaRef.current;
    const measurement = measurementRef.current;
    if (!textarea || !measurement || textarea.value !== displayValue) return;

    const lineHeight = 24;
    const nextHeight = Math.min(
      Math.max(measurement.scrollHeight, minRows * lineHeight),
      maxRows * lineHeight,
    );
    const height = `${nextHeight}px`;
    if (textarea.style.height !== height) textarea.style.height = height;
  }, [displayValue, maxRows, minRows]);

  useLayoutEffect(() => {
    resizeTextarea();
  }, [resizeTextarea]);

  // A draft replaced by a menu pick places the caret where the pick asks, counting from the full
  // draft; the displayed text leaves out the chip prefix.
  const appliedSelectionRef = useRef(0);
  useLayoutEffect(() => {
    if (!selectionRequest || appliedSelectionRef.current === selectionRequest.nonce) return;
    // A composition owns the caret until it ends; the request waits for the next render.
    if (composingRef.current) return;
    appliedSelectionRef.current = selectionRequest.nonce;
    const textarea = textareaRef.current;
    if (!textarea) return;
    const max = textarea.value.length;
    const start = Math.max(0, Math.min(max, selectionRequest.start - chipPrefix.length));
    const end = Math.max(0, Math.min(max, selectionRequest.end - chipPrefix.length));
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(start, end);
    setCaret(end);
    // The parent's caret follows the placed position, not the end of the field.
    reportCaret(end, textarea.value, true);
    caretScheduleRef.current();
  }, [selectionRequest, chipPrefix.length, composing]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(resizeTextarea);
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [resizeTextarea]);

  // The drawn caret: the native caret is hidden while this one is shown, and a mirror built from
  // the textarea's own text style measures where the caret sits. The element glides between
  // positions instead of jumping and blinks after a pause like the native caret. Reduced motion
  // and forced colours keep the native caret untouched.
  const caretRef = useRef<HTMLSpanElement>(null);
  const caretMirrorRef = useRef<HTMLDivElement>(null);
  const caretFrameRef = useRef(0);
  const caretAnimationRef = useRef<Animation | null>(null);
  const caretInstantRef = useRef(true);
  const caretScheduleRef = useRef<() => void>(() => undefined);
  const caretStateRef = useRef({ left: -1, top: -1, height: -1 });
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    const caret = caretRef.current;
    const mirror = caretMirrorRef.current;
    if (!textarea || !caret || !mirror) return;
    const doc = textarea.ownerDocument;
    const reduced = doc.defaultView?.matchMedia("(prefers-reduced-motion: reduce), (forced-colors: active)") ?? null;

    const hide = () => {
      textarea.classList.remove("caret-transparent");
      caret.hidden = true;
      caretAnimationRef.current?.cancel();
      caretInstantRef.current = true;
      caretFrameRef.current = 0;
      caretStateRef.current = { left: -1, top: -1, height: -1 };
    };
    const measure = () => {
      caretFrameRef.current = 0;
      // A textarea exposes its own caret range; the document selection points at the browser's
      // internal editor inside it, so the field's selection state is the reliable check.
      if (reduced?.matches || doc.activeElement !== textarea
        || textarea.selectionStart === null || textarea.selectionStart !== textarea.selectionEnd) {
        hide();
        return;
      }
      // Where the caret would be drawn: the mirror holds the full text with a marker at the
      // caret, so line wrapping sees the same whole words the textarea lays out.
      const text = textarea.value;
      const at = textarea.selectionStart ?? 0;
      const marker = doc.createElement("span");
      marker.textContent = "\u200b";
      mirror.textContent = text.slice(0, at);
      mirror.appendChild(marker);
      mirror.appendChild(doc.createTextNode(text.slice(at)));
      const rect = marker.getBoundingClientRect();
      const container = textarea.parentElement?.getBoundingClientRect();
      // The marker is laid out unscrolled; shift it into the textarea's visible content box.
      const visible = {
        left: rect.left - textarea.scrollLeft,
        right: rect.right - textarea.scrollLeft,
        top: rect.top - textarea.scrollTop,
        bottom: rect.bottom - textarea.scrollTop,
        height: rect.height,
      };
      const box = container ? smoothCaretRect(visible, container) : null;
      if (!box) {
        hide();
        return;
      }
      const nextLeft = Math.round(box.left * 100) / 100;
      const nextTop = Math.round(box.top * 100) / 100;
      const nextHeight = Math.round(box.height * 100) / 100;
      const moved = caretStateRef.current.left !== nextLeft
        || caretStateRef.current.top !== nextTop
        || caretStateRef.current.height !== nextHeight;
      if (moved) {
        caretStateRef.current = { left: nextLeft, top: nextTop, height: nextHeight };
        caret.style.transition = caretInstantRef.current ? "none" : `transform ${CARET_GLIDE_MS}ms ${CARET_GLIDE_EASE}`;
        caret.style.transform = `translate3d(${nextLeft}px,${nextTop}px,0)`;
        caret.style.height = `${nextHeight}px`;
      }
      if (caret.hidden) caret.hidden = false;
      if (!textarea.classList.contains("caret-transparent")) textarea.classList.add("caret-transparent");
      if (moved || !caretAnimationRef.current) {
        caretInstantRef.current = false;
        caretAnimationRef.current?.cancel();
        caretAnimationRef.current = caret.animate(
          [{ opacity: 1 }, { opacity: 0 }],
          { delay: 420, duration: 1050, iterations: Infinity, easing: "steps(2, jump-none)" },
        );
      }
    };
    const schedule = () => {
      if (!caretFrameRef.current && (doc.activeElement === textarea || !caret.hidden)) {
        caretFrameRef.current = requestAnimationFrame(measure);
      }
    };
    caretScheduleRef.current = schedule;
    const jump = () => {
      caretInstantRef.current = true;
      schedule();
    };
    const controller = new AbortController();
    const options = { signal: controller.signal };
    textarea.addEventListener("compositionupdate", schedule, options);
    textarea.addEventListener("compositionend", schedule, options);
    textarea.addEventListener("blur", hide, options);
    textarea.addEventListener("focus", jump, options);
    textarea.addEventListener("scroll", jump, options);
    doc.addEventListener("selectionchange", schedule, options);
    reduced?.addEventListener("change", jump, options);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(jump);
    observer?.observe(textarea);
    jump();
    return () => {
      observer?.disconnect();
      controller.abort();
      cancelAnimationFrame(caretFrameRef.current);
      caretAnimationRef.current?.cancel();
      caretScheduleRef.current = () => undefined;
      hide();
    };
  }, []);

  const setModel = (next: string) => {
    if (model === undefined) setInternalModel(next);
    onModelChange?.(next);
  };

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    const prompt = currentValue.trim();
    if (!prompt || disabled || blocked) return;

    onSubmit?.(prompt, currentModelValue);
    if (value === undefined) publishText("");
    textareaRef.current?.focus({ preventScroll: true });
  };

  const acceptPrediction = () => {
    if (!ghost) return;
    const nextShown = displayValue + ghost;
    publishText(chipPrefix + nextShown);
    setCaret(nextShown.length);
    onCaretChange?.(nextShown.length);
    onPredictionAccept?.();
    requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true });
      textareaRef.current?.setSelectionRange(nextShown.length, nextShown.length);
    });
  };

  const handleInput = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const textarea = event.currentTarget;
    const shown = textarea.value;
    const full = chipPrefix + shown;
    const nextPrefix = prefixFor(full);
    const nextDisplayed = full.slice(nextPrefix.length);
    const caretShown = displayedCaretAfterEdit({
      previousPrefixLength: chipPrefix.length,
      selectionStart: textarea.selectionStart ?? shown.length,
      nextPrefixLength: nextPrefix.length,
      nextDisplayedLength: nextDisplayed.length,
    });
    const composingNow = composingRef.current || Boolean((event.nativeEvent as InputEvent).isComposing);
    draftTextRef.current = full;
    setDraftText(full);
    const publication = resolveComposerPublication({
      composing: composingNow,
      nextText: full,
      state: publicationRef.current,
    });
    publicationRef.current = publication.state;
    if (composingNow) {
      setCaret(caretShown);
      return;
    }
    if (publication.publish !== null) onValueChange?.(publication.publish);
    reportCaret(caretShown, nextDisplayed, true);
  };

  const handleSelect = (event: SyntheticEvent<HTMLTextAreaElement>) => {
    if (composingRef.current) return;
    const textarea = event.currentTarget;
    reportCaret(textarea.selectionStart ?? 0, textarea.value, false);
  };

  const handleCompositionStart = () => {
    composingRef.current = true;
    setComposing(true);
  };

  const handleCompositionEnd = (event: SyntheticEvent<HTMLTextAreaElement>) => {
    composingRef.current = false;
    setComposing(false);
    // The textarea that owns the text while typing only receives what the browser composed.
    const pending = pendingExternalRef.current;
    pendingExternalRef.current = null;
    const textarea = event.currentTarget;
    const full = pending ?? (chipPrefix + textarea.value);
    const nextPrefix = prefixFor(full);
    const nextDisplayed = full.slice(nextPrefix.length);
    const shown = nextDisplayed;
    if (pending !== null) {
      textarea.value = shown;
      textarea.setSelectionRange(shown.length, shown.length);
    }
    const caretShown = displayedCaretAfterEdit({
      previousPrefixLength: chipPrefix.length,
      selectionStart: textarea.selectionStart ?? shown.length,
      nextPrefixLength: nextPrefix.length,
      nextDisplayedLength: nextDisplayed.length,
    });
    draftTextRef.current = full;
    setDraftText(full);
    const publication = resolveComposerPublication({
      composing: false,
      nextText: full,
      state: publicationRef.current,
    });
    publicationRef.current = publication.state;
    if (publication.publish !== null) onValueChange?.(publication.publish);
    reportCaret(caretShown, nextDisplayed, true);
    caretScheduleRef.current();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    onKeyDown?.(event);
    if (composingRef.current || event.nativeEvent.isComposing) return;
    if (slashOpen && !event.defaultPrevented) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setGlide(false);
        moveActive(event.key === "ArrowDown" ? 1 : -1);
        return;
      }
      if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
        event.preventDefault();
        if (activeCommand) pickCommand(activeCommand);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissedAt(slashAt);
        return;
      }
    }
    if (
      !event.defaultPrevented &&
      event.key === "Tab" &&
      !event.shiftKey &&
      ghost &&
      event.currentTarget.selectionStart === displayValue.length &&
      event.currentTarget.selectionEnd === displayValue.length
    ) {
      event.preventDefault();
      acceptPrediction();
      return;
    }
    if (
      event.defaultPrevented ||
      event.key !== "Enter" ||
      event.shiftKey
    ) {
      return;
    }
    event.preventDefault();
    submit();
  };

  return (
    <form
      onSubmit={submit}
      className={cn(
        "relative w-full rounded-3xl border border-border/80 bg-background p-2 transition-colors focus-within:border-foreground/25",
        disabled && "opacity-60",
        className,
      )}
    >
      {/* The chip, when the draft leads with a picked command or skill, sits at the head of the
          first text row; the textarea beside it holds only what follows the chip. */}
      <div className="flex items-start gap-1.5 px-2">
        {chipActive ? (
          <span aria-hidden="true" className="mt-[0.45rem] flex h-6 shrink-0 items-center" data-testid="prompt-chip">
            {leadingChip}
          </span>
        ) : null}
        <div className="relative min-w-0 flex-1">
          <div
            ref={measurementRef}
            aria-hidden="true"
            className="pointer-events-none invisible absolute inset-x-0 top-0 whitespace-pre-wrap px-0 pt-1.5 text-sm leading-6 [overflow-wrap:break-word]"
          >
            {`${displayValue}\u200b`}
          </div>
          {/* The mirror measures where the drawn caret sits: the text before the caret with a
              marker after it, in the textarea's own text style so the marker lands on the caret. */}
          <div
            ref={caretMirrorRef}
            aria-hidden="true"
            className="pointer-events-none invisible absolute inset-x-0 top-0 whitespace-pre-wrap px-0 pt-1.5 text-sm leading-6 [overflow-wrap:break-word]"
          />
          <span
            ref={caretRef}
            hidden
            aria-hidden="true"
            data-smooth-caret=""
            className="pointer-events-none absolute left-0 top-0 w-px rounded-full bg-foreground"
          />
          <textarea
            ref={textareaRef}
            defaultValue={initialDisplay}
            disabled={disabled}
            placeholder={ghost ? "" : (placeholder ?? t("placeholder"))}
            aria-label={ariaLabel ?? t("label")}
            rows={minRows}
            {...textareaProps}
            aria-autocomplete={commands.length ? "list" : undefined}
            aria-controls={slashOpen ? listId : undefined}
            aria-activedescendant={activeCommand ? optionId(activeCommand.value) : undefined}
            onChange={handleInput}
            onCompositionStart={handleCompositionStart}
            onCompositionEnd={handleCompositionEnd}
            onSelect={handleSelect}
            onScroll={(event) => {
              if (!ghost) return;
              const top = event.currentTarget.scrollTop;
              if (top !== inputScrollTop) setInputScrollTop(top);
            }}
            onKeyDown={(event) => {
              // Backspace at the head of the text after the chip takes the whole chip with it:
              // the command leaves at once, instead of shrinking back into typed letters.
              if (!composingRef.current && !event.nativeEvent.isComposing && chipActive && event.key === "Backspace" && displayValue === "" && event.currentTarget.selectionStart === 0) {
                event.preventDefault();
                publishText("");
                setCaret(0);
                return;
              }
              handleKeyDown(event);
            }}
            className="scrollbar-hide block w-full resize-none overflow-y-auto bg-transparent px-0 pt-1.5 text-sm leading-6 text-foreground outline-none placeholder:text-muted-foreground/55"
          />
          {/* The predicted remainder sits exactly where the text would continue; the draft itself
              is drawn by the textarea, so only the ghost text is painted here. */}
          {ghost ? (
            <div
              aria-hidden="true"
              data-testid="prompt-prediction"
              className="pointer-events-none absolute inset-0 overflow-hidden px-0 pt-1.5 text-sm leading-6"
            >
              <div style={{ transform: `translateY(-${inputScrollTop}px)` }} className="whitespace-pre-wrap [overflow-wrap:break-word]">
                <span className="invisible">{displayValue}</span>
                <span className="text-muted-foreground/55">{ghost}</span>
                <kbd className="ml-1.5 inline-flex h-4 shrink-0 items-center rounded border border-border bg-muted px-1 align-middle font-sans text-[10px] leading-none text-muted-foreground">Tab</kbd>
              </div>
            </div>
          ) : null}
        </div>
      </div>      {/* The list rises a few px out of the input as it fades in, and drops
          back faster. Focus stays in the input, which drives it with the arrow
          keys. As you filter, its top edge glides (the list is anchored at its
          bottom, above the input), leaving rows fade and the rest slide into
          place, instead of the edge and rows jumping. */}
      <AnimatePresence initial={false}>
        {slashOpen ? (
          <motion.div
            key="commands"
            initial={false}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={
              reduce
                ? { opacity: 0, pointerEvents: "none", transition: LIST_OUT }
                : { opacity: 0, y: 4, pointerEvents: "none", transition: LIST_OUT }
            }
            transition={LIST_IN}
            style={{ transformOrigin: "bottom left" }}
            className="absolute inset-x-0 bottom-full z-20 mb-2"
          >
            <ClipResizeFrame edge="top" contentClassName="p-2">
              <div
                id={listId}
                role="listbox"
                aria-label={t("commands")}
                className="relative max-h-60 overflow-y-auto overscroll-contain"
              >
                <AnimatePresence initial={false} mode="popLayout">
            {matches.map((command, index) => {
              const active = index === activeIndex;
              return (
                <motion.button
                  layout={reduce ? false : "position"}
                  initial={false}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0, transition: ROW_OUT }}
                  transition={ROW_MOVE}
                  key={command.value}
                  id={optionId(command.value)}
                  type="button"
                  role="option"
                  aria-selected={active}
                  tabIndex={-1}
                  onPointerMove={() => {
                    if (active) return;
                    setGlide(true);
                    moveTo(command.value);
                  }}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => pickCommand(command)}
                  className={cn(MENU_ITEM_CLASS, "cursor-default gap-2.5 text-foreground")}
                >
                  {active ? (
                    <MenuItemHighlight
                      layoutId={`${baseId}-command-highlight`}
                      reduce={reduce}
                      instant={!glide}
                    />
                  ) : null}
                  {command.icon ? (
                    <span
                      aria-hidden="true"
                      className="flex shrink-0 text-muted-foreground [&_svg]:size-4"
                    >
                      {command.icon}
                    </span>
                  ) : null}
                  <span className="shrink-0">{command.label}</span>
                  {command.description ? (
                    <span className="min-w-0 truncate text-xs text-muted-foreground">
                      {command.description}
                    </span>
                  ) : null}
                  <span className="ml-auto shrink-0 font-mono text-xs text-muted-foreground/70">
                    /{command.value}
                  </span>
                </motion.button>
              );
            })}
                </AnimatePresence>
              </div>
            </ClipResizeFrame>
          </motion.div>
        ) : null}
      </AnimatePresence>

      <div className="mt-1 flex min-h-8 items-center gap-1">
        {actions.length ? (
          // The library menu: arrow keys and typeahead, a highlight that
          // glides between rows, and no animation when the keyboard opens it.
          <DropdownMenu open={actionsOpen} onOpenChange={setActionsOpen}>
            <Tooltip content={t("addToPrompt")} side="top">
              <AddButton
                open={actionsOpen}
                reduce={reduce}
                disabled={disabled || blocked}
                aria-label={t("addToPrompt")}
              />
            </Tooltip>
            <DropdownMenuContent side="top" align="start" sideOffset={8} className="w-72">
              {actions.map((action) => (
                <DropdownMenuItem
                  key={action.value}
                  disabled={action.disabled}
                  onSelect={() => onAction?.(action.value)}
                  textValue={typeof action.label === "string" ? action.label : undefined}
                  className="items-start"
                >
                  {action.icon ? (
                    <span aria-hidden="true" className="mt-0.5 flex shrink-0">
                      {action.icon}
                    </span>
                  ) : null}
                  {/* One line each: a menu row is read at a glance. */}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{action.label}</span>
                    {action.description ? (
                      <span className="block truncate text-xs leading-4 text-muted-foreground">
                        {action.description}
                      </span>
                    ) : null}
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        {leadingAction}
        {models.length ? (
          // The same menu as the plus: a model is a pick from a short list,
          // with the check at the end of the chosen row.
          <DropdownMenu open={modelsOpen} onOpenChange={setModelsOpen}>
            <DropdownMenuTrigger disabled={disabled || blocked}>
              <button
                type="button"
                disabled={disabled || blocked}
                className="inline-flex h-8 min-w-0 max-w-52 items-center gap-1.5 rounded-full px-3 text-xs text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground   disabled:pointer-events-none data-[state=open]:bg-foreground/[0.06] data-[state=open]:text-foreground"
              >
                {currentModel?.icon ? (
                  <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center [&_svg]:size-3.5">
                    {currentModel.icon}
                  </span>
                ) : null}
                <span className="truncate">{currentModel?.label ?? t("chooseModel")}</span>
                <motion.span
                  aria-hidden="true"
                  animate={{ rotate: modelsOpen ? 180 : 0 }}
                  transition={reduce ? { duration: 0 } : SPRING_SWAP}
                  className="flex shrink-0"
                >
                  <ChevronDown className="size-3.5" />
                </motion.span>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start" sideOffset={8} className="w-56">
              <DropdownMenuRadioGroup value={currentModelValue ?? ""} onValueChange={setModel}>
                {models.map((option) => (
                  <DropdownMenuRadioItem
                    key={option.value}
                    value={option.value}
                    disabled={option.disabled}
                    closeOnSelect
                    textValue={typeof option.label === "string" ? option.label : undefined}
                  >
                    {option.icon ? (
                      <span aria-hidden="true" className="flex shrink-0">
                        {option.icon}
                      </span>
                    ) : null}
                    <span className="min-w-0 truncate">{option.label}</span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}

        <span className="relative ml-auto flex">
          <Tooltip content={showStop ? t("stop") : t("send")} side="top">
            <Button
              type={showStop ? "button" : "submit"}
              size="icon"
              disabled={showStop ? !onStop : !canSubmit}
              aria-label={showStop ? t("stop") : t("send")}
              onClick={showStop ? onStop : undefined}
              className={cn(
                "size-8 rounded-full",
                // Nothing to send: a quiet gray chip, not a dimmed primary. It
                // lights up the moment there is a prompt.
                !showStop && !canSubmit && "bg-foreground/[0.06] text-muted-foreground disabled:opacity-100",
              )}
            >
              <AnimatePresence initial={false} mode="popLayout">
                <motion.span
                  key={showStop ? "stop" : "send"}
                  // A little blur melts the arrow into the square, so the swap
                  // reads as one icon changing rather than two crossing.
                  initial={reduce ? { opacity: 1 } : { opacity: 0, y: 3, scale: 0.85 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={reduce ? { opacity: 0 } : { opacity: 0, y: -3, scale: 0.85 }}
                  transition={reduce ? { duration: 0 } : SPRING_SWAP}
                  className="grid place-items-center"
                >
                  {showStop ? (
                    <Square className="size-3 fill-current" />
                  ) : (
                    <ArrowUp className="size-4" />
                  )}
                </motion.span>
              </AnimatePresence>
            </Button>
          </Tooltip>
          {/* While the agent works, a thin arc circles the button. It spins by CSS (compositor
              transform, no JS timer), and stays while background sub-agents still run even after
              the main turn has ended. */}
          {showStop || working ? <WorkingArc /> : null}
        </span>
      </div>
    </form>
  );
}

/**
 * The plus that opens the add menu. Its own component so the tooltip around it
 * and the menu trigger inside both reach the button: the plus turns into a
 * cross while the menu is open.
 */
function AddButton({
  open,
  reduce,
  ...props
}: ComponentProps<typeof Button> & { open: boolean; reduce: boolean }) {
  return (
    <DropdownMenuTrigger disabled={props.disabled}>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        {...props}
        className="size-8 rounded-full data-[state=open]:bg-foreground/[0.06] data-[state=open]:text-foreground"
      >
        <motion.span
          aria-hidden="true"
          animate={{ rotate: open ? 45 : 0 }}
          transition={reduce ? { duration: 0 } : SPRING_SWAP}
          className="flex"
        >
          <Plus className="size-4" />
        </motion.span>
      </Button>
    </DropdownMenuTrigger>
  );
}

/**
 * The thin arc that marks a working button. The rotation is a CSS keyframe (transform only), so
 * it stays cheap and never writes SVG attributes each frame the way the old JS motion loop did;
 * it turns once a second, as Tailwind's `animate-spin` does and as the loop it replaced did.
 */
function WorkingArc() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 40 40"
      className="pointer-events-none absolute -inset-1 size-10 animate-spin text-primary motion-reduce:animate-none"
    >
      <circle cx="20" cy="20" r="19" fill="none" stroke="currentColor" strokeOpacity={0.15} strokeWidth={1.5} />
      <circle
        cx="20"
        cy="20"
        r="19"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeDasharray="30 90"
      />
    </svg>
  );
}
