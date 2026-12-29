/** Type declarations for the shared key-chord normalizer used by the computer helpers. */
export function normalizeKeyChord(keys: unknown): string[];
export function normalizeKeyName(raw: unknown): string;
export function unknownKeyError(keys: unknown): string;
export function launchForbiddenReason(programPath: unknown): string | null;
