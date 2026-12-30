export interface NativeFileAppCandidate {
  id: string;
  name: string;
  iconDataUrl: string | null;
  isDefault: boolean;
  kind?: string;
}

export function queryFileAppsNative(filePath: string): Promise<{ apps: NativeFileAppCandidate[] }>;
export function openFileWithAppNative(filePath: string, appId: string): Promise<{ ok: true }>;
export function chooseFileWithAppNative(filePath: string): Promise<{ ok: true; cancelled: boolean }>;
export function closeFileOpenHelper(): void;
