/**
 * Pure fold-state shape for the desktop sidebar, shared by `sidebar.tsx` and Node tests.
 * Kept free of React and `@/` imports so the kernel test runner can import it directly.
 */

export interface SidebarFoldState {
  /** Project ids (`project:<path>`) explicitly folded by the user. */
  collapsedProjects: Record<string, boolean>;
  categories: { projects: boolean; tasks: boolean; dispatched: boolean };
}

export interface SavedSidebarFold {
  collapsed?: string[];
  categories?: { projects?: boolean; tasks?: boolean; dispatched?: boolean };
}

export function fromSavedFold(saved: SavedSidebarFold | null | undefined): SidebarFoldState | null {
  if (!saved || typeof saved !== "object") return null;
  const collapsedProjects: Record<string, boolean> = {};
  for (const key of Array.isArray(saved.collapsed) ? saved.collapsed : []) {
    if (typeof key === "string" && key) collapsedProjects[key] = true;
  }
  const cats = saved.categories && typeof saved.categories === "object" ? saved.categories : {};
  return {
    collapsedProjects,
    categories: {
      projects: cats.projects !== false,
      tasks: cats.tasks === true,
      dispatched: cats.dispatched !== false,
    },
  };
}

export function toSavedFold(fold: SidebarFoldState): Required<SavedSidebarFold> {
  return {
    collapsed: Object.keys(fold.collapsedProjects).filter((key) => fold.collapsedProjects[key]),
    categories: fold.categories,
  };
}

/** Parse the old localStorage fold record (used only as a one-time seed before settings load). */
export function parseFoldStateText(rawText: string | null, tasksDefault: boolean): SidebarFoldState | null {
  if (!rawText) return null;
  try {
    const raw = JSON.parse(rawText) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object") return null;
    const collapsedProjects: Record<string, boolean> = {};
    if (raw.collapsedProjects && typeof raw.collapsedProjects === "object") {
      for (const [k, v] of Object.entries(raw.collapsedProjects as Record<string, unknown>)) {
        if (v === true) collapsedProjects[k] = true;
      }
    }
    const cats = (raw.categories && typeof raw.categories === "object")
      ? (raw.categories as Record<string, unknown>)
      : {};
    return {
      collapsedProjects,
      categories: {
        projects: cats.projects !== false,
        tasks: tasksDefault ? false : cats.tasks === true,
        dispatched: cats.dispatched !== false,
      },
    };
  } catch {
    return null;
  }
}
