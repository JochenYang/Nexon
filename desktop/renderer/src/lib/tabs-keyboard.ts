import type { KeyboardEvent as ReactKeyboardEvent } from "react";

/**
 * Arrow and Home/End navigation for a tablist whose tabs are ordinary controls (buttons or
 * buttons styled as cards). Clicking the next tab keeps each surface's existing onChange path,
 * while moving focus first makes the keyboard behave like the tab role promises.
 */
export function handleTabListKeyDown(event: ReactKeyboardEvent<HTMLElement>): void {
  const key = event.key;
  if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") return;
  const list = event.currentTarget;
  const tabs = Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]'))
    .filter((tab) => tab.closest('[role="tablist"]') === list && !tab.hasAttribute("disabled") && tab.getAttribute("aria-disabled") !== "true");
  if (tabs.length === 0) return;
  let index = tabs.indexOf(document.activeElement as HTMLElement);
  if (index < 0) index = tabs.findIndex((tab) => tab.getAttribute("aria-selected") === "true");
  if (index < 0) index = 0;
  let next = index;
  if (key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
  else if (key === "ArrowRight") next = (index + 1) % tabs.length;
  else if (key === "Home") next = 0;
  else if (key === "End") next = tabs.length - 1;
  event.preventDefault();
  const target = tabs[next];
  target.focus();
  target.click();
}
