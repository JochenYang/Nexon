export function focusWhenVisible(element: HTMLElement, options?: FocusOptions) {
  const from = document.activeElement;
  element.focus(options);
  if (document.activeElement === element) return;
  const stop = () => element.removeEventListener("transitionend", retry);
  const retry = (event: TransitionEvent) => {
    if (event.target !== element || event.propertyName !== "visibility") return;
    if (document.activeElement === from) element.focus(options);
    if (document.activeElement !== from) stop();
  };
  element.addEventListener("transitionend", retry);
  return stop;
}
