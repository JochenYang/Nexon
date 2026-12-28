"use client";

import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { cn } from "@/lib/utils";

const HIDE_DELAY_MS = 900;
const MIN_THUMB_PX = 28;
const TRACK_PADDING_PX = 4;

/**
 * Lightweight GPU-composited overlay scrollbar:
 * - Zero layout width reserved (native scrollbar is hidden on the target via `scrollbar-hide`).
 * - Invisible at rest; smoothly fades in on pointer hover or scroll, then fades out after idle.
 * - Supports thumb dragging and track-click jumping without triggering React re-renders per scroll frame.
 */
export function OverlayScrollbar({
  targetRef,
  className,
  onInteractStart,
}: {
  targetRef: RefObject<HTMLElement | null>;
  className?: string;
  onInteractStart?: () => void;
}) {
  const thumbRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const hoveringRef = useRef(false);
  const draggingRef = useRef<{ startY: number; startScrollTop: number; maxScroll: number; maxThumbTop: number } | null>(null);
  const [visible, setVisible] = useState(false);
  const [scrollable, setScrollable] = useState(false);
  const visibleRef = useRef(false);
  const scrollableRef = useRef(false);
  const thumbSizeRef = useRef({ height: 0, top: 0 });

  const show = useCallback(() => {
    if (visibleRef.current) return;
    visibleRef.current = true;
    setVisible(true);
  }, []);
  const hide = useCallback(() => {
    if (!visibleRef.current) return;
    visibleRef.current = false;
    setVisible(false);
  }, []);

  useEffect(() => {
    const el = targetRef.current;
    if (!el) return;

    const clearHide = () => {
      if (hideTimerRef.current !== null) {
        window.clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
    };

    const scheduleHide = () => {
      clearHide();
      if (hoveringRef.current || draggingRef.current) return;
      hideTimerRef.current = window.setTimeout(() => {
        hideTimerRef.current = null;
        if (!hoveringRef.current && !draggingRef.current) hide();
      }, HIDE_DELAY_MS);
    };

    const syncThumb = () => {
      rafRef.current = null;
      const node = targetRef.current;
      const thumb = thumbRef.current;
      if (!node) return;
      const { scrollTop, scrollHeight, clientHeight } = node;
      const canScroll = scrollHeight > clientHeight + 1;
      if (scrollableRef.current !== canScroll) {
        scrollableRef.current = canScroll;
        setScrollable(canScroll);
      }
      if (!canScroll) {
        hide();
        return;
      }
      if (!thumb) return;
      const trackHeight = Math.max(0, clientHeight - TRACK_PADDING_PX * 2);
      const ratio = clientHeight / scrollHeight;
      const thumbHeight = Math.max(MIN_THUMB_PX, Math.min(trackHeight, Math.round(trackHeight * ratio)));
      const maxScroll = Math.max(1, scrollHeight - clientHeight);
      const maxThumbTop = Math.max(0, trackHeight - thumbHeight);
      const top = Math.round((scrollTop / maxScroll) * maxThumbTop);
      if (thumbSizeRef.current.height !== thumbHeight) {
        thumbSizeRef.current.height = thumbHeight;
        thumb.style.height = `${thumbHeight}px`;
      }
      if (thumbSizeRef.current.top !== top) {
        thumbSizeRef.current.top = top;
        thumb.style.transform = `translate3d(0, ${top}px, 0)`;
      }
    };

    const requestSync = () => {
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(syncThumb);
    };

    const onScroll = () => {
      requestSync();
      show();
      scheduleHide();
    };

    const onEnter = () => {
      hoveringRef.current = true;
      clearHide();
      requestSync();
      if (el.scrollHeight > el.clientHeight + 1) show();
    };

    const onLeave = () => {
      hoveringRef.current = false;
      scheduleHide();
    };

    syncThumb();
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("pointerenter", onEnter);
    el.addEventListener("pointerleave", onLeave);

    const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(requestSync);
    resizeObserver?.observe(el);
    const firstChild = el.firstElementChild;
    if (firstChild) resizeObserver?.observe(firstChild);

    return () => {
      clearHide();
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("pointerenter", onEnter);
      el.removeEventListener("pointerleave", onLeave);
      resizeObserver?.disconnect();
    };
  }, [targetRef, show, hide]);

  const onThumbPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const el = targetRef.current;
    const thumb = thumbRef.current;
    if (!el || !thumb) return;
    event.preventDefault();
    event.stopPropagation();
    onInteractStart?.();
    const { scrollTop, scrollHeight, clientHeight } = el;
    const trackHeight = Math.max(0, clientHeight - TRACK_PADDING_PX * 2);
    const thumbHeight = thumb.getBoundingClientRect().height || MIN_THUMB_PX;
    const maxScroll = Math.max(1, scrollHeight - clientHeight);
    const maxThumbTop = Math.max(1, trackHeight - thumbHeight);
    draggingRef.current = { startY: event.clientY, startScrollTop: scrollTop, maxScroll, maxThumbTop };
    thumb.setPointerCapture(event.pointerId);
    show();
  };

  const onThumbPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = draggingRef.current;
    const el = targetRef.current;
    if (!drag || !el) return;
    const deltaY = event.clientY - drag.startY;
    const nextScrollTop = drag.startScrollTop + (deltaY / drag.maxThumbTop) * drag.maxScroll;
    el.scrollTop = Math.max(0, Math.min(drag.maxScroll, nextScrollTop));
  };

  const onThumbPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const thumb = thumbRef.current;
    if (thumb?.hasPointerCapture?.(event.pointerId)) {
      thumb.releasePointerCapture(event.pointerId);
    }
    draggingRef.current = null;
    if (!hoveringRef.current) {
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = window.setTimeout(() => {
        hideTimerRef.current = null;
        if (!hoveringRef.current && !draggingRef.current) hide();
      }, HIDE_DELAY_MS);
    }
  };

  const onTrackPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.target === thumbRef.current) return;
    const el = targetRef.current;
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!el || !track || !thumb) return;
    onInteractStart?.();
    const rect = track.getBoundingClientRect();
    const clickY = event.clientY - rect.top - TRACK_PADDING_PX;
    const thumbHeight = thumb.getBoundingClientRect().height || MIN_THUMB_PX;
    const usable = Math.max(1, rect.height - TRACK_PADDING_PX * 2 - thumbHeight);
    const ratio = Math.max(0, Math.min(1, (clickY - thumbHeight / 2) / usable));
    el.scrollTop = ratio * Math.max(0, el.scrollHeight - el.clientHeight);
  };

  return (
    <div
      ref={trackRef}
      aria-hidden="true"
      onPointerDown={onTrackPointerDown}
      onPointerEnter={() => {
        hoveringRef.current = true;
        if (hideTimerRef.current !== null) {
          window.clearTimeout(hideTimerRef.current);
          hideTimerRef.current = null;
        }
        if (scrollable) show();
      }}
      onPointerLeave={() => {
        hoveringRef.current = false;
        if (!draggingRef.current) {
          if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
          hideTimerRef.current = window.setTimeout(() => {
            hideTimerRef.current = null;
            if (!hoveringRef.current && !draggingRef.current) hide();
          }, HIDE_DELAY_MS);
        }
      }}
      className={cn(
        "pointer-events-none absolute inset-y-0 right-0 z-raised w-2.5 px-0.5 py-1 transition-opacity duration-200",
        scrollable && visible ? "pointer-events-auto opacity-100" : "opacity-0",
        className,
      )}
    >
      <div
        ref={thumbRef}
        onPointerDown={onThumbPointerDown}
        onPointerMove={onThumbPointerMove}
        onPointerUp={onThumbPointerUp}
        onPointerCancel={onThumbPointerUp}
        className="w-1.5 cursor-pointer rounded-full bg-muted-foreground/45 transition-colors hover:bg-muted-foreground/70 active:bg-muted-foreground/85 will-change-transform"
      />
    </div>
  );
}
