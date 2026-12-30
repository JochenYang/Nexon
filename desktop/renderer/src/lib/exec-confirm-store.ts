// Tiny framework-free store for the one global executable-file confirmation modal mounted at
// the app root. Any open path (menu, system default, changed-file card, thread steps) can ask it
// without creating React import cycles.

export interface ExecConfirmRequest {
  fileName: string;
  run: () => Promise<void>;
}

let current: ExecConfirmRequest | null = null;
const listeners = new Set<() => void>();

export function requestExecConfirm(fileName: string, run: () => Promise<void>): void {
  current = { fileName, run };
  listeners.forEach((fn) => fn());
}

export function clearExecConfirm(): void {
  current = null;
  listeners.forEach((fn) => fn());
}

export function getExecConfirm(): ExecConfirmRequest | null {
  return current;
}

export function subscribeExecConfirm(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
