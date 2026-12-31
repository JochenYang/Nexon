import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { PROJECT_SETTING_KEYS } from "../src/settings-schema.js";
import { SessionStore } from "../src/session.js";
import { startServer } from "../src/server.js";
import {
  SIDEBAR_DEFAULT_HIDDEN,
  SIDEBAR_NAV_IDS,
  defaultSidebarLayout,
  fromSavedLayout,
  moreNav,
  moveNav,
  setNavHidden,
  toSavedLayout,
  visibleNav,
  type SidebarLayout,
} from "../desktop/renderer/src/lib/sidebar-layout.js";

test("a missing or empty layout reads as the default order and visibility", () => {
  const fallback = defaultSidebarLayout();
  assert.deepEqual(fallback.order, [...SIDEBAR_NAV_IDS]);
  assert.deepEqual(fallback.hidden, [...SIDEBAR_DEFAULT_HIDDEN]);
  assert.deepEqual(fromSavedLayout(null), fallback);
  assert.deepEqual(fromSavedLayout({}), fallback);
  assert.deepEqual(fromSavedLayout({ order: [], hidden: [] }), fallback);
  // New task and the assistant lead; schedules and the review entry start in More.
  assert.deepEqual(visibleNav(fallback), ["new", "assistant", "automations", "plugins", "connectors"]);
  assert.deepEqual(moreNav(fallback), ["schedules", "codeReview"]);
});

test("saved layouts drop unknown ids and duplicates, and keep every known destination", () => {
  const parsed = fromSavedLayout({
    order: ["folder", "assistant", "new", "schedules", "automations", "plugins"],
    hidden: ["new", "ghost", "new", null as unknown as string],
  });
  // The retired folder destination is dropped; the unnamed review entry lands after its default neighbour.
  assert.deepEqual(parsed.order, ["assistant", "new", "schedules", "automations", "plugins", "connectors", "codeReview"]);
  assert.deepEqual(visibleNav(parsed), ["assistant", "schedules", "automations", "plugins", "connectors"]);
  assert.deepEqual(parsed.hidden, ["new", "codeReview"]);
});

test("a destination the saved layout never named keeps its default visibility", () => {
  // A layout saved before the review entry existed names only the original six.
  const old = fromSavedLayout({ order: ["new", "assistant", "schedules", "automations", "plugins", "folder"], hidden: [] });
  assert.deepEqual(moreNav(old), ["codeReview"]);
  assert.deepEqual(visibleNav(old), ["new", "assistant", "schedules", "automations", "plugins", "connectors"]);
  // A saved layout that named it hidden stays hidden; one that named it visible stays visible.
  const shown = fromSavedLayout({ order: [...SIDEBAR_NAV_IDS], hidden: [] });
  assert.deepEqual(moreNav(shown), []);
  assert.deepEqual(visibleNav(shown), [...SIDEBAR_NAV_IDS]);
});

test("moveNav clamps the index and reorders without mutating the input", () => {
  const order = [...SIDEBAR_NAV_IDS];
  const moved = moveNav(order, "plugins", 0);
  assert.deepEqual(moved, ["plugins", "new", "assistant", "schedules", "automations", "connectors", "codeReview"]);
  assert.deepEqual(order, [...SIDEBAR_NAV_IDS], "the original order is untouched");
  assert.deepEqual(moveNav(order, "assistant", 999), ["new", "schedules", "automations", "plugins", "connectors", "codeReview", "assistant"]);
  assert.deepEqual(moveNav(order, "assistant", -5), ["assistant", "new", "schedules", "automations", "plugins", "connectors", "codeReview"], "a negative target clamps to the front");
  assert.equal(moveNav(order, "new", 0), order, "a no-op returns the same array");
  assert.equal(moveNav(order, "ghost" as never, 0), order);
});

test("hiding and showing keep the hidden list in layout order and follow later reorders", () => {
  let layout: SidebarLayout = defaultSidebarLayout();
  layout = setNavHidden(layout, "new", true);
  layout = setNavHidden(layout, "plugins", true);
  assert.deepEqual(layout.hidden, ["new", "schedules", "plugins", "codeReview"], "hidden follows the order, not the click order");
  const reordered = { ...layout, order: moveNav(layout.order, "plugins", 0) };
  const saved = toSavedLayout(reordered);
  assert.deepEqual(saved.hidden, ["plugins", "new", "schedules", "codeReview"]);
  const restored = fromSavedLayout(saved);
  assert.deepEqual(visibleNav(restored), ["assistant", "automations", "connectors"]);
  // Showing again removes it from hidden.
  assert.deepEqual(setNavHidden(restored, "new", false).hidden, ["plugins", "schedules", "codeReview"]);
  // An id not in the layout is ignored.
  assert.equal(setNavHidden(restored, "ghost" as never, true), restored);
});

test("hiding every destination still leaves them reachable from More, and resets to the default", () => {
  let layout: SidebarLayout = defaultSidebarLayout();
  for (const id of layout.order) layout = setNavHidden(layout, id, true);
  assert.deepEqual(visibleNav(layout), []);
  assert.deepEqual(moreNav(layout), [...layout.order]);
  const roundTrip = fromSavedLayout(toSavedLayout(layout));
  assert.deepEqual(visibleNav(roundTrip), []);
  assert.deepEqual(moreNav(roundTrip), [...layout.order]);
  assert.deepEqual(defaultSidebarLayout(), { order: [...SIDEBAR_NAV_IDS], hidden: [...SIDEBAR_DEFAULT_HIDDEN] });
});

