// Click-through HUD overlay shown only while foreground computer batches run. It covers the
// whole virtual desktop (every display) so a target window on a second monitor still gets its
// border, and draws that border around the window the batch works on.
// Content protection (WDA_EXCLUDEFROMCAPTURE on Windows) keeps it invisible to desktop captures
// so the model sees the real underlying apps rather than its own annotations.
const path = require("node:path");

/**
 * The union of every display, in DIP screen coordinates: a window on a second monitor needs the
 * overlay to reach it, and each display's own bounds already carry its scale factor.
 */
function desktopBounds(screen) {
  let displays = [];
  try {
    displays = screen.getAllDisplays();
  } catch {
    displays = [];
  }
  if (!Array.isArray(displays) || displays.length === 0) {
    const primary = screen.getPrimaryDisplay();
    return primary?.bounds ?? { x: 0, y: 0, width: 1920, height: 1080 };
  }
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const display of displays) {
    const b = display?.bounds;
    if (!b || !(b.width > 0) || !(b.height > 0)) continue;
    left = Math.min(left, b.x);
    top = Math.min(top, b.y);
    right = Math.max(right, b.x + b.width);
    bottom = Math.max(bottom, b.y + b.height);
  }
  if (!Number.isFinite(left) || right <= left || bottom <= top) {
    const primary = screen.getPrimaryDisplay();
    return primary?.bounds ?? { x: 0, y: 0, width: 1920, height: 1080 };
  }
  return { x: Math.round(left), y: Math.round(top), width: Math.round(right - left), height: Math.round(bottom - top) };
}

/** Physical screen pixels (the helper's coordinates) to DIP where the overlay window lives. */
function toDip(screen, point) {
  if (typeof screen.screenToDipPoint === "function") {
    try {
      const dip = screen.screenToDipPoint({ x: point.x, y: point.y });
      if (dip && Number.isFinite(dip.x) && Number.isFinite(dip.y)) return dip;
    } catch { /* fall through to the ratio below */ }
  }
  // Older Electron without screenToDipPoint: the primary display's own ratio is the best
  // available answer, and a single-display machine is exactly right.
  const primary = screen.getPrimaryDisplay();
  const bounds = primary?.bounds ?? { x: 0, y: 0, width: 1920, height: 1080 };
  const size = primary?.size ?? bounds;
  const ratio = size.width > 0 ? bounds.width / size.width : 1;
  return { x: point.x * ratio, y: point.y * ratio };
}

/** A physical screen rectangle in the overlay's own (DIP) coordinates. */
function rectToDip(screen, rect) {
  if (!rect || !(rect.w > 0) || !(rect.h > 0)) return null;
  const topLeft = toDip(screen, { x: rect.x, y: rect.y });
  const bottomRight = toDip(screen, { x: rect.x + rect.w, y: rect.y + rect.h });
  const width = bottomRight.x - topLeft.x;
  const height = bottomRight.y - topLeft.y;
  if (!(width > 0) || !(height > 0)) return null;
  return { x: topLeft.x, y: topLeft.y, w: width, h: height };
}

/** Drawing fields of a batch action the HUD draws: coordinates, stroke points, drag box and key label. */
const ACTION_DRAW_FIELDS = ["kind", "x", "y", "x2", "y2", "dx", "dy", "points", "keys", "button", "delta"];

/**
 * The subset of an overlay event the HUD is allowed to see. Only drawing fields cross into the
 * renderer: text typed, paths, element ids and window titles stay in the main process.
 */
function drawingEvent(event) {
  if (!event || typeof event !== "object") return null;
  const out = { kind: event.kind };
  for (const key of ["reason", "screenW", "screenH", "outW", "outH", "actionsCount", "target", "hudX", "session", "seq", "batch"]) {
    if (event[key] !== undefined) out[key] = event[key];
  }
  if (event.action && typeof event.action === "object") {
    const action = {};
    for (const key of ACTION_DRAW_FIELDS) {
      if (event.action[key] !== undefined) action[key] = event.action[key];
    }
    out.action = action;
  }
  return out;
}

/**
 * Orders overlay events across conversations: each conversation's events carry an increasing
 * `seq`, and an event older than the last one seen for that conversation is dropped so a late
 * write cannot override a newer state. Events from a background batch are dropped outright.
 */
function createOverlayOrder() {
  const lastSeq = new Map();
  let owner = null;
  return {
    accept(event) {
      if (!event || typeof event !== "object") return false;
      if (event.background === true) return false;
      const session = typeof event.session === "string" && event.session ? event.session : null;
      const seq = typeof event.seq === "number" && Number.isFinite(event.seq) ? event.seq : null;
      if (session && seq !== null) {
        const previous = lastSeq.get(session);
        if (previous !== undefined && seq <= previous) return false;
      }
      if (session) {
        if (event.kind === "start") {
          owner = { session, batch: event.batch };
        } else if (owner) {
          if (owner.session !== session) {
            // Another conversation's event must not move or close the HUD the owner drives.
            return false;
          }
          if (typeof event.batch === "number" && typeof owner.batch === "number" && event.batch < owner.batch) {
            return false;
          }
        }
      }
      if (session && seq !== null) lastSeq.set(session, seq);
      return true;
    },
    reset() {
      lastSeq.clear();
      owner = null;
    },
  };
}

function createOverlay({ BrowserWindow, screen, platform = process.platform }) {
  let win = null;
  let ready = null;
  let hideTimer = null;
  const order = createOverlayOrder();

  function primaryBounds() {
    return desktopBounds(screen);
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

  /**
   * A screenshot pixel inside the overlay's window: the frame is the whole virtual desktop
   * scaled to the screenshot, so the ratio is per axis and the overlay's own origin is removed.
   */
  function mapPoint(event, x, y) {
    const b = primaryBounds();
    const outW = Number(event?.outW) > 0 ? Number(event.outW) : b.width;
    const outH = Number(event?.outH) > 0 ? Number(event.outH) : b.height;
    const scaleX = outW > 0 ? (Number(event?.screenW) > 0 ? Number(event.screenW) : b.width) / outW : 1;
    const scaleY = outH > 0 ? (Number(event?.screenH) > 0 ? Number(event.screenH) : b.height) / outH : 1;
    const physical = { x: Number(x) * scaleX, y: Number(y) * scaleY };
    const dip = toDip(screen, physical);
    return { x: Math.round(dip.x - b.x), y: Math.round(dip.y - b.y) };
  }

  /** The primary display's centre in the overlay window's own coordinates. */
  function hudCenterX() {
    const b = primaryBounds();
    const primary = screen.getPrimaryDisplay()?.bounds ?? b;
    return Math.round(primary.x + primary.width / 2 - b.x);
  }

  return {
    async handle(event) {
      if (!event || typeof event !== "object") return;
      if (!order.accept(event)) return;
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
        win.webContents.send("overlay-event", drawingEvent({ ...event, hudX: hudCenterX() }));
        return;
      }
      let mapped = event;
      if (kind === "start") {
        // The border is drawn in the overlay window's own coordinates, inside a window that
        // spans every display; a batch without a target hides any previous border.
        const box = event.target && typeof event.target === "object" ? rectToDip(screen, event.target) : null;
        const b = primaryBounds();
        mapped = {
          ...event,
          target: box ? { x: box.x - b.x, y: box.y - b.y, w: box.w, h: box.h } : null,
        };
      }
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
      win.webContents.send("overlay-event", drawingEvent({ ...mapped, hudX: hudCenterX() }));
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

module.exports = { createOverlay, desktopBounds, rectToDip, drawingEvent, createOverlayOrder };
