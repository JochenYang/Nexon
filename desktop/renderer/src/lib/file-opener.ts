import { useCallback, useEffect, useState } from "react";
import { api } from "../api";

export const FILE_OPENERS = ["system", "explorer", "code", "cursor", "windsurf", "zed", "custom"] as const;
export type FileOpenerId = (typeof FILE_OPENERS)[number];
export const DEFAULT_FILE_OPENER: FileOpenerId = "system";

const STORAGE_KEY = "nexon.fileOpener";
const CHANGE_EVENT = "nexon:file-opener-change";

export function isFileOpenerId(value: unknown): value is FileOpenerId {
  return typeof value === "string" && (FILE_OPENERS as readonly string[]).includes(value);
}

export function getFileOpener(): FileOpenerId {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return isFileOpenerId(saved) ? saved : DEFAULT_FILE_OPENER;
  } catch {
    return DEFAULT_FILE_OPENER;
  }
}

export function setFileOpener(next: FileOpenerId): void {
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Storage may be unavailable in restricted contexts; still notify open views.
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<FileOpenerId>(CHANGE_EVENT, { detail: next }));
  }
}

export function useFileOpener(): [FileOpenerId, (next: FileOpenerId) => void] {
  const [opener, setOpenerState] = useState<FileOpenerId>(getFileOpener);
  useEffect(() => {
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      setOpenerState(isFileOpenerId(detail) ? detail : getFileOpener());
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY) setOpenerState(getFileOpener());
    };
    window.addEventListener(CHANGE_EVENT, onChange);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CHANGE_EVENT, onChange);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  const update = useCallback((next: FileOpenerId) => {
    setOpenerState(next);
    setFileOpener(next);
  }, []);
  return [opener, update];
}

export async function openFileWithOpener(
  cwd: string,
  filePath: string,
  choice: FileOpenerId = getFileOpener(),
): Promise<void> {
  if (choice === "explorer") {
    await api.reveal(cwd, filePath);
  } else if (choice === "system") {
    await api.openSystem(cwd, filePath);
  } else {
    await api.openWith(cwd, choice, filePath);
  }
}
