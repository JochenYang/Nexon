import fs from "node:fs";

/** Minimal reader for the few scalar fields we need from a simple YAML file. */
export function parse(path: string): Record<string, unknown> {
  const text = fs.readFileSync(path, "utf8");
  const root: Record<string, unknown> = {};
  let section: Record<string, unknown> | null = null;
  let sectionName = "";
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+#.*$/, "").trimEnd();
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const t = line.trim();
    if (indent === 0 && t.endsWith(":")) {
      sectionName = t.slice(0, -1);
      section = {};
      root[sectionName] = section;
      continue;
    }
    const m = t.match(/^([^:]+):\s*(.*)$/);
    if (!m) continue;
    const key = m[1].trim();
    let val: unknown = m[2].trim();
    if (val === "" || val === "null" || val === "~") val = null;
    else if (/^-?\d+$/.test(val as string)) val = Number(val);
    else if ((val as string).startsWith('"') && (val as string).endsWith('"')) val = (val as string).slice(1, -1);
    else if ((val as string).startsWith("'") && (val as string).endsWith("'")) val = (val as string).slice(1, -1);
    if (indent > 0 && section) section[key] = val;
    else root[key] = val;
  }
  return root;
}
