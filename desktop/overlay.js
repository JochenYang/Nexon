// Click-through full-screen HUD overlay shown only while foreground computer batches run.
// Content protection (WDA_EXCLUDEFROMCAPTURE on Windows) keeps it invisible to desktop captures
// so the model sees the real underlying apps rather than its own annotations.
const path = require("node:path");

function createOverlay({ BrowserWindow, screen, platform = process.platform }) {
  let win = null;
  let ready = null;
  let hideTimer = null;

  function primaryBounds() {
    const primary = screen.getPrimaryDisplay();
    return primary?.bounds ?? { x: 0, y: 0, width: 1920, height: 1080 };
  }

  function place() {
    if (!win || win.isDestroyed()) return;
    const b = primaryBounds();
    win.setBounds({ x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) });
  }

  function open() {
    if (win && !win.isDestroyed()) return ready;
    const b = primaryBounds();
    win = new BrowserWindow({
      x: Math.round(b.x),
      y: Math.round(b.y),
      width: Math.round(b.width),
      height: Math.round(b.height),
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      alwaysOnTop: true,
      title: "Nexon overlay",
      ...(platform === "darwin" ? { type: "panel" } : {}),
      webPreferences: {
        preload: path.join(__dirname, "overlay-preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    if (win.setAlwaysOnTop) win.setAlwaysOnTop(true, "screen-saver");
    if (win.setIgnoreMouseEvents) win.setIgnoreMouseEvents(true, { forward: false });
    if (win.setContentProtection) win.setContentProtection(true);
    if (win.setVisibleOnAllWorkspaces) {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    }
    win.on("closed", () => {
      win = null;
      ready = null;
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = null;
    });
    ready = new Promise((resolve) => win.webContents.once("did-finish-load", resolve));
    win.loadFile(path.join(__dirname, "overlay.html"));
    return ready;
  }

  function mapPoint(event, x, y) {
    const b = primaryBounds();
    const outW = Number(event?.outW) > 0 ? Number(event.outW) : b.width;
    const outH = Number(event?.outH) > 0 ? Number(event.outH) : b.height;
    return {
      x: Math.round((Number(x) / outW) * b.width),
      y: Math.round((Number(y) / outH) * b.height),
    };
  }

  return {
    async handle(event) {
      if (!event || typeof event !== "object") return;
      const kind = String(event.kind || "");
      if (kind === "hide") {
        if (hideTimer) clearTimeout(hideTimer);
        hideTimer = null;
        if (win && !win.isDestroyed()) win.hide();
        return;
      }
      await open();
      if (!win || win.isDestroyed()) return;
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
      if (kind === "start") {
        place();
        if (!win.isVisible()) win.showInactive();
      }
      if (kind === "paused") {
        place();
        if (!win.isVisible()) win.showInactive();
        win.webContents.send("overlay-event", event);
        return;
      }
      let mapped = event;
      if (kind === "action" && event.action && typeof event.action === "object") {
        const a = { ...event.action };
        if (typeof a.x === "number" && typeof a.y === "number") {
          const p = mapPoint(event, a.x, a.y);
          a.x = p.x;
          a.y = p.y;
        }
        if (typeof a.x2 === "number" && typeof a.y2 === "number") {
          const p2 = mapPoint(event, a.x2, a.y2);
          a.x2 = p2.x;
          a.y2 = p2.y;
        }
        mapped = { ...event, action: a };
        if (!win.isVisible()) {
          place();
          win.showInactive();
        }
      }
      win.webContents.send("overlay-event", mapped);
      if (kind === "resumed") {
        hideTimer = setTimeout(() => {
          hideTimer = null;
          if (win && !win.isDestroyed()) win.hide();
        }, 90_000);
        hideTimer.unref?.();
      } else if (kind === "end") {
        // Keep the top HUD visible while the model thinks between batches; safety timeout only
        // clears it if a turn crashes before emitting `session_end`.
        hideTimer = setTimeout(() => {
          hideTimer = null;
          if (win && !win.isDestroyed()) win.hide();
        }, 90_000);
        hideTimer.unref?.();
      } else if (kind === "session_end" || kind === "takeover") {
        const delayMs = kind === "takeover" ? 1400 : 750;
        hideTimer = setTimeout(() => {
          hideTimer = null;
          if (win && !win.isDestroyed()) win.hide();
        }, delayMs);
        hideTimer.unref?.();
      }
    },
    close() {
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = null;
      if (win && !win.isDestroyed()) win.close();
      win = null;
      ready = null;
    },
  };
}

module.exports = { createOverlay };
