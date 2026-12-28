"use client";
// beui.dev/components/agents/chat-app

import { ArrowDown } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  type ComponentPropsWithRef,
  type Ref,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  PreviewRail,
  type PreviewRailItem,
} from "@/components/motion/preview-rail";
import { Tooltip } from "@/components/motion/tooltip";
import { EASE_OUT } from "@/lib/ease";
import { useMessages } from "@/lib/i18n";
import { buildRailGeometry, pickRailId, type RailGeometryIndex } from "@/lib/rail-geometry";
import { cn } from "@/lib/utils";
import { OverlayScrollbar } from "@/components/overlay-scrollbar";

// The jump button rises in from the bottom edge and drops back out, faster.
const JUMP_IN = { duration: 0.2, ease: EASE_OUT } as const;
const JUMP_OUT = { duration: 0.14, ease: EASE_OUT } as const;

export const messageScrollerMessages = {
  label: "Conversation",
  jumpToLatest: "Jump to latest",
  navigationLabel: "Message navigation",
  preview: "Message",
  goToUser: "Go to user message {index} of {total}",
  goToAssistant: "Go to assistant message {index} of {total}",
  goToMessage: "Go to conversation message {index} of {total}",
};

export type MessageScrollerMessages = typeof messageScrollerMessages;

const PREVIEW_TITLE_LENGTH = 56;
const PREVIEW_DESCRIPTION_LENGTH = 88;

function truncateMessageText(text: string, limit: number) {
  if (text.length <= limit) return text;
  const excerpt = text.slice(0, limit);
  const boundary = excerpt.lastIndexOf(" ");
  return `${excerpt.slice(0, boundary > limit * 0.65 ? boundary : limit).trim()}…`;
}

function getMessageText(message: HTMLElement) {
  const surface =
    message.querySelector<HTMLElement>('[data-slot="message-bubble-content"]') ??
    message.querySelector<HTMLElement>('[data-slot="message-content"]') ??
    message;
  return (surface.textContent ?? "").replace(/\s+/g, " ").trim();
}

function getMessagePreview(
  message: HTMLElement,
  emptyLabel: string,
  assistantResponse?: HTMLElement,
) {
  const text = getMessageText(message);
  if (!text) {
    return { label: emptyLabel, description: undefined };
  }

  if (text.length <= PREVIEW_TITLE_LENGTH) {
    const responseText = assistantResponse
      ? getMessageText(assistantResponse)
      : "";
    return {
      label: text,
      description: responseText
        ? truncateMessageText(responseText, PREVIEW_DESCRIPTION_LENGTH)
        : undefined,
    };
  }

  const titleExcerpt = text.slice(0, PREVIEW_TITLE_LENGTH);
  const titleBoundary = titleExcerpt.lastIndexOf(" ");
  const titleEnd =
    titleBoundary > PREVIEW_TITLE_LENGTH * 0.65
      ? titleBoundary
      : PREVIEW_TITLE_LENGTH;
  const label = `${text.slice(0, titleEnd).trim()}…`;
  const responseText = assistantResponse
    ? getMessageText(assistantResponse)
    : text.slice(titleEnd).trim();
  return {
    label,
    description: responseText
      ? truncateMessageText(responseText, PREVIEW_DESCRIPTION_LENGTH)
      : undefined,
  };
}

