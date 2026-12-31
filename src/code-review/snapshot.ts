/**
 * Snapshot capture for a pull request: read detail, read files, read detail again and compare
 * head/base. A changed head or base means the file list may not match the detail, so the caller
 * gets `{ stale: true }` and must discard the snapshot. Size limits and platform truncation are
 * recorded as explicit omissions so the UI and review prompt never claim full coverage.
 */
import { CodeReviewError } from "./errors.js";
import type { ChangedFile, PullRequestDetail, Snapshot } from "./types.js";
import type { CodeReviewProvider } from "./providers/types.js";

export interface SnapshotLimits {
  maxFiles?: number;
  /** Per-file patch truncation threshold. */
  maxPatchChars?: number;
  /** Total patch characters across the snapshot; files beyond it lose their patch and count as omitted. */
  maxTotalPatchChars?: number;
}

export interface FetchSnapshotOptions {
  limits?: SnapshotLimits;
}

export interface SnapshotResult {
  stale: boolean;
  reason?: string;
  snapshot?: Snapshot;
  files?: ChangedFile[];
  omissions?: string[];
  detail?: PullRequestDetail;
}

export const DEFAULT_SNAPSHOT_LIMITS = {
  maxFiles: 300,
  maxPatchChars: 200_000,
  maxTotalPatchChars: 2_000_000,
} as const;

/** A path from platform data is untrusted: keep it to one bounded line in omission text. */
function safePath(value: string): string {
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return clean.length > 200 ? `${clean.slice(0, 200)}…` : clean;
}

function resolveLimit(value: number | undefined, fallback: number, name: string, platform: CodeReviewError["platform"]): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new CodeReviewError({
      platform,
      code: "validation",
      message: `Snapshot limit ${name} must be a positive integer`,
    });
  }
  return value;
}

export async function fetchSnapshot(
  provider: CodeReviewProvider,
  repo: string,
  number: number,
  options?: FetchSnapshotOptions,
): Promise<SnapshotResult> {
  const maxFiles = resolveLimit(options?.limits?.maxFiles, DEFAULT_SNAPSHOT_LIMITS.maxFiles, "maxFiles", provider.platform);
  const maxPatchChars = resolveLimit(
    options?.limits?.maxPatchChars,
    DEFAULT_SNAPSHOT_LIMITS.maxPatchChars,
    "maxPatchChars",
    provider.platform,
  );
  const maxTotalPatchChars = resolveLimit(
    options?.limits?.maxTotalPatchChars,
    DEFAULT_SNAPSHOT_LIMITS.maxTotalPatchChars,
    "maxTotalPatchChars",
    provider.platform,
  );

  const before = await provider.getPullRequest(repo, number);
  const listed = await provider.listFiles(repo, number);
  const after = await provider.getPullRequest(repo, number);

  if (before.headSha !== after.headSha || before.baseSha !== after.baseSha) {
    return {
      stale: true,
      reason: "Pull request head or base changed while reading files",
    };
  }

  const omissions: string[] = [];
  const addOmission = (message: string): void => {
    if (message !== "" && !omissions.includes(message)) omissions.push(message);
  };

  for (const omission of listed.omissions) addOmission(omission);
  if (listed.truncated && listed.omissions.length === 0) {
    addOmission("Changed file list was truncated by the platform");
  }
  if (!before.headSha || !before.baseSha) {
    addOmission("Pull request head/base commit identity was not reported by the platform");
  }

  let sourceFiles = listed.files;
  if (sourceFiles.length > maxFiles) {
    addOmission(`File list truncated to the first ${maxFiles} of ${sourceFiles.length} changed files`);
    sourceFiles = sourceFiles.slice(0, maxFiles);
  }

  let patchBudget = maxTotalPatchChars;
  const files: ChangedFile[] = sourceFiles.map((file) => {
    const copy: ChangedFile = { ...file };
    if (copy.patch === undefined) {
      if (!copy.omission) {
        copy.omission = copy.binary
          ? "binary file; patch omitted"
          : "patch omitted by platform (binary or too large)";
      }
      addOmission(`${safePath(copy.path)}: ${copy.omission}`);
      return copy;
    }
    if (copy.binary) {
      if (!copy.omission) copy.omission = "binary file; patch omitted";
      addOmission(`${safePath(copy.path)}: ${copy.omission}`);
    } else if (copy.omission) {
      addOmission(`${safePath(copy.path)}: ${copy.omission}`);
    }
    if (copy.patch.length > maxPatchChars) {
      copy.patch = copy.patch.slice(0, maxPatchChars);
      const message = `patch truncated at ${maxPatchChars} characters`;
      copy.omission = copy.omission ? `${copy.omission}; ${message}` : message;
      addOmission(`${safePath(copy.path)}: ${message}`);
    }
    if (copy.patch !== undefined && copy.patch.length > patchBudget) {
      // The snapshot budget is spent: this file keeps at most what the budget has left (none
      // once it is exhausted), so the review prompt cannot blow past the model window and
      // `complete` turns false.
      const message = `snapshot patch budget of ${maxTotalPatchChars} characters exhausted`;
      if (patchBudget > 0) copy.patch = copy.patch.slice(0, patchBudget);
      else delete copy.patch;
      copy.omission = copy.omission ? `${copy.omission}; ${message}` : message;
      addOmission(`${safePath(copy.path)}: ${message}`);
      patchBudget = 0;
    } else if (copy.patch !== undefined) {
      patchBudget -= copy.patch.length;
    }
    return copy;
  });

  const snapshot: Snapshot = {
    platform: provider.platform,
    connectionId: before.connectionId,
    repo: before.repo || repo,
    number: before.number || number,
    headSha: before.headSha,
    baseSha: before.baseSha,
    complete: omissions.length === 0,
    omissions,
  };

  return {
    stale: false,
    snapshot,
    files,
    omissions,
    detail: after,
  };
}
