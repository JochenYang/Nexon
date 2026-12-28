// Touch swipe input for the built-in browser.
//
// Some H5 document readers only respond to real touch gestures: mouse drags, wheel scrolling and
// PageDown/PageUp do nothing because the page binds touch handlers. CDP's
// Input.dispatchTouchEvent delivers trusted touch events to the webview. The helper frames one
// full gesture at a time per WebContents, only attaches a debugger it owns, and never replays a
// gesture whose touch already started (a partial gesture may already have turned the page).
const SWIPE_DIRECTIONS = ["left", "right", "up", "down"];
const MIN_VIEWPORT_PX = 32;

/** Start and end points of a swipe inside the visible page, or why the viewport cannot take one. */
function swipePath(width, height, direction) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < MIN_VIEWPORT_PX || h < MIN_VIEWPORT_PX) {
    return { ok: false, note: "the page has no visible area to swipe" };
  }
  const dir = SWIPE_DIRECTIONS.includes(direction) ? direction : "left";
  const marginX = Math.min(Math.max(8, Math.round(w * 0.15)), Math.floor(w * 0.3));
  const marginY = Math.min(Math.max(8, Math.round(h * 0.15)), Math.floor(h * 0.3));
  let startX;
  let startY;
  let endX;
  let endY;
  if (dir === "right") {
    startX = marginX; endX = w - marginX; startY = endY = Math.round(h / 2);
  } else if (dir === "up") {
    startY = h - marginY; endY = marginY; startX = endX = Math.round(w / 2);
  } else if (dir === "down") {
    startY = marginY; endY = h - marginY; startX = endX = Math.round(w / 2);
  } else {
    startX = w - marginX; endX = marginX; startY = endY = Math.round(h / 2);
  }
  return { ok: true, direction: dir, startX, startY, endX, endY };
}

/**
 * Page-side script for a synthetic touch gesture, used only when CDP cannot own the webview's
 * debugger (already attached) or cannot attach. It sends one touch sequence, falling back to
 * pointer events when TouchEvent construction is unavailable, and reports which one ran.
 */
function syntheticSwipeScript(path) {
  return `(() => {
    const startX = ${path.startX}, startY = ${path.startY}, endX = ${path.endX}, endY = ${path.endY};
    const target = document.elementFromPoint(Math.round(startX), Math.round(startY))
      || document.body || document.documentElement;
    if (!target || typeof target.dispatchEvent !== "function") {
      return Promise.resolve({ ok: false, note: "the page has no element to receive a touch" });
    }
    let touchMode = false;
    if (typeof Touch === "function" && typeof TouchEvent === "function") {
      try {
        const probe = new Touch({ identifier: 1, target, clientX: startX, clientY: startY });
        new TouchEvent("touchstart", { touches: [probe], targetTouches: [probe], changedTouches: [probe] });
        touchMode = true;
      } catch {
        touchMode = false;
      }
    }
    if (!touchMode && typeof PointerEvent !== "function") {
      return Promise.resolve({ ok: false, note: "the page does not support touch gestures" });
    }
    const fire = (type, x, y) => {
      if (touchMode) {
        const touch = new Touch({
          identifier: 1, target, clientX: x, clientY: y,
          pageX: x + window.scrollX, pageY: y + window.scrollY,
          screenX: x, screenY: y, radiusX: 4, radiusY: 4, force: 1,
        });
        const active = type === "touchend" ? [] : [touch];
        target.dispatchEvent(new TouchEvent(type, {
          bubbles: true, cancelable: true, composed: true,
          touches: active, targetTouches: active, changedTouches: [touch],
        }));
        return;
      }
      const pointerType = type === "touchstart" ? "pointerdown" : type === "touchmove" ? "pointermove" : "pointerup";
      target.dispatchEvent(new PointerEvent(pointerType, {
        bubbles: true, cancelable: true, composed: true, pointerId: 1, pointerType: "touch",
        isPrimary: true, clientX: x, clientY: y, buttons: type === "touchend" ? 0 : 1,
      }));
    };
    return new Promise((resolve) => {
      let step = 0;
      try {
        fire("touchstart", startX, startY);
      } catch {
        resolve({ ok: false, note: "the synthetic touch could not start" });
        return;
      }
      let timer = null;
      timer = setInterval(() => {
        try {
          step += 1;
          const ratio = step / 12;
          fire("touchmove", startX + (endX - startX) * ratio, startY + (endY - startY) * ratio);
          if (step >= 12) {
            if (timer !== null) clearInterval(timer);
            timer = null;
            fire("touchend", endX, endY);
            resolve({ ok: true, mode: touchMode ? "touch" : "pointer" });
          }
        } catch {
          if (timer !== null) clearInterval(timer);
          timer = null;
          resolve({ ok: false, uncertain: true, note: "the synthetic touch was interrupted" });
        }
      }, 16);
    });
  })()`;
}

