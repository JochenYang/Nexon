// Page-side keyboard and touch helpers injected into the controlled tab by background.js.
// Kept in a separate classic script (loaded with importScripts) so the same functions can be
// executed directly in tests against a fake DOM and clock.
var NexonTouch = (() => {
  const pressPage = (key) => {
    const target = document.activeElement || document.body;
    if (key === "Ctrl+A") {
      if (typeof target.select === "function") {
        target.select();
        return { ok: true };
      }
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(target.isContentEditable ? target : document.body);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      return { ok: true };
    }
    const init = { key, bubbles: true, cancelable: true };
    const allowed = target.dispatchEvent(new KeyboardEvent("keydown", init));
    if (!allowed) {
      // The page handled and cancelled the key: its own submit/click must not also run.
      target.dispatchEvent(new KeyboardEvent("keyup", init));
      return { ok: true };
    }
    if (key === "Enter" && target.tagName === "INPUT") {
      const form = target.form;
      if (form) {
        form.requestSubmit ? form.requestSubmit() : form.submit();
        return { ok: true };
      }
    }
    if (key === "Enter" && (target.tagName === "BUTTON" || target.getAttribute("role") === "button")) {
      target.click();
    }
    target.dispatchEvent(new KeyboardEvent("keypress", init));
    target.dispatchEvent(new KeyboardEvent("keyup", init));
    // Synthetic KeyboardEvents do not run the browser's default scroll action, so perform the
    // navigation keys explicitly once the page did not cancel the event. Only the nearest scrollable
    // container that can still move in that direction is scrolled, and by its own visible height,
    // so an inner reader and the outer page never move together.
    if (allowed) {
      const root = document.scrollingElement || document.documentElement;
      const candidates = [];
      let node = document.activeElement;
      while (node && node !== document.body && node !== document.documentElement) {
        if (node.scrollHeight > node.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(node).overflowY)) {
          candidates.push(node);
        }
        node = node.parentElement;
      }
      if (root && !candidates.includes(root)) candidates.push(root);
      // Choose the nearest container with room to move in that direction before scrolling: a
      // smooth-scrolling target changes scrollTop on a later frame, so checking the position right
      // after the call would wrongly move on to the outer container as well.
      const pickScroller = (delta) => {
        for (const scroller of candidates) {
          const isRoot = scroller === root;
          const max = isRoot ? document.documentElement.scrollHeight - window.innerHeight : scroller.scrollHeight - scroller.clientHeight;
          const before = isRoot ? window.scrollY : scroller.scrollTop;
          if (delta > 0 ? before < max - 1 : before > 1) return scroller;
        }
        return null;
      };
      const scrollBy = (scroller, delta) => {
        const isRoot = scroller === root;
        const max = isRoot ? document.documentElement.scrollHeight - window.innerHeight : scroller.scrollHeight - scroller.clientHeight;
        const before = isRoot ? window.scrollY : scroller.scrollTop;
        const target = Math.max(0, Math.min(max, before + delta));
        if (isRoot) window.scrollTo(0, target);
        else if (typeof scroller.scrollTo === "function") scroller.scrollTo(0, target);
        else scroller.scrollTop = target;
      };
      if (key === "PageDown" || key === "Space" || key === "PageUp") {
        const sign = key === "PageUp" ? -1 : 1;
        const scroller = pickScroller(sign);
        if (scroller) {
          const isRoot = scroller === root;
          const height = isRoot ? window.innerHeight : scroller.clientHeight;
          scrollBy(scroller, Math.max(40, Math.round(height * 0.9)) * sign);
        }
      } else if (key === "ArrowDown" || key === "ArrowUp") {
        const sign = key === "ArrowUp" ? -1 : 1;
        const scroller = pickScroller(sign);
        if (scroller) scrollBy(scroller, 60 * sign);
      } else if (key === "Home" || key === "End") {
        const toEnd = key === "End";
        for (const scroller of candidates) {
          const isRoot = scroller === root;
          const max = isRoot ? document.documentElement.scrollHeight - window.innerHeight : scroller.scrollHeight - scroller.clientHeight;
          const before = isRoot ? window.scrollY : scroller.scrollTop;
          const target = toEnd ? max : 0;
          if (Math.abs(target - before) <= 0.5) continue;
          if (isRoot) window.scrollTo(0, target);
          else if (typeof scroller.scrollTo === "function") scroller.scrollTo(0, target);
          else scroller.scrollTop = target;
          break;
        }
      }
    }
    return { ok: true };
  };

  const swipePage = (direction) => {
    const width = window.innerWidth;
    const height = window.innerHeight;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 32 || height < 32) {
      return { ok: false, note: "the page has no visible area to swipe" };
    }
    const marginX = Math.min(Math.max(8, Math.round(width * 0.15)), Math.floor(width * 0.3));
    const marginY = Math.min(Math.max(8, Math.round(height * 0.15)), Math.floor(height * 0.3));
    let startX;
    let startY;
    let endX;
    let endY;
    if (direction === "right") {
      startX = marginX; endX = width - marginX; startY = endY = Math.round(height / 2);
    } else if (direction === "up") {
      startY = height - marginY; endY = marginY; startX = endX = Math.round(width / 2);
    } else if (direction === "down") {
      startY = marginY; endY = height - marginY; startX = endX = Math.round(width / 2);
    } else {
      startX = width - marginX; endX = marginX; startY = endY = Math.round(height / 2);
    }
    const target = document.elementFromPoint(Math.round(startX), Math.round(startY))
      || document.body || document.documentElement;
    if (!target || typeof target.dispatchEvent !== "function") {
      return { ok: false, note: "the page has no element to receive a touch" };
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
      return { ok: false, note: "the page does not support touch gestures" };
    }
    const identifier = Date.now() % 100000;
    const firePointer = (type, x, y, buttons) => {
      if (typeof PointerEvent !== "function") return;
      const pointerType = type === "touchstart" ? "pointerdown" : type === "touchmove" ? "pointermove" : "pointerup";
      target.dispatchEvent(new PointerEvent(pointerType, {
        bubbles: true, cancelable: true, composed: true, pointerId: 1, pointerType: "touch",
        isPrimary: true, clientX: x, clientY: y, buttons,
      }));
    };
    const fire = (type, x, y) => {
      if (touchMode) {
        const touch = new Touch({
          identifier, target, clientX: x, clientY: y,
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
      firePointer(type, x, y, type === "touchend" ? 0 : 1);
    };
    return new Promise((resolve) => {
      let step = 0;
      let timer = null;
      const finish = (ok, interrupted = false) => {
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
        resolve(ok
          ? { ok: true, mode: touchMode ? "touch" : "pointer" }
          : { ok: false, ...(interrupted ? { uncertain: true } : {}), note: "the touch gesture was interrupted" });
      };
      try {
        fire("touchstart", startX, startY);
      } catch {
        finish(false);
        return;
      }
      timer = setInterval(() => {
        try {
          step += 1;
          const ratio = step / 12;
          fire("touchmove", startX + (endX - startX) * ratio, startY + (endY - startY) * ratio);
          if (step >= 12) {
            fire("touchend", endX, endY);
            finish(true);
          }
        } catch {
          finish(false, true);
        }
      }, 16);
    });
  };

  return { pressPage, swipePage };
})();
if (typeof module !== "undefined" && module.exports) module.exports = NexonTouch;
