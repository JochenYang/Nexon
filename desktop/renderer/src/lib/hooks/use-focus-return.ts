"use client";

import { type RefObject, useEffect } from "react";
import { focusFirstIn } from "@/lib/focusable";

/**
 * For a region that takes the place of another one when it opens, the way the settings page takes
 * the workspace's: focus moves into it on opening and goes back to whatever held it before once it
 * leaves. Unlike `useFocusTrap` the region registers no layer: nothing is modal, Tab walks out of
 * it as from any other part of the window, and Escape belongs to whatever is open inside it.
 *
 * Give the region `tabIndex={-1}`: it then takes the focus itself. The focus is not put on its
 * first control, because a control that receives the focus shows what a focused control shows —
 * opening the settings by its shortcut used to land on the back button and pop its tooltip up at
 * once. With the region focused, the first Tab still reaches that button.
 */
export function useFocusReturn(region: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const node = region.current;
    if (!node) return;
    // The element that held the focus before the region opened, while it still can: the region's
    // arrival makes the page behind it inert, and a browser clears the focus off an inert element.
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // The focus is moved on the next frame. In the frame where the page behind turns inert the
    // browser is still clearing the focus off it, and a focus() in that same frame is dropped.
    const frame = requestAnimationFrame(() => {
      if (!node.isConnected || node.contains(document.activeElement)) return;
      // `tabIndex={-1}` deliberately makes the region itself the first stop: with it holding focus,
      // its first control is not focused and its tooltip does not pop on open.
      if (node.hasAttribute("tabindex")) node.focus({ preventScroll: true });
      else focusFirstIn(node);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (before?.isConnected && !before.closest("[inert]")) before.focus({ preventScroll: true });
    };
  }, [region]);
}