test("saved and restored layouts round-trip, and layout stays independent of fold state", () => {
  const custom: SidebarLayout = {
    order: ["new", "assistant", "codeReview", "schedules", "automations", "plugins", "connectors"],
    hidden: ["assistant", "automations"],
  };
  assert.deepEqual(fromSavedLayout(toSavedLayout(custom)), custom);
  // The fold object holds only project/category folding; a saved layout never adds those keys.
  const saved = toSavedLayout(custom);
  assert.deepEqual(Object.keys(saved).sort(), ["hidden", "order"]);
});

function tempHome(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("sidebar_layout is validated, persisted across service restarts, and separate from sidebar_fold", async () => {
  const home = tempHome("nexon-sidebar-layout-");
  try {
    const first = await startServer({ store: new SessionStore(home), mcp: false });
    const base = first.url.split("?")[0];
    const headers = {
      Authorization: `Bearer ${new URL(first.url).searchParams.get("token")}`,
      "Content-Type": "application/json",
    };
    try {
      // Bad shapes are refused and nothing is written.
      for (const bad of [{ order: "x" }, { order: [1] }, { hidden: "no" }, { order: [{ id: "new" }] }, [1], 5]) {
        const res = await fetch(`${base}api/settings`, {
          method: "POST", headers, body: JSON.stringify({ key: "sidebar_layout", value: bad }),
        });
        assert.equal(res.status, 400, `refuses ${JSON.stringify(bad)}`);
      }
      // Unknown ids are dropped, duplicates removed, and hidden is restricted to the stored order.
      const saved = await (await fetch(`${base}api/settings`, {
        method: "POST", headers,
        body: JSON.stringify({
          key: "sidebar_layout",
          value: { order: ["folder", "new", "ghost", "new"], hidden: ["new", "ghost"] },
        }),
      })).json() as { values: Record<string, unknown> };
      assert.deepEqual(saved.values.sidebar_layout, { order: ["new"], hidden: ["new"] });
      // Every destination the page knows is accepted by the service, so the two id lists cannot drift.
      const all = [...SIDEBAR_NAV_IDS].reverse();
      const kept = await (await fetch(`${base}api/settings`, {
        method: "POST", headers, body: JSON.stringify({ key: "sidebar_layout", value: { order: all, hidden: [] } }),
      })).json() as { values: Record<string, unknown> };
      assert.deepEqual(kept.values.sidebar_layout, { order: all, hidden: [] });
      // An empty order reads back as the default layout rather than an empty sidebar.
      const emptied = await (await fetch(`${base}api/settings`, {
        method: "POST", headers, body: JSON.stringify({ key: "sidebar_layout", value: { order: [] } }),
      })).json() as { values: Record<string, unknown> };
      assert.equal(emptied.values.sidebar_layout, null);
      await fetch(`${base}api/settings`, {
        method: "POST", headers,
        body: JSON.stringify({
          key: "sidebar_layout",
          value: { order: ["new"], hidden: ["new"] },
        }),
      });
      // The fold preference is stored beside the layout and never overwrites it.
      await fetch(`${base}api/settings`, {
        method: "POST", headers,
        body: JSON.stringify({
          key: "sidebar_fold",
          value: { collapsed: ["project:D:/alpha"], categories: { projects: true, tasks: true, dispatched: false } },
        }),
      });
      assert.equal(PROJECT_SETTING_KEYS.includes("sidebar_layout"), false, "a project file cannot override sidebar_layout");
    } finally {
      first.hub.close();
      first.http.close();
      first.http.closeAllConnections?.();
    }

    // A brand-new service on a fresh port reads both preferences back from NEXON_HOME.
    const second = await startServer({ store: new SessionStore(home), mcp: false, port: 0 });
    const base2 = second.url.split("?")[0];
    const headers2 = { Authorization: `Bearer ${new URL(second.url).searchParams.get("token")}` };
    try {
      const read = await (await fetch(`${base2}api/settings`, { headers: headers2 })).json() as {
        values: { sidebar_layout: unknown; sidebar_fold: unknown };
      };
      assert.deepEqual(read.values.sidebar_layout, { order: ["new"], hidden: ["new"] });
      assert.deepEqual(read.values.sidebar_fold, {
        collapsed: ["project:D:/alpha"],
        categories: { projects: true, tasks: true, dispatched: false },
      });
      // Clearing the layout restores the default without touching the fold.
      const cleared = await (await fetch(`${base2}api/settings`, {
        method: "POST",
        headers: { ...headers2, "Content-Type": "application/json" },
        body: JSON.stringify({ key: "sidebar_layout", value: null }),
      })).json() as { values: { sidebar_layout: unknown; sidebar_fold: unknown } };
      assert.equal(cleared.values.sidebar_layout, null);
      assert.deepEqual(cleared.values.sidebar_fold, {
        collapsed: ["project:D:/alpha"],
        categories: { projects: true, tasks: true, dispatched: false },
      });
    } finally {
      second.hub.close();
      second.http.close();
      second.http.closeAllConnections?.();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
