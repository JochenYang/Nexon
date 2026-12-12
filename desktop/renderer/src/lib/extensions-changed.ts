/**
 * Said on the page's window once the plugins changed: one was installed, switched on or off,
 * updated or removed.
 *
 * The composer reads the skills and commands its `/` offers once per conversation. Without this
 * word it kept the list it had read before the plugin was switched on, and the person had to
 * reopen the conversation to find the new skill (2026-12-12).
 */
const EXTENSIONS_CHANGED = "nexon:extensions-changed";

export function announceExtensionsChanged(): void {
  window.dispatchEvent(new Event(EXTENSIONS_CHANGED));
}

/** Calls `listener` for every change from now on; the function it returns stops that. */
export function onExtensionsChanged(listener: () => void): () => void {
  window.addEventListener(EXTENSIONS_CHANGED, listener);
  return () => window.removeEventListener(EXTENSIONS_CHANGED, listener);
}
