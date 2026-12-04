import fs from "node:fs";
import path from "node:path";

/**
 * A cheap fingerprint of the working tree, used ONLY by the stall guard to
 * decide whether a no-progress-looking turn actually changed anything.
 *
 * Two design decisions matter:
 *  - We hash (relative path -> byte size), NOT mtime. A model doing
 *    `echo x > out.txt` in a loop changes mtime forever; using size means a
 *    same-size rewrite is correctly seen as "no new information".
 *  - We exclude the session directory and .git, because the harness itself
 *    writes transcript.json there every turn. Without that exclusion the
 *    fingerprint would change on 100% of turns and disable the guard.
 */
export class WorkspaceFingerprint {
  private last: string | null = null;
  private readonly skip: Set<string>;

  constructor(private readonly root: string, exclude: string[] = []) {
    this.skip = new Set([".git", "node_modules", ...exclude.map((p) => path.basename(path.resolve(p)))]);
  }

  private walk(dir: string, rel: string, parts: string[], budget: { n: number }): void {
    if (parts.length >= 50_000 || budget.n++ > 50_000) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (this.skip.has(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        this.walk(full, r, parts, budget);
      } else if (e.isFile()) {
        try {
          const size = fs.statSync(full).size;
          parts.push(`${r}:${size}`);
        } catch {
          // file vanished mid-walk; ignore
        }
      }
    }
  }

  /** Returns true if the (path -> size) map changed since the last call. */
  changed(): boolean {
    const parts: string[] = [];
    this.walk(this.root, "", parts, { n: 0 });
    parts.sort();
    const fp = parts.join("|");
    if (this.last === null) {
      this.last = fp;
      return false; // first call establishes the baseline
    }
    if (fp === this.last) return false;
    this.last = fp;
    return true;
  }
}
