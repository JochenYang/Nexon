export interface DarwinFileAppCandidate {
  id: string;
  name: string;
  iconDataUrl: string | null;
  isDefault: boolean;
  kind?: string;
  appPath?: string;
}

export function macCandidateId(appBundlePath: string): string;
export function listMacFileApps(filePath: string): Promise<{ apps: DarwinFileAppCandidate[] }>;
export function openMacFileWithApp(filePath: string, appId: string): Promise<{ ok: true }>;
export function chooseMacFileApp(filePath: string): Promise<{ ok: boolean; cancelled?: boolean }>;
