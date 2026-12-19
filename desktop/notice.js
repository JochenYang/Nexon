// Nexon's own notice for a reply that finished out of sight: a small card in the top right corner, in the app's
// look, that opens its session when clicked. macOS gives an app without an Apple team signature no notifications,
// and the system's grey banner is the system's look; this needs neither. It never takes focus from what the person
// is doing, and goes when they come back to the app.
const path = require("node:path");

const WIDTH = 384;                                    // the card is 344 wide; the rest is room for its shadow
const HEIGHT = 320;                                   // three cards, with room for their shadow
const GAP = 6;                                        // from the work area's corner
const WATCH_MS = 100;                                 // how often the pointer is compared with the cards
const MAX_CARDS = 8;                                  // a report from the page cannot grow without bound
/** The same session-id shape the session store accepts; a click is forwarded only for one. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const SYSTEM_TARGETS = new Set(["__schedules__", "__automations__", "__updates__"]);
const IDLE_DISPOSE_MS = 60_000;

// The window keeps one size and one place while it shows: a transparent window that is resized as its cards come
// and go, or moved to a screen of another scale, can show a stale frame for a while (a card cut off at the bottom and
// the side). Where no card is, the pointer passes through to what is under it.
//
// What the pointer is over is decided here, not in the page. A window that ignores mouse events only receives
// forwarded moves, so a page that waits for one before it stops ignoring events loses every click that arrives
// first — the pointer is plainly over the card, and the click still falls through to the app below.
function createNotices({ BrowserWindow, screen, platform = process.platform, onOpen = () => {},
                         setInterval: startTimer = setInterval, clearInterval: stopTimer = clearInterval }) {
  let win = null, ready = null;
  /** The cards, in the window's own coordinates, as the page last reported them. */
  let rects = [];
  let watch = null;
  let idleTimer = null;

  function cancelIdleDispose() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  }

  function scheduleIdleDispose() {
    cancelIdleDispose();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (win && !win.isDestroyed() && !win.isVisible()) {
        stopWatch();
        try { win.destroy(); } catch { /* gone */ }
        win = null;
        ready = null;
        rects = [];
      }
    }, IDLE_DISPOSE_MS);
    if (typeof idleTimer.unref === "function") idleTimer.unref();
  }

  function place() {                                  // only while hidden: on the screen the person is using
    if (!win || win.isDestroyed()) return;
    const point = screen.getCursorScreenPoint();
    const area = screen.getDisplayNearestPoint(point).workArea;
    win.setBounds({ x: Math.round(area.x + area.width - WIDTH - GAP), y: Math.round(area.y + GAP),
                    width: WIDTH, height: HEIGHT });
  }

  function overCard() {
    if (!win || win.isDestroyed()) return false;
    const cursor = screen.getCursorScreenPoint();
    const box = win.getBounds();
    const x = cursor.x - box.x, y = cursor.y - box.y;
    return rects.some((r) => x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height);
  }

  /** Mouse events reach the window only while it is not ignoring them. */
  function applyPointer() {
    if (!win || win.isDestroyed() || !win.setIgnoreMouseEvents) return;
    win.setIgnoreMouseEvents(!overCard(), { forward: true });
  }

  function startWatch() {
    if (watch) return;
    watch = startTimer(applyPointer, WATCH_MS);
    // The window's own lifetime governs the process; the watch must not be what keeps it alive.
    if (typeof watch.unref === "function") watch.unref();
    applyPointer();
  }

  function stopWatch() {
    if (watch) stopTimer(watch);
    watch = null;
  }

  function open() {
    if (win && !win.isDestroyed()) return ready;
    win = new BrowserWindow({
      width: WIDTH, height: HEIGHT, show: false, frame: false, transparent: true, backgroundColor: "#00000000",
      hasShadow: false, resizable: false, movable: false, minimizable: false, maximizable: false,
      fullscreenable: false, skipTaskbar: true, focusable: false, alwaysOnTop: true, acceptFirstMouse: true,
      title: "Nexon notice", ...(platform === "darwin" ? { type: "panel" } : {}),
      webPreferences: { preload: path.join(__dirname, "notice-preload.js"), contextIsolation: true,
                        nodeIntegration: false, sandbox: true,
                        autoplayPolicy: "no-user-gesture-required",     // its chime plays with no click first
                        backgroundThrottling: false },                    // and it paints as soon as it shows
    });
    win.nexonNotice = true;
    if (win.setAlwaysOnTop) win.setAlwaysOnTop(true, "floating");
    if (win.setVisibleOnAllWorkspaces) {
      // keep the app a foreground process on macOS so showing a notice does not drop its Dock icon
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    }
    if (win.setIgnoreMouseEvents) win.setIgnoreMouseEvents(true, { forward: true });
    win.on("closed", () => { win = null; ready = null; rects = []; stopWatch(); });
    ready = new Promise((resolve) => win.webContents.once("did-finish-load", resolve));
    win.loadFile(path.join(__dirname, "notice.html"));
    return ready;
  }

  return {
    async show(note) {
      await open();
      if (!win || win.isDestroyed()) return;
      win.webContents.send("notice", note);
    },
    // from the notice page: whether it has cards (it says none only once it has painted itself empty), where they
    // are, and which one was clicked
    resized(sender, value) {
      if (!win || win.isDestroyed() || sender !== win.webContents) return;
      if (!Number(value)) { stopWatch(); win.hide(); scheduleIdleDispose(); return; }
      cancelIdleDispose();
      if (win.isVisible()) return;
      place();
      win.showInactive();
      startWatch();
    },
    bounds(sender, next) {
      if (!win || win.isDestroyed() || sender !== win.webContents) return;
      // Clamp every rectangle to the window and cap the list: the page is not trusted to keep a
      // click target inside the card area it drew.
      rects = (Array.isArray(next) ? next : [])
        .map((r) => {
          if (!r || !Number.isFinite(r.x) || !Number.isFinite(r.y)
            || !Number.isFinite(r.width) || !Number.isFinite(r.height) || r.width <= 0 || r.height <= 0) return null;
          const x = Math.min(Math.max(0, r.x), WIDTH);
          const y = Math.min(Math.max(0, r.y), HEIGHT);
          const width = Math.min(r.width, WIDTH - x);
          const height = Math.min(r.height, HEIGHT - y);
          return width > 0 && height > 0 ? { x, y, width, height } : null;
        })
        .filter((r) => r !== null)
        .slice(0, MAX_CARDS);
      applyPointer();
    },
    clicked(sender, id) {
      if (!win || win.isDestroyed() || sender !== win.webContents) return;
      const value = String(id || "");
      if (!SYSTEM_TARGETS.has(value) && !SESSION_ID.test(value)) return;
      onOpen(value);
    },
    clear() {                                         // the person is back in the app: they see it there
      if (win && !win.isDestroyed()) win.webContents.send("clear");
    },
    dispose() {                                       // a quit takes the notice window with it
      cancelIdleDispose();
      stopWatch();
      if (win && !win.isDestroyed()) { try { win.destroy(); } catch { /* gone */ } }
      win = null;
      ready = null;
      rects = [];
    },
    get window() { return win; },
  };
}

module.exports = { createNotices };