async function syntheticSwipe(contents, path, targetUrl) {
  if (contents.isDestroyed()) return { ok: false, note: "the browser closed while swiping" };
  if (contents.getURL() !== targetUrl) {
    return { ok: false, note: "the page changed before the swipe started" };
  }
  try {
    const result = await contents.executeJavaScript(syntheticSwipeScript(path), false);
    if (!result || typeof result !== "object") return { ok: false, note: "the touch gesture could not be sent" };
    if (result.ok !== true) {
      const uncertain = result.uncertain === true || /interrupted/.test(String(result.note || ""));
      return {
        ok: false,
        ...(uncertain ? { uncertain: true } : {}),
        note: typeof result.note === "string" && result.note ? result.note : "the touch gesture could not be sent",
      };
    }
    const mode = result.mode === "pointer" ? "pointer" : "touch";
    return {
      ok: true,
      mode: `synthetic-${mode}`,
      note: `(synthetic ${mode} events sent; page change not confirmed)`,
    };
  } catch {
    return { ok: false, note: "the touch gesture could not be sent" };
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function cancelTouch(send) {
  try {
    await send("touchCancel", []);
  } catch { /* the connection may already be gone */ }
}

async function performSwipe(contents, direction, options, targetUrl) {
  const stepMs = Number.isFinite(options.stepMs) ? Math.max(0, options.stepMs) : 16;
  if (!contents || contents.isDestroyed()) return { ok: false, note: "the browser is not open" };
  if (typeof targetUrl !== "string" || !targetUrl || contents.getURL() !== targetUrl) {
    return { ok: false, note: "the page changed before the swipe started" };
  }
  let size = null;
  try {
    size = await contents.executeJavaScript("({ w: window.innerWidth, h: window.innerHeight })", false);
  } catch { /* page not ready */ }
  if (contents.isDestroyed()) return { ok: false, note: "the browser closed while swiping" };
  if (contents.getURL() !== targetUrl) {
    return { ok: false, note: "the page changed before the swipe started" };
  }
  const path = swipePath(size && size.w, size && size.h, direction);
  if (path.ok !== true) return path;
  let attachedByUs = false;
  try {
    // An existing debugger connection belongs to someone else (for example DevTools): never
    // take it over or detach it; use the page-side fallback instead. A missing debugger API on
    // the webview is handled the same way.
    let alreadyAttached = true;
    try {
      if (contents.debugger && typeof contents.debugger.isAttached === "function") {
        alreadyAttached = contents.debugger.isAttached();
      }
      if (!alreadyAttached && typeof contents.debugger?.attach === "function") {
        contents.debugger.attach("1.3");
        attachedByUs = true;
      }
    } catch {
      attachedByUs = false;
    }
    if (!attachedByUs) return await syntheticSwipe(contents, path, targetUrl);

    if (contents.isDestroyed()) return { ok: false, note: "the browser closed while swiping" };
    if (contents.getURL() !== targetUrl) return { ok: false, note: "the page changed before the swipe started" };
    const send = (type, points) => contents.debugger.sendCommand("Input.dispatchTouchEvent", { type, touchPoints: points });
    const point = (x, y) => [{ x: Math.round(x), y: Math.round(y), id: 1, radiusX: 4, radiusY: 4, force: 1 }];
    try {
      await send("touchStart", point(path.startX, path.startY));
    } catch {
      // The gesture never started, so a different input path may still try safely.
      return await syntheticSwipe(contents, path, targetUrl);
    }
    try {
      for (let step = 1; step <= 12; step += 1) {
        if (stepMs > 0) await sleep(stepMs);
        if (contents.isDestroyed()) return { ok: false, note: "the browser closed while swiping" };
        if (contents.isDestroyed()) return { ok: false, note: "the browser closed while swiping" };
        if (contents.getURL() !== targetUrl) {
          await cancelTouch(send);
          return {
            ok: false,
            uncertain: true,
            note: "the page changed while the touch gesture was in progress; check the page before retrying",
          };
        }
        const ratio = step / 12;
        await send("touchMove", point(path.startX + (path.endX - path.startX) * ratio, path.startY + (path.endY - path.startY) * ratio));
      }
      if (contents.isDestroyed()) return { ok: false, note: "the browser closed while swiping" };
      if (contents.getURL() !== targetUrl) {
        await cancelTouch(send);
        return {
          ok: false,
          uncertain: true,
          note: "the page changed while the touch gesture was in progress; check the page before retrying",
        };
      }
      await send("touchEnd", []);
      return { ok: true, mode: "cdp", note: "(touch gesture sent; page change not confirmed)" };
    } catch {
      await cancelTouch(send);
      return {
        ok: false,
        uncertain: true,
        note: "the touch gesture was interrupted after it started; the page may have changed - check with read or screenshot before retrying",
      };
    }
  } finally {
    if (attachedByUs && !contents.isDestroyed()) {
      try { contents.debugger.detach(); } catch { /* already detached */ }
    }
  }
}

const pending = new WeakMap();

/** Run one gesture at a time per WebContents so two calls never interleave touch points. */
function serialize(contents, task) {
  const previous = pending.get(contents) || Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  pending.set(contents, run.then(() => {}, () => {}));
  return run;
}

async function swipe(contents, direction, options = {}) {
  if (!contents || (typeof contents.isDestroyed === "function" && contents.isDestroyed())) {
    return { ok: false, note: "the browser is not open" };
  }
  // The target page is fixed when the call is queued: a queued gesture must not run against a
  // document that replaced the one the caller asked for.
  const targetUrl = typeof contents.getURL === "function" ? contents.getURL() : "";
  return serialize(contents, () => performSwipe(contents, direction, options, targetUrl));
}

module.exports = { swipe, swipePath, syntheticSwipeScript, SWIPE_DIRECTIONS, MIN_VIEWPORT_PX };