export interface MessageScrollerProps extends ComponentPropsWithRef<"div"> {
  /** Keep streamed output pinned while the reader remains near the end. */
  followOutput?: boolean;
  /** Distance from the end that still counts as following the output. */
  followThreshold?: number;
  /** Smoothly follow growing content. */
  smooth?: boolean;
  /**
   * Nexon: changes when a different conversation's rows have just been put on screen. The
   * transcript is then placed at its end at once, and following is switched back on: whether the
   * reader was following belongs to the conversation that was left, not to this one.
   */
  placementKey?: string | number;
  /**
   * Nexon: bumped when the person sends a message, so the transcript returns to its end and
   * follows the new turn even if they had scrolled up to read.
   */
  followKey?: number;
  /** Reports when the reader leaves or returns to the live edge. */
  onFollowChange?: (following: boolean) => void;
  /** Accessible label for the scrollable transcript. */
  label?: string;
  /** Marks the transcript as waiting for more streamed content. */
  busy?: boolean;
  /** Adds a compact rail for navigating between rendered Message rows. */
  navigation?: "rail";
  /** Which edge the navigation rail sits on when `navigation="rail"`. Default `"right"`. */
  navigationSide?: "left" | "right";
  /**
   * Nexon: which messages get a rail tick. "user" keeps the rail to the person's own messages,
   * which is what the conversation wants; the default is every Message.
   */
  railMessages?: "all" | "user";
  /** Shows a button back to the latest message once the reader scrolls up. Default true. */
  jumpButton?: boolean;
  /** Accessible label for the optional message navigation rail. */
  navigationLabel?: string;
  /** Classes merged onto the scrolling viewport. */
  viewportClassName?: string;
  /** Classes merged onto the log element that wraps the messages. */
  contentClassName?: string;
  /** Classes merged onto the navigation rail, used with `navigation="rail"`. */
  railClassName?: string;
  /** Ref to the scrolling viewport element. */
  viewportRef?: Ref<HTMLElement>;
  /** Extra props for the scrolling viewport. Its event handlers still run. */
  viewportProps?: Omit<
    ComponentPropsWithRef<"section">,
    "children" | "className" | "ref"
  >;
  /** Extra props for the log element that wraps the messages. */
  contentProps?: Omit<
    ComponentPropsWithRef<"div">,
    "children" | "className" | "ref"
  >;
  /** Override any built-in string. */
  labels?: Partial<MessageScrollerMessages>;
}

