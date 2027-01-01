"use client";
// beui.dev/components/motion/select/default

import { Check, ChevronDown } from "lucide-react";
import {
  AnimatePresence,
  animate,
  type MotionValue,
  motion,
  useMotionValue,
  useMotionValueEvent,
  useReducedMotion,
  useTransform,
  type Variants,
} from "motion/react";
import {
  Children,
  createContext,
  isValidElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { MENU_ITEM_CLASS, MenuItemHighlight } from "@/components/motion/menu/menu-item-highlight";
import { EASE_OUT } from "@/lib/ease";
import { type DismissReason, useDismiss } from "@/lib/hooks/use-dismiss";
import { type ListboxRow, useListbox } from "@/lib/hooks/use-listbox";
import { useSound } from "@/lib/sound";
import { closeSound } from "@/lib/sounds/close";
import { openSound } from "@/lib/sounds/open";
// registry 安装时把这条 import 写成了自引用（@/components/motion/select），导致 TS2303/TS2459；
// 声音模块实际在 src/lib/sounds/select.ts，这里改回正确路径。
import { selectSound } from "@/lib/sounds/select";
import { cn } from "@/lib/utils";

// One progress value drives the surface, gap, corners and chevron. This short
// spring suits the full reveal distance; each reader clamps its small internal
// overshoot, so all visible endpoints settle together. Rows share a short
// reveal so long lists have no late entries.
// Nexon: no unfold animation on open. The registry's spring settles for ~0.3 s and reads as lag on
// every select; the panel appears on the click's own frame, and only the exit still folds.
// Exits are faster than entrances: the panel folds back on a short ease.
const UNFOLD_EXIT = { duration: 0.15, ease: EASE_OUT } as const;
// Opened or closed from the keyboard: no motion at all.
const INSTANT = { duration: 0 } as const;
// The trigger's label rolls when the value changes: the old one rises out,
// faster than the new one rises in, with a 2px blur that hides the overlap.
const LABEL_IN = { duration: 0.18, ease: EASE_OUT } as const;
const LABEL_OUT = { duration: 0.12, ease: EASE_OUT } as const;
// The trigger is a pill (half its h-10 height). The panel is rounded-2xl, the
// radius every floating list in the library uses.
const TRIGGER_RADIUS = 20;
const PANEL_RADIUS = 16;
// How far the open panel sits from the trigger once it has pulled away.
const GAP = 8;
// The surface starts as a thin lip flush against the trigger's edge.
const LIP = 8;
// Past this many options the rows are drawn without their own reveal. A provider can list hundreds
// of models; one motion component per row costs more to mount and to paint than the reveal is
// worth, and the panel's own unfold still carries the entrance.
const PLAIN_ROWS_FROM = 40;
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

// `custom` is the instant flag: rows of a list opened from the keyboard are
// simply there, like the panel around them.
const ITEM_VARIANTS: Variants = {
  // A shared short reveal keeps late rows in long, scrolled lists ready with
  // the surface. Per-index staggering can delay visible rows by over a second.
  hidden: (instant = false) => ({
    opacity: 0,
    y: -4,
    transition: instant ? INSTANT : { duration: 0.08, ease: EASE_OUT },
  }),
  show: (instant = false) => ({
    opacity: 1,
    y: 0,
    transition: instant ? INSTANT : { duration: 0.12, ease: EASE_OUT },
  }),
};

type Placement = "bottom" | "top";

interface SelectContextValue {
  value: string | undefined;
  open: boolean;
  /** `instant` skips the unfold: the keyboard asked for it. */
  setOpen: (open: boolean, quiet?: boolean, instant?: boolean) => void;
  select: (value: string, instant?: boolean) => void;
  register: (value: string, label: string, disabled: boolean) => void;
  unregister: (value: string) => void;
  labelFor: (value: string | undefined) => string | undefined;
  rows: ListboxRow[];
  /** Closes the panel; focus inside it returns to the trigger. */
  close: (quiet?: boolean, instant?: boolean) => void;
  /** Whether the latest open or close skips its animation. */
  instant: boolean;
  /**
   * Set while a pick of this select's own is being drawn. A value that arrives from outside (a
   * parent loading, another profile selected) draws in place; only the person's own pick rolls.
   */
  picked: { current: boolean };
  reduce: boolean;
  progress: MotionValue<number>;
  triggerId: string;
  listId: string;
  disabled: boolean;
  placement: Placement;
  setPlacement: (p: Placement) => void;
}

const SelectContext = createContext<SelectContextValue | null>(null);
// The active option (resolved during render by the content), whether its
// highlight glides (after the pointer) or jumps (after a key), and how a
// pointer resting on an option makes it the active one.
interface ActiveOption {
  activeId: string | undefined;
  glide: boolean;
  setActive: (id: string) => void;
}
const ActiveOptionContext = createContext<ActiveOption>({
  activeId: undefined,
  glide: true,
  setActive: () => {},
});
// Set by the content for a list long enough to drop the per-row reveal.
const PlainRowsContext = createContext(false);

function useSelectContext(component: string) {
  const ctx = useContext(SelectContext);
  if (!ctx) throw new Error(`${component} must be used within <Select>`);
  return ctx;
}

export interface SelectProps {
  /** The selected value, for controlled use. */
  value?: string;
  /** The initial value when uncontrolled. */
  defaultValue?: string;
  /** Called with the new value when an option is picked. */
  onValueChange?: (value: string) => void;
  /**
   * Controlled open state of the panel. A layout that stacks selects can hold
   * this to keep exactly one panel open - the panel is absolutely positioned
   * inside its field, so two open at once paint over each other's options.
   */
  open?: boolean;
  /** Uncontrolled initial open state. Default false. */
  defaultOpen?: boolean;
  /**
   * Fires whenever the panel opens or closes. The panel is absolutely
   * positioned inside the field, so a layout that stacks selects has to know
   * which one is open to paint it above its neighbours.
   */
  onOpenChange?: (open: boolean) => void;
  /** Disables the trigger so the panel cannot open. Default: false */
  disabled?: boolean;
  /** Play open and close swishes and a select on a pick. Off by default; a `SoundProvider` can mute it app-wide. */
  sound?: boolean;
  /**
   * When the value change is revealed by an outer transition (e.g. a theme switch), close the
   * panel at once and update the trigger label in place instead of playing its own roll/fold.
   */
  instantCommit?: boolean;
  /** Classes merged onto the root element. */
  className?: string;
  children: ReactNode;
}

// The options as their elements declare them, read without mounting them. A closed panel keeps no
// option DOM, so the trigger's label and the keyboard's rows cannot wait for the options to
// register themselves.
function declaredOptions(
  children: ReactNode,
): Map<string, { label: string; disabled: boolean }> {
  const found = new Map<string, { label: string; disabled: boolean }>();
  const walk = (nodes: ReactNode) => {
    Children.forEach(nodes, (node) => {
      if (!isValidElement(node)) return;
      const props = node.props as {
        value?: unknown;
        label?: unknown;
        disabled?: unknown;
        children?: ReactNode;
      };
      if (node.type === SelectItem && typeof props.value === "string") {
        found.set(props.value, {
          label:
            typeof props.label === "string"
              ? props.label
              : typeof props.children === "string"
                ? props.children
                : props.value,
          disabled: props.disabled === true,
        });
        return;
      }
      if (props.children !== undefined) walk(props.children);
    });
  };
  walk(children);
  return found;
}

export function Select({
  value,
  defaultValue,
  onValueChange,
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  disabled = false,
  sound = false,
  instantCommit = false,
  className,
  children,
}: SelectProps) {
  const reduce = useReducedMotion() ?? false;
  const baseId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const [internal, setInternal] = useState(defaultValue);
  const [labels, setLabels] = useState<
    Map<string, { label: string; disabled: boolean }>
  >(new Map());
  const [placement, setPlacement] = useState<Placement>("bottom");
  const [instant, setInstant] = useState(false);
  const picked = useRef(false);
  const declared = useMemo(() => declaredOptions(children), [children]);

  const controlled = value !== undefined;
  const current = controlled ? value : internal;
  const openControlled = openProp !== undefined;
  const open = openControlled ? openProp : internalOpen;
  const progress = useMotionValue(open ? 1 : 0);

  const playOpen = useSound(openSound, { enabled: sound });
  const playClose = useSound(closeSound, { enabled: sound });
  const playSelect = useSound(selectSound, { enabled: sound });

  // `quiet` skips the close sweep when a pick already made its own sound.
  const setOpen = useCallback(
    (next: boolean, quiet = false, now = false) => {
      if (next !== open) {
        if (!quiet) {
          if (next) playOpen();
          else playClose();
        }
        setInstant(now);
      }
      if (!openControlled) setInternalOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange, openControlled, open, playOpen, playClose],
  );

  // The panel turns inert as it closes, which would drop focus held inside it
  // on the page body. Hand it back to the trigger before that happens.
  const close = useCallback(
    (quiet = false, now = false) => {
      const trigger = document.getElementById(`${baseId}-trigger`);
      if (
        rootRef.current?.contains(document.activeElement) &&
        document.activeElement !== trigger
      )
        trigger?.focus();
      setOpen(false, quiet, now);
    },
    [baseId, setOpen],
  );

  const select = useCallback(
    (next: string, now = false) => {
      playSelect();
      if (instantCommit) {
        // Close immediately (instant=true drops exit) and update the label in place; React's
        // batched commit on this click finishes before the browser captures the old snapshot.
        close(true, true);
        picked.current = false;
        if (!controlled) setInternal(next);
        onValueChange?.(next);
        return;
      }
      picked.current = true;
      if (!controlled) setInternal(next);
      onValueChange?.(next);
      close(true, now);
    },
    [controlled, onValueChange, close, playSelect, instantCommit],
  );

  // Options written as elements already told us their names, so they never register. An option the
  // scan cannot see (one rendered by a component of its own) registers while it is mounted; its
  // last known name stays for the trigger after the panel has closed, and it leaves the keyboard's
  // rows with the panel.
  const declaredRef = useRef(declared);
  declaredRef.current = declared;
  const [mounted, setMounted] = useState<Set<string>>(() => new Set());
  const register = useCallback((v: string, label: string, disabled: boolean) => {
    if (declaredRef.current.has(v)) return;
    setLabels((m) => {
      const entry = m.get(v);
      if (entry?.label === label && entry.disabled === disabled) return m;
      return new Map(m).set(v, { label, disabled });
    });
    setMounted((s) => (s.has(v) ? s : new Set(s).add(v)));
  }, []);
  const unregister = useCallback((v: string) => {
    if (declaredRef.current.has(v)) return;
    setMounted((s) => {
      if (!s.has(v)) return s;
      const next = new Set(s);
      next.delete(v);
      return next;
    });
  }, []);

  // Reduced motion has no travel, so the progress only carries a short fade.
  useEffect(() => {
    const animation = animate(
      progress,
      open ? 1 : 0,
      // Nexon: the panel arrives on the click's own frame. The registry's unfold animation paints a
      // clipped, shadowed panel for ~0.3 s and reads as lag on every select; a list of options has
      // no reason to grow.
      instant || open ? INSTANT : UNFOLD_EXIT,
    );
    return () => animation.stop();
  }, [open, progress, reduce, instant]);

  // Escape hands focus back to the trigger and closes at once; an outside
  // press leaves focus where the press put it and folds the panel away.
  const dismiss = useCallback(
    (reason: DismissReason) => (reason === "escape" ? close(false, true) : setOpen(false)),
    [close, setOpen],
  );
  useDismiss(open, dismiss, rootRef);

  const rows = useMemo(
    () => [
      ...Array.from(declared, ([id, entry]) => ({
        id,
        label: entry.label,
        disabled: entry.disabled,
      })),
      // What registered itself and is on screen now; a name that left with the panel is no row.
      ...Array.from(labels).flatMap(([id, entry]) => (mounted.has(id)
        ? [{ id, label: entry.label, disabled: entry.disabled }]
        : [])),
    ],
    [declared, labels, mounted],
  );

  const ctx = useMemo<SelectContextValue>(
    () => ({
      value: current,
      open,
      setOpen,
      select,
      register,
      unregister,
      labelFor: (v) =>
        v === undefined
          ? undefined
          : (declared.get(v)?.label ?? labels.get(v)?.label),
      rows,
      close,
      instant,
      picked,
      reduce,
      progress,
      triggerId: `${baseId}-trigger`,
      listId: `${baseId}-list`,
      disabled,
      placement,
      setPlacement,
    }),
    [
      current,
      open,
      setOpen,
      select,
      register,
      unregister,
      labels,
      declared,
      rows,
      close,
      instant,
      picked,
      reduce,
      progress,
      baseId,
      disabled,
      placement,
    ],
  );

  return (
    <SelectContext.Provider value={ctx}>
      <div ref={rootRef} className={cn("relative", className)}>
        {children}
      </div>
    </SelectContext.Provider>
  );
}

export interface SelectTriggerProps {
  /** Classes merged onto the trigger button. */
  className?: string;
  children: ReactNode;
  /** The trigger's accessible name: a settings row keeps its label as a sibling, so nothing else names the control. */
  "aria-label"?: string;
  /** Id of the element naming the control, when the name is visible elsewhere. */
  "aria-labelledby"?: string;
  /** A stable hook for tests, since the wording of the name changes with the language. */
  "data-testid"?: string;
  /**
   * The settings rows' size: 32px tall with 8px corners, like their other fields, instead of the
   * library's 40px pill.
   * design-exception: diverges from beUI / 触发条件：beUI 给 SelectTrigger 提供 size 变体时 / 何时回来：换回 registry 版本并删掉这个开关
   */
  compact?: boolean;
}

export function SelectTrigger({ className, children, compact = false, ...aria }: SelectTriggerProps) {
  const ctx = useSelectContext("SelectTrigger");
  const isTop = ctx.placement === "top";
  const radius = compact ? 8 : TRIGGER_RADIUS;
  // The edge facing the panel flattens while the panel is attached to it and
  // rounds back as the panel pulls away - the two pinch apart - on the same
  // curve the panel moves on. The far edge stays rounded.
  const nearRadius = useTransform(
    ctx.progress,
    [0, 0.2, 0.4, 1],
    [radius, 0, 0, radius],
  );
  const rotate = useTransform(ctx.progress, (p) =>
    ctx.reduce ? (ctx.open ? 180 : 0) : Math.min(1, Math.max(0, p)) * 180,
  );
  return (
    <motion.button
      type="button"
      id={ctx.triggerId}
      {...aria}
      disabled={ctx.disabled}
      aria-haspopup="listbox"
      aria-expanded={ctx.open}
      aria-controls={ctx.listId}
      // `detail` is 0 for a click the keyboard made (Enter, Space): no unfold.
      onClick={(event) => ctx.setOpen(!ctx.open, false, event.detail === 0)}
      onKeyDown={(event) => {
        if (
          !ctx.open &&
          (event.key === "ArrowDown" || event.key === "ArrowUp")
        ) {
          event.preventDefault();
          ctx.setOpen(true, false, true);
        }
      }}
      style={{
        borderTopLeftRadius: ctx.reduce || !isTop ? radius : nearRadius,
        borderTopRightRadius: ctx.reduce || !isTop ? radius : nearRadius,
        borderBottomLeftRadius: ctx.reduce || isTop ? radius : nearRadius,
        borderBottomRightRadius: ctx.reduce || isTop ? radius : nearRadius,
      }}
      className={cn(
        "relative z-10 flex w-full items-center justify-between gap-2 border border-border bg-background text-foreground outline-none transition-colors",
        // A hover is the same soft ink wash as a button's, with a middle-weight border.
        "hover:border-border-hover hover:bg-hover disabled:pointer-events-none disabled:opacity-50",
        compact
          ? "h-8 px-2.5 text-body  "
          : "h-10 px-4 text-sm  ",
        className,
      )}
    >
      {children}
      <motion.span
        aria-hidden
        style={{ rotate }}
        className="text-muted-foreground"
      >
        <ChevronDown className="h-4 w-4" />
      </motion.span>
    </motion.button>
  );
}

export interface SelectValueProps {
  /** Text shown while nothing is selected. Default: "Select" */
  placeholder?: string;
  /** Classes merged onto the label wrapper. */
  className?: string;
}

export function SelectValue({ placeholder, className }: SelectValueProps) {
  const ctx = useSelectContext("SelectValue");
  const label = ctx.labelFor(ctx.value);
  const text = label ?? placeholder ?? "Select";
  // The key decides whether the label rolls: a new key makes the old label leave and the new one
  // rise in. Only the person's own pick takes one; a value that arrives from outside (the list
  // loading, another profile selected, a page restoring its state) keeps the key it had, so its
  // text is drawn in place, the way a switch is.
  const own = ctx.picked.current;
  const rolled = useRef({ text, id: 0 });
  if (own && rolled.current.text !== text) rolled.current = { text, id: rolled.current.id + 1 };
  useEffect(() => {
    ctx.picked.current = false;
  });
  // A pick from the keyboard swaps the label at once; reduced motion keeps a
  // short crossfade without the travel.
  const still = ctx.instant || ctx.reduce;
  const swap = ctx.instant ? INSTANT : ctx.reduce ? { duration: 0.12 } : LABEL_IN;
  // Both labels share one grid cell, so the outgoing one never takes space
  // or moves the chevron, and both truncate the same way.
  return (
    <span className={cn("grid min-w-0 flex-1 overflow-hidden text-left", className)}>
      <AnimatePresence initial={false}>
        <motion.span
          key={rolled.current.id}
          initial={still ? { opacity: 0 } : { opacity: 0, y: "70%" }}
          animate={{ opacity: 1, y: "0%" }}
          exit={
            still
              ? { opacity: 0, transition: swap }
              : { opacity: 0, y: "-70%", transition: LABEL_OUT }
          }
          transition={swap}
          className={cn(
            "col-start-1 row-start-1 block truncate",
            label ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {text}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

export interface SelectContentProps {
  /** Classes merged onto the options panel. */
  className?: string;
  children: ReactNode;
}

export function SelectContent({ className, children }: SelectContentProps) {
  const ctx = useSelectContext("SelectContent");
  const panelRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  /** The most height the panel may take on the side it opened: the room inside the nearest clipping container. */
  const [room, setRoom] = useState(256);
  const { open, progress, reduce, setPlacement } = ctx;
  const { activeId, onKeyDown, moveTo } = useListbox({
    open,
    rows: ctx.rows,
    selected: ctx.value,
    list: panelRef,
  });
  const [glide, setGlide] = useState(true);
  const active = useMemo<ActiveOption>(
    () => ({ activeId, glide, setActive: moveTo }),
    [activeId, glide, moveTo],
  );

  // A closed panel carries no options: a provider can list hundreds of models, and a hidden row
  // still costs its element, its motion component and its registration. The options mount when the
  // panel first opens and leave again once it has folded away. The hidden outer footprint is
  // collapsed after exit so it cannot extend page scrolling; opening restores the full box before
  // measurement or focus, and neither layout change is animated.
  const [exiting, setExiting] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (!open) setExiting(true);
  }
  // When `instant` is set (keyboard pick or an outer theme reveal), skip the exit phase entirely
  // so the panel is already out of the DOM when the browser captures the old snapshot.
  const present = open || (exiting && !ctx.instant);
  useMotionValueEvent(progress, "animationComplete", () => {
    if (progress.get() === 0) setExiting(false);
  });

  useLayoutEffect(() => {
    const node = panelRef.current;
    if (!node || !present) return;
    const measure = () => setHeight(node.offsetHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [present]);

  // On open, pick the side with more room and cap the panel to the room that actually exists there.
  // A scroll container (the settings page, for one) clips a panel that reaches past its edge, so
  // checking the window alone is not enough: flip up when below is short, and let a long list
  // scroll inside whatever room the chosen side has.
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = document.getElementById(ctx.triggerId);
    const node = panelRef.current;
    if (!trigger || !node) return;
    const rect = trigger.getBoundingClientRect();
    let top = 0;
    let bottom = window.innerHeight;
    for (let el = trigger.parentElement; el; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (style.overflowY !== "visible") {
        const box = el.getBoundingClientRect();
        top = Math.max(top, box.top);
        bottom = Math.min(bottom, box.bottom);
        break;
      }
    }
    const natural = Math.min(node.scrollHeight || node.offsetHeight, 256);
    const below = Math.max(0, bottom - rect.bottom - GAP - 8);
    const above = Math.max(0, rect.top - top - GAP - 8);
    const next = below < natural + 16 && above > below ? "top" : "bottom";
    setPlacement(next);
    setRoom(Math.max(48, Math.min(256, Math.floor(next === "top" ? above : below))));
  }, [open, ctx.triggerId, setPlacement, setRoom]);

  const isTop = ctx.placement === "top";
  const plain = ctx.rows.length >= PLAIN_ROWS_FROM;

  // Reveal a full-size panel from its near edge. No ancestor scales the list,
  // so rows, borders and shadow keep their natural thickness. The clip and
  // corner writes can paint; only the gap uses a transform. All read one
  // progress value, with no animated layout properties.
  const ready = height > 0 && !reduce;
  const fromY = ready ? (isTop ? GAP : -GAP) : 0;
  const detach = useTransform(progress, [0.4, 1], [0, 1]);
  const y = useTransform(detach, (d) => lerp(fromY, 0, d));
  const nearRadius = useTransform(detach, (d) => (ready ? PANEL_RADIUS * d : PANEL_RADIUS));
  const borderRadius = useTransform(nearRadius, (near) =>
    isTop
      ? `${PANEL_RADIUS}px ${PANEL_RADIUS}px ${near}px ${near}px`
      : `${near}px ${near}px ${PANEL_RADIUS}px ${PANEL_RADIUS}px`,
  );
  const clipPath = useTransform([progress, nearRadius], ([p, near]: number[]) => {
    if (!ready) return "none";
    // Clamp overshoot so the clip never extends into the trigger or exposes
    // overflowing children. At rest remove it so the native shadow is whole.
    const reveal = Math.min(1, Math.max(0, p));
    if (reveal === 1) return "none";
    const hidden = Math.max(0, (height - LIP) * (1 - reveal));
    const inset = isTop ? `${hidden}px 0 0 0` : `0 0 ${hidden}px 0`;
    const corners = isTop
      ? `${PANEL_RADIUS}px ${PANEL_RADIUS}px ${near}px ${near}px`
      : `${near}px ${near}px ${PANEL_RADIUS}px ${PANEL_RADIUS}px`;
    return `inset(${inset} round ${corners})`;
  });
  // The surface materialises over its first frames rather than popping in as
  // a lip; with reduced motion the fade is the whole entrance.
  const opacity = useTransform(progress, reduce ? [0, 1] : [0, 0.12], [0, 1]);

  return (
    <motion.div
      ref={panelRef}
      id={ctx.listId}
      role="listbox"
      aria-labelledby={ctx.triggerId}
      aria-hidden={!open}
      inert={!open}
      onKeyDown={(event) => {
        // Set before the key moves the active option, so its highlight jumps.
        setGlide(false);
        // Tab leaves the list from the trigger, so focus moves on to the
        // control after the select rather than into the closing panel.
        if (event.key === "Tab") ctx.close(false, true);
        else onKeyDown(event);
      }}
      onPointerMove={(event) => {
        if (event.pointerType !== "touch") setGlide(true);
      }}
      style={{
        visibility: present ? undefined : "hidden",
        maxHeight: present ? room : 0,
        borderWidth: present ? undefined : 0,
        y,
        clipPath,
        borderRadius,
        opacity,
        pointerEvents: open ? "auto" : "none",
        marginTop: isTop ? 0 : GAP,
        marginBottom: isTop ? GAP : 0,
      }}
      // flush against the trigger, then separates into its own rounded pill;
      // sits above or below depending on available space. A long list scrolls
      // inside the panel instead of growing past the window; the bar is
      // hidden, as on the other scrolling lists in the library.
      className={cn(
        // The same soft shadow as the menus, so floating lists read as one family. The panel sits
        // above stacked fields: a following combobox trigger uses z-20, and painting below it
        // would slice the open options across the next row's control.
        "absolute left-0 right-0 z-30 overflow-y-auto overscroll-contain border border-border bg-background shadow-[0_8px_24px_-8px_rgb(0_0_0/0.16)]",
        "[-ms-overflow-style:none] scrollbar-none [&::-webkit-scrollbar]:hidden",
        isTop ? "bottom-full" : "top-full",
        className,
      )}
    >
      <ActiveOptionContext.Provider value={active}>
        <PlainRowsContext.Provider value={plain}>
          <motion.div
            initial={false}
            animate={open ? "show" : "hidden"}
            className="p-2"
          >
            {present ? children : null}
          </motion.div>
        </PlainRowsContext.Provider>
      </ActiveOptionContext.Provider>
    </motion.div>
  );
}

export interface SelectItemProps {
  /** Value reported when this option is picked. */
  value: string;
  /** Prevents picking this option. Default: false */
  disabled?: boolean;
  /** Classes merged onto the option button. */
  className?: string;
  /**
   * The option's name on the trigger once it is picked. Needed when the option is not a plain
   * string — a row with a hint beside its name — which would otherwise show the raw value.
   */
  label?: string;
  children: ReactNode;
}

export function SelectItem({
  value,
  disabled = false,
  className,
  label: name,
  children,
}: SelectItemProps) {
  const ctx = useSelectContext("SelectItem");
  const { activeId, glide, setActive } = useContext(ActiveOptionContext);
  const plain = useContext(PlainRowsContext);
  const selected = ctx.value === value;
  const active = activeId === value;
  const label = name ?? (typeof children === "string" ? children : value);

  useLayoutEffect(() => {
    ctx.register(value, label, disabled);
  }, [ctx.register, value, label, disabled]);
  useLayoutEffect(() => () => ctx.unregister(value), [ctx.unregister, value]);

  const row = (
      <button
        type="button"
        role="option"
        aria-selected={selected}
        disabled={disabled}
        // One tab stop: the active option, which focus follows while open.
        tabIndex={active ? 0 : -1}
        data-listbox-id={value}
        // A resting pointer makes this the active option, so the highlight
        // follows the mouse the same way it follows the arrow keys.
        onPointerMove={(event) => {
          if (event.pointerType !== "touch" && !disabled && !active) setActive(value);
        }}
        // Enter or Space on the option (`detail` 0) closes without folding.
        onClick={(event) => ctx.select(value, event.detail === 0)}
        className={cn(
          MENU_ITEM_CLASS,
          "justify-between gap-2 text-foreground",
          "disabled:pointer-events-none disabled:opacity-50",
          className,
        )}
      >
        {/* One highlight for the whole list: it glides after the pointer and
            jumps after a key. The selected option is marked by its check. */}
        {active && !disabled ? (
          <MenuItemHighlight
            layoutId={`${ctx.listId}-highlight`}
            reduce={ctx.reduce}
            instant={!glide}
          />
        ) : null}
        <span className="flex min-w-0 flex-1 items-center gap-2">{children}</span>
        {selected ? <Check aria-hidden="true" className="h-3.5 w-3.5 shrink-0" /> : null}
      </button>
  );
  // A long list is simply there with its panel; only a short one reveals its rows.
  if (plain) return <div>{row}</div>;
  return (
    <motion.div custom={ctx.instant} variants={ctx.reduce ? undefined : ITEM_VARIANTS}>
      {row}
    </motion.div>
  );
}