export function MessageScroller({
  followOutput = true,
  followThreshold = 56,
  smooth = true,
  placementKey,
  followKey,
  onFollowChange,
  label,
  busy,
  navigation,
  navigationSide = "right",
  railMessages = "all",
  jumpButton = true,
  navigationLabel,
  viewportClassName,
  contentClassName,
  railClassName,
  viewportRef: externalViewportRef,
  viewportProps,
  contentProps,
  className,
  children,
  labels,
  ...props
}: MessageScrollerProps) {
  const reduce = useReducedMotion() ?? false;
  const t = useMessages("messageScroller", messageScrollerMessages, labels);
  // Read by the stable rail sync so inline `labels` don't rebuild it each render.
  const tRef = useRef(t);
  const viewportRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const followingRef = useRef(followOutput);
  // Nexon: a conversation that has just been put on screen is held at its end until the reader
  // does something about the position; see the placement effect and `handleScroll`.
  const placingRef = useRef(false);
  const programmaticScrollRef = useRef(false);
  const scrollTimerRef = useRef<number | undefined>(undefined);
  const releaseFrameRef = useRef<number | undefined>(undefined);
  const lastScrollTopRef = useRef(0);
  const lastScrollHeightRef = useRef(0);
  const lastClientHeightRef = useRef(0);
  const frameRef = useRef<number | undefined>(undefined);
  const railFrameRef = useRef<number | undefined>(undefined);
  const activeRailFrameRef = useRef<number | undefined>(undefined);
  const railTimerRef = useRef<number | undefined>(undefined);
  const wakeHoldRef = useRef<(() => void) | null>(null);
  // Nexon: whether the transcript on screen was scrollable before the current conversation was
  // placed. A conversation that becomes scrollable after the blank page or a short conversation
  // grows its scroll area in from the bottom edge; one that was already scrollable simply swaps.
  const lastScrollableRef = useRef(false);
  const reduceRef = useRef(reduce);
  reduceRef.current = reduce;
  const railIdRef = useRef(new WeakMap<HTMLElement, string>());
  const railIdCounterRef = useRef(0);
  const railTargetsRef = useRef(new Map<string, HTMLElement>());
  const railGeometryRef = useRef<RailGeometryIndex | null>(null);
  const railPreviewRef = useRef(new WeakMap<HTMLElement, { label: string; description?: string }>());
  const railPreviewDirtyRef = useRef(true);
  const [railItems, setRailItems] = useState<PreviewRailItem[]>([]);
  const [activeRailId, setActiveRailId] = useState("");
  const [railOverflowing, setRailOverflowing] = useState(false);
  // Mirrors followingRef for rendering: the jump button shows while false.
  const [atLiveEdge, setAtLiveEdge] = useState(true);
  const {
    onScroll: onViewportScroll,
    onWheel: onViewportWheel,
    onTouchStart: onViewportTouchStart,
    onKeyDown: onViewportKeyDown,
    onPointerDown: onViewportPointerDown,
    ...restViewportProps
  } = viewportProps ?? {};

  const setViewportRef = useCallback(
    (node: HTMLElement | null) => {
      viewportRef.current = node;
      if (typeof externalViewportRef === "function") {
        externalViewportRef(node);
      } else if (externalViewportRef) {
        externalViewportRef.current = node;
      }
    },
    [externalViewportRef],
  );

  const setFollowing = useCallback(
    (next: boolean) => {
      if (followingRef.current === next) return;
      followingRef.current = next;
      setAtLiveEdge(next);
      onFollowChange?.(next);
    },
    [onFollowChange],
  );

  const updateActiveRailItem = useCallback(() => {
    if (navigation !== "rail") return;
    const viewport = viewportRef.current;
    const geometry = railGeometryRef.current;
    if (!viewport || !geometry || geometry.byTop.length === 0) return;

    const nearestId = pickRailId(geometry, {
      top: viewport.scrollTop,
      height: viewport.clientHeight,
      scrollHeight: viewport.scrollHeight,
      threshold: followThreshold,
    });
    setActiveRailId((current) =>
      current === nearestId ? current : nearestId,
    );
  }, [followThreshold, navigation]);

  const syncRailItems = useCallback(() => {
    if (navigation !== "rail") return;
    const content = contentRef.current;
    const viewport = viewportRef.current;
    if (!content || !viewport) return;

    // Nexon: `railMessages` decides which rows get a tick. A conversation draws one assistant
    // message per turn; with "user" the rail is the person's own messages only, while the preview
    // still looks at the whole list for the reply that follows one of them.
    const all = Array.from(
      content.querySelectorAll<HTMLElement>('[data-slot="message"]'),
    );
    // Single reverse pass computes the next assistant row for each user row in O(n).
    const nextAssistant = new Map<HTMLElement, HTMLElement>();
    let seenAssistant: HTMLElement | undefined;
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const node = all[i];
      if (node.dataset.from === "assistant") {
        seenAssistant = node;
      } else if (node.dataset.from === "user" && seenAssistant) {
        nextAssistant.set(node, seenAssistant);
      }
    }
    const messages = railMessages === "user"
      ? all.filter((message) => message.dataset.from === "user")
      : all;
    const targets = new Map<string, HTMLElement>();
    const refreshPreviews = !busy && railPreviewDirtyRef.current;
    const nextItems = messages.map((message, index) => {
      let id = railIdRef.current.get(message);
      if (!id) {
        railIdCounterRef.current += 1;
        id = `message-rail-${railIdCounterRef.current}`;
        railIdRef.current.set(message, id);
      }
      targets.set(id, message);
      const sender = message.dataset.from ?? "conversation";
      const assistantResponse = sender === "user" ? nextAssistant.get(message) : undefined;
      // While a reply streams, assistant text mutates on every frame. Reuse the last preview
      // until the turn settles instead of reading textContent for every message on each resize.
      // When idle, textContent is only read again after a structural, label or turn-end change.
      const cachedPreview = (busy || !refreshPreviews) ? railPreviewRef.current.get(message) : undefined;
      const preview = cachedPreview ?? getMessagePreview(
        message,
        tRef.current("preview"),
        assistantResponse,
      );
      if (!cachedPreview) railPreviewRef.current.set(message, preview);

      return {
        id,
        label: preview.label,
        description: preview.description,
        ariaLabel: tRef.current(
          sender === "user"
            ? "goToUser"
            : sender === "assistant"
              ? "goToAssistant"
              : "goToMessage",
          { index: index + 1, total: messages.length },
        ),
      };
    });

    railTargetsRef.current = targets;
    const viewportRect = viewport.getBoundingClientRect();
    const scrollTop = viewport.scrollTop;
    railGeometryRef.current = buildRailGeometry(
      [...targets].map(([id, element]) => {
        const rect = element.getBoundingClientRect();
        return { id, top: rect.top - viewportRect.top + scrollTop, height: rect.height };
      }),
    );
    setRailItems((current) => {
      const unchanged =
        current.length === nextItems.length &&
        current.every(
          (item, index) =>
            item.id === nextItems[index]?.id &&
            item.label === nextItems[index]?.label &&
            item.description === nextItems[index]?.description &&
            item.ariaLabel === nextItems[index]?.ariaLabel,
        );
      return unchanged ? current : nextItems;
    });
    setRailOverflowing(
      viewport.scrollHeight > viewport.clientHeight + 1 && messages.length > 1,
    );
    if (refreshPreviews) railPreviewDirtyRef.current = false;
  }, [navigation, railMessages, busy]);

  const scheduleActiveRailUpdate = useCallback(() => {
    if (navigation !== "rail" || activeRailFrameRef.current !== undefined) return;
    activeRailFrameRef.current = requestAnimationFrame(() => {
      activeRailFrameRef.current = undefined;
      updateActiveRailItem();
    });
  }, [navigation, updateActiveRailItem]);

  const syncRailItemsRef = useRef(syncRailItems);
  syncRailItemsRef.current = syncRailItems;
  const updateActiveRailItemRef = useRef(updateActiveRailItem);
  updateActiveRailItemRef.current = updateActiveRailItem;
  const scheduleRailSync = useCallback(() => {
    if (navigation !== "rail") return;
    if (railTimerRef.current !== undefined) return;
    // Coalesce burst mutations during streaming so the rail does not force layout every frame;
    // a running turn also settles less often than an idle edit. The timer reads the latest
    // callbacks so a busy -> idle change cannot run a stale sync.
    railTimerRef.current = window.setTimeout(() => {
      railTimerRef.current = undefined;
      if (railFrameRef.current !== undefined) {
        cancelAnimationFrame(railFrameRef.current);
        railFrameRef.current = undefined;
      }
      railFrameRef.current = requestAnimationFrame(() => {
        railFrameRef.current = undefined;
        syncRailItemsRef.current();
        updateActiveRailItemRef.current();
      });
    }, busy ? 360 : 180);
  }, [navigation, busy]);

  useLayoutEffect(() => {
    tRef.current = t;
    railPreviewDirtyRef.current = true;
    if (railTimerRef.current !== undefined) {
      window.clearTimeout(railTimerRef.current);
      railTimerRef.current = undefined;
    }
    if (railFrameRef.current !== undefined) {
      cancelAnimationFrame(railFrameRef.current);
      railFrameRef.current = undefined;
    }
    scheduleRailSync();
  }, [t, scheduleRailSync]);

  // A scroll this component started must not read as the reader scrolling
  // away. A smooth scroll can outlast any fixed guess, so the flag clears on
  // `scrollend`; the timer is the fallback where that event doesn't exist.
  const releaseAfterScroll = useCallback(
    (viewport: HTMLElement, behavior: ScrollBehavior) => {
      if (scrollTimerRef.current) window.clearTimeout(scrollTimerRef.current);
      if (releaseFrameRef.current) cancelAnimationFrame(releaseFrameRef.current);
      const release = () => {
        programmaticScrollRef.current = false;
        viewport.removeEventListener("scrollend", release);
        if (scrollTimerRef.current) window.clearTimeout(scrollTimerRef.current);
        if (releaseFrameRef.current) cancelAnimationFrame(releaseFrameRef.current);
      };
      if (behavior !== "smooth") {
        // Keep `programmaticScrollRef` guarded across the current rendering frame so any async
        // browser `scroll` event queued by an instant `scrollTo` cannot falsely clear `following`.
        if (typeof requestAnimationFrame === "function") {
          releaseFrameRef.current = requestAnimationFrame(() => {
            scrollTimerRef.current = window.setTimeout(release, 0);
          });
        } else {
          scrollTimerRef.current = window.setTimeout(release, 0);
        }
        return;
      }
      const hasScrollEnd = "onscrollend" in window;
      if (hasScrollEnd) viewport.addEventListener("scrollend", release);
      scrollTimerRef.current = window.setTimeout(release, hasScrollEnd ? 1200 : 320);
    },
    [],
  );

  const scrollToEnd = useCallback(
    (behavior: ScrollBehavior) => {
      const viewport = viewportRef.current;
      if (!viewport) return;

      programmaticScrollRef.current = true;
      if (typeof viewport.scrollTo === "function") {
        viewport.scrollTo({ top: viewport.scrollHeight, behavior });
      } else {
        viewport.scrollTop = viewport.scrollHeight;
      }
      lastScrollTopRef.current = viewport.scrollTop;
      lastScrollHeightRef.current = viewport.scrollHeight;
      lastClientHeightRef.current = viewport.clientHeight;
      releaseAfterScroll(viewport, behavior);
    },
    [releaseAfterScroll],
  );

  const handleScroll = useCallback(() => {
    const viewport = viewportRef.current;
    // Ignore scroll events while the viewport has zero height (e.g. minimized window).
    if (!viewport || programmaticScrollRef.current || viewport.clientHeight === 0) return;

    const nextTop = viewport.scrollTop;
    const nextHeight = viewport.scrollHeight;
    const nextClientHeight = viewport.clientHeight;
    const prevTop = lastScrollTopRef.current;
    const prevHeight = lastScrollHeightRef.current;
    const prevClientHeight = lastClientHeightRef.current;
    lastScrollTopRef.current = nextTop;
    lastScrollHeightRef.current = nextHeight;
    lastClientHeightRef.current = nextClientHeight;

    const distance = nextHeight - nextTop - nextClientHeight;
    const scrolledUp = nextTop < prevTop - 1;

    // Nexon: while a conversation that was just placed or jumped on send is held at its end,
    // browser layout/anchoring scroll events without upward movement must not switch following off.
    if (placingRef.current) {
      if (!scrolledUp) {
        scheduleActiveRailUpdate();
        return;
      }
      placingRef.current = false;
    }

    // Content growing below (e.g. TurnProgress or reply mounting) or viewport shrinking before
    // ResizeObserver runs must not detach following when the reader did not scroll up.
    if (
      distance > followThreshold
      && !scrolledUp
      && followingRef.current
      && (nextHeight > prevHeight + 1 || nextClientHeight < prevClientHeight - 1)
    ) {
      scrollToEnd("auto");
      scheduleActiveRailUpdate();
      return;
    }

    setFollowing(distance <= followThreshold);
    scheduleActiveRailUpdate();
  }, [followThreshold, scrollToEnd, setFollowing, scheduleActiveRailUpdate]);

  const leaveLiveEdge = useCallback(
    (pauseFollowing = false) => {
      programmaticScrollRef.current = false;
      // Nexon: the reader has done something about the position, so the hold ends here.
      placingRef.current = false;
      const viewport = viewportRef.current;
      if (pauseFollowing && viewport && viewport.scrollHeight > viewport.clientHeight + 1) {
        setFollowing(false);
      }
    },
    [setFollowing],
  );

  useLayoutEffect(() => {
    followingRef.current = followOutput;
    if (!followOutput) return;

    frameRef.current = requestAnimationFrame(() => scrollToEnd("auto"));
    return () => {
      if (frameRef.current) cancelAnimationFrame(frameRef.current);
    };
  }, [followOutput, scrollToEnd]);

  // Nexon: rows that have just been put on screen for another conversation are placed at the end
  // here, in the same commit that drew them, and following is switched back on with them. Left to
  // the resize observer the placement would wait for a frame and would not happen at all when the
  // reader had scrolled up in the conversation before, or when the new rows came out as tall as
  // the old ones. The hold lasts until the reader does something about the position. A registry
  // sync would drop this; it is why the block is written out here.
  useLayoutEffect(() => {
    if (placementKey === undefined) return;
    railTargetsRef.current.clear();
    railGeometryRef.current = null;
    setActiveRailId("");
    followingRef.current = true;
    placingRef.current = true;
    setAtLiveEdge(true);
    scrollToEnd("auto");
    const viewport = viewportRef.current;
    if (viewport && viewport.clientHeight > 0) {
      const scrollable = viewport.scrollHeight > viewport.clientHeight + 1;
      if (scrollable && !lastScrollableRef.current && !reduceRef.current && typeof viewport.animate === "function") {
        viewport.animate(
          [
            { opacity: 0, clipPath: "inset(100% 0 0 0)" },
            { opacity: 1, clipPath: "inset(0 0 0 0)" },
          ],
          { duration: 320, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
        );
      }
      lastScrollableRef.current = scrollable;
    }
    if (typeof requestAnimationFrame !== "function") return;
    const settle = requestAnimationFrame(() => {
      if (placingRef.current || followingRef.current) scrollToEnd("auto");
    });
    return () => cancelAnimationFrame(settle);
  }, [placementKey, scrollToEnd]);

  // Nexon: sending a message is the person asking to see it, so the transcript returns to its
  // end and following starts again even when they had scrolled up to read. It lands at once:
  // animating the trip from the top of a long conversation reads as the whole thread moving.
  // The first render passes the initial key and must not clear the placement hold.
  const followKeyRef = useRef(followKey);
  useLayoutEffect(() => {
    if (followKey === undefined) return;
    if (followKeyRef.current === followKey) return;
    followKeyRef.current = followKey;
    followingRef.current = true;
    // Hold at the end across immediate layout/anchoring adjustments (e.g. offscreen turn sizing
    // or TurnProgress mounting right after send) until the reader scrolls away.
    placingRef.current = true;
    setAtLiveEdge(true);
    scrollToEnd("auto");
    if (typeof requestAnimationFrame !== "function") return;
    // Re-verify once after paint in case clearing the composer or `content-visibility: auto`
    // turns expanded the scrollable height right after the commit.
    const settle = requestAnimationFrame(() => {
      if (placingRef.current || followingRef.current) scrollToEnd("auto");
    });
    return () => cancelAnimationFrame(settle);
  }, [followKey, scrollToEnd]);

  useEffect(() => {
    const content = contentRef.current;
    const viewport = viewportRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(() => {
      wakeHoldRef.current?.();
      scheduleRailSync();
      if (viewport && viewport.clientHeight === 0) lastScrollableRef.current = false;
      if (!followOutput || (!followingRef.current && !placingRef.current)) return;
      // Nexon: automatic edge-following on resize is always instant so sending a message,
      // clearing the composer, or layout settling never triggers a smooth scroll animation.
      // Smooth scrolling is reserved strictly for explicit user clicks on the jump button.
      scrollToEnd("auto");
    });
    observer.observe(content);
    // Nexon: the viewport's own height is watched as well. The terminal dock, the right column and
    // the window itself change it; the content does not grow, and the end used to be left behind.
    if (viewport) observer.observe(viewport);

    return () => observer.disconnect();
  }, [followOutput, scheduleRailSync, scrollToEnd]);

  // Nexon: while output is being written the content grows on every frame, and the resize
  // observer's answer can land a frame after the growth: for that frame the box is taller while
  // its top has not moved, so the scrollbar is seen going up and then back down. Skip layout
  // reads entirely when scrolled away or when the document is hidden to avoid idle CPU burn.
  useEffect(() => {
    if (!busy || !followOutput) {
      wakeHoldRef.current = null;
      return;
    }
    let frame = 0;
    let idleFrames = 0;
    let lastScrollHeight = viewportRef.current?.scrollHeight ?? 0;
    const hold = () => {
      frame = 0;
      if (document.hidden) return;
      const viewport = viewportRef.current;
      if (viewport && (followingRef.current || placingRef.current)) {
        const nextScrollHeight = viewport.scrollHeight;
        if (nextScrollHeight > lastScrollHeight) {
          idleFrames = 0;
          if (nextScrollHeight - viewport.scrollTop - viewport.clientHeight > 0) {
            programmaticScrollRef.current = true;
            viewport.scrollTop = nextScrollHeight;
            lastScrollTopRef.current = viewport.scrollTop;
            lastScrollHeightRef.current = nextScrollHeight;
            lastClientHeightRef.current = viewport.clientHeight;
            releaseAfterScroll(viewport, "auto");
          }
        } else {
          idleFrames += 1;
        }
        lastScrollHeight = nextScrollHeight;
      } else {
        idleFrames += 1;
      }
      // Pause polling when height settles; ResizeObserver wakes us immediately on new output.
      if (idleFrames < 8) {
        frame = requestAnimationFrame(hold);
      } else {
        frame = 0;
      }
    };
    const wake = () => {
      idleFrames = 0;
      if (!document.hidden && !frame) frame = requestAnimationFrame(hold);
    };
    wakeHoldRef.current = wake;
    const onVisibility = () => {
      if (document.hidden) {
        if (frame) { cancelAnimationFrame(frame); frame = 0; }
        return;
      }
      wake();
    };
    if (!document.hidden) frame = requestAnimationFrame(hold);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      wakeHoldRef.current = null;
      document.removeEventListener("visibilitychange", onVisibility);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [busy, followOutput, releaseAfterScroll]);

  useEffect(() => {
    if (navigation !== "rail") {
      railTargetsRef.current.clear();
      railGeometryRef.current = null;
      setActiveRailId("");
      setRailItems([]);
      setRailOverflowing(false);
      return;
    }

    const content = contentRef.current;
    const viewport = viewportRef.current;
    if (!content || !viewport) return;

    railPreviewDirtyRef.current = true;
    scheduleRailSync();
    const mutationObserver =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver((mutations) => {
            if (mutations.some((mutation) => mutation.type === "childList")) {
              railGeometryRef.current = null;
            }
            railPreviewDirtyRef.current = true;
            scheduleRailSync();
          });
    mutationObserver?.observe(content, {
      childList: true,
      // Idle text mutations are the reveal tail after busy ends; while busy, previews are cached
      // and the turn-end layout effect refreshes them once.
      characterData: !busy,
      subtree: true,
    });

    return () => {
      mutationObserver?.disconnect();
    };
  }, [navigation, railMessages, scheduleRailSync, busy]);

  useEffect(
    () => () => {
      if (scrollTimerRef.current) window.clearTimeout(scrollTimerRef.current);
      if (releaseFrameRef.current) cancelAnimationFrame(releaseFrameRef.current);
      if (frameRef.current) cancelAnimationFrame(frameRef.current);
      if (railFrameRef.current) cancelAnimationFrame(railFrameRef.current);
      if (activeRailFrameRef.current !== undefined) cancelAnimationFrame(activeRailFrameRef.current);
      if (railTimerRef.current !== undefined) window.clearTimeout(railTimerRef.current);
    },
    [],
  );

  const scrollToRailItem = useCallback(
    (item: PreviewRailItem) => {
      const viewport = viewportRef.current;
      const content = contentRef.current;
      const target = railTargetsRef.current.get(item.id);
      if (!viewport || !content || !target || !content.contains(target)) return;

      // A rail click is the reader choosing a position: the hold that keeps a freshly placed
      // conversation at its end must end here, or the next content resize would pull the view
      // back to the bottom instead of leaving it on the message that was clicked.
      placingRef.current = false;
      setActiveRailId(item.id);
      programmaticScrollRef.current = true;
      const viewportRect = viewport.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const targetTop = viewport.scrollTop + targetRect.top - viewportRect.top;
      const padding = 24;
      // A message shorter than the viewport is centred; one taller than the viewport is aligned
      // near its top, so the start of the message is readable instead of its middle.
      const desired = targetRect.height >= viewport.clientHeight - padding * 2
        ? targetTop - padding
        : targetTop - (viewport.clientHeight - targetRect.height) / 2;
      const maxTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
      const top = Math.max(0, Math.min(maxTop, desired));
      // Landing exactly on the message matters more than animating the trip: a smooth scroll from
      // far away can still be in flight, and a second tick pressed before it ends used to leave
      // the view away from the message that was asked for.
      const behavior: ScrollBehavior = "auto";
      // Only a target that lands at the end keeps following; anything above it hands the position
      // to the reader, so streaming output does not pull the view away from what they chose.
      setFollowing(top >= maxTop - followThreshold);

      if (typeof viewport.scrollTo === "function") {
        viewport.scrollTo({ top, behavior });
      } else {
        viewport.scrollTop = top;
      }
      lastScrollTopRef.current = viewport.scrollTop;
      lastScrollHeightRef.current = viewport.scrollHeight;
      lastClientHeightRef.current = viewport.clientHeight;
      releaseAfterScroll(viewport, behavior);
    },
    [followThreshold, releaseAfterScroll, setFollowing],
  );

  const railLeft = navigationSide === "left";

  const viewport = (
    <section
      ref={setViewportRef}
      aria-label={label ?? t("label")}
      {...restViewportProps}
      onScroll={(event) => {
        handleScroll();
        onViewportScroll?.(event);
      }}
      onWheel={(event) => {
        leaveLiveEdge(event.deltaY < 0);
        onViewportWheel?.(event);
      }}
      onTouchStart={(event) => {
        leaveLiveEdge(false);
        onViewportTouchStart?.(event);
      }}
      onKeyDown={(event) => {
        if (["ArrowUp", "PageUp", "Home"].includes(event.key) || (event.key === " " && event.shiftKey)) {
          leaveLiveEdge(true);
        }
        onViewportKeyDown?.(event);
      }}
      // Nexon: grabbing the scrollbar is a pointer press on the box itself, not a wheel, and it is
      // the one way to scroll away that no other handler sees. A press on the messages is not:
      // reading or copying text must not end the hold.
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) leaveLiveEdge(true);
        onViewportPointerDown?.(event);
      }}
      className={cn(
        // Nexon: the browser's own scroll anchoring is left on. A thought or a tool group opened
        // above the part on screen grows the content there, and with anchoring off everything the
        // person was reading moved down by that height. Following the output is ours to do (see
        // the effects above), and it does not need anchoring switched off. A registry sync would
        // drop this; it is why the line is written out.
        "h-full overflow-y-auto overscroll-contain outline-none scrollbar-hide",
        viewportClassName,
        navigation === "rail" && railOverflowing && (railLeft ? "pl-10" : "pr-10"),
      )}
    >
      <div
        ref={contentRef}
        role="log"
        aria-live="polite"
        aria-relevant="additions text"
        aria-busy={busy}
        className={contentClassName}
        {...contentProps}
      >
        {children}
      </div>
    </section>
  );

  const jumpToLatest = () => {
    setFollowing(true);
    scrollToEnd(reduce || !smooth ? "auto" : "smooth");
  };
  const showJump = jumpButton && followOutput && !atLiveEdge;

  return (
    <div
      data-slot="message-scroller"
      className={cn("relative min-h-0", className)}
      {...props}
    >
      {navigation === "rail" ? (
        <PreviewRail
          items={railOverflowing ? railItems : []}
          label={navigationLabel ?? t("navigationLabel")}
          activeId={activeRailId}
          onItemSelect={scrollToRailItem}
          previewSide={railLeft ? "after" : "before"}
          highlightActive
          itemSize={14}
          className="h-full min-h-0 overflow-hidden"
          previewContainerClassName={railLeft ? "left-10 right-3" : "right-8 left-3"}
          previewClassName={cn(
            railLeft ? "ml-1" : "mr-1",
            "w-64 max-w-full [&_[data-slot=preview-rail-card]]:h-20 [&_[data-slot=preview-rail-card]]:overflow-hidden [&_[data-slot=preview-rail-card]]:p-3 [&_[data-slot=preview-rail-title]]:line-clamp-1 [&_[data-slot=preview-rail-title]]:text-xs [&_[data-slot=preview-rail-title]]:leading-4 [&_[data-slot=preview-rail-description]]:line-clamp-2 [&_[data-slot=preview-rail-description]]:text-xs [&_[data-slot=preview-rail-description]]:leading-4",
          )}
          railClassName={cn(
            "absolute inset-y-3 w-7 content-center py-1 [&_[data-slot=preview-rail-item]]:w-7 [&_[data-slot=preview-rail-tick]]:h-0.5 [&_[data-slot=preview-rail-tick]]:w-4 [&_[data-slot=preview-rail-tick]]:rounded-full",
            railLeft
              ? "left-1 [&_[data-slot=preview-rail-item]]:justify-start [&_[data-slot=preview-rail-tick]]:origin-left"
              : "right-1 [&_[data-slot=preview-rail-item]]:justify-end [&_[data-slot=preview-rail-tick]]:origin-right",
            railOverflowing
              ? "pointer-events-auto opacity-100"
              : "pointer-events-none opacity-0",
            railClassName,
          )}
        >
          {viewport}
        </PreviewRail>
      ) : (
        viewport
      )}
      {/* Back to the live edge, once the reader has scrolled away from it. */}
      <OverlayScrollbar targetRef={viewportRef} onInteractStart={() => leaveLiveEdge(true)} />
      <AnimatePresence initial={false}>
        {showJump ? (
          <motion.div
            key="jump"
            initial={false}
            animate={{ opacity: 1, y: 0, scale: 1, transition: JUMP_IN }}
            exit={reduce ? { opacity: 0, transition: JUMP_OUT } : { opacity: 0, y: 8, scale: 0.95, transition: JUMP_OUT }}
            className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center"
          >
            <Tooltip content={t("jumpToLatest")} side="top">
              <button
                type="button"
                onClick={jumpToLatest}
                aria-label={t("jumpToLatest")}
                // Card fill and the strong border: it floats over messages
                // that share the background, and must read as a control.
                className="pointer-events-auto inline-flex size-8 items-center justify-center rounded-full border border-(--color-border-strong) bg-card text-muted-foreground shadow-[0_8px_24px_-8px_rgb(0_0_0/0.16)] outline-none transition-colors hover:text-foreground   active:scale-[0.97]"
              >
                <ArrowDown aria-hidden="true" className="size-4" />
              </button>
            </Tooltip>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
