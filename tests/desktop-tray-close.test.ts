import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const tray = require("../desktop/tray.js");

test("tray locale resolution falls back to system locale and english", () => {
  assert.equal(tray.resolveTrayLocale("zh-CN", "en-US"), "zh-CN");
  assert.equal(tray.resolveTrayLocale("system", "zh-TW"), "zh-CN");
  assert.equal(tray.resolveTrayLocale("system", "ja-JP"), "ja");
  assert.equal(tray.resolveTrayLocale("system", "ko-KR"), "ko");
  assert.equal(tray.resolveTrayLocale("system", "fr-FR"), "fr");
  assert.equal(tray.resolveTrayLocale("system", "es-ES"), "es");
  assert.equal(tray.resolveTrayLocale("system", "de-DE"), "en");
});

test("close action decision respects quitting, smoke, preference and tray availability", () => {
  assert.equal(tray.normalizeCloseAction("minimize"), "minimize");
  assert.equal(tray.normalizeCloseAction("quit"), "quit");
  assert.equal(tray.normalizeCloseAction("invalid"), "ask");

  assert.equal(tray.decideCloseAction({ isQuitting: true, closeAction: "ask", trayAvailable: true }), "allow");
  assert.equal(tray.decideCloseAction({ smoke: true, closeAction: "ask", trayAvailable: true }), "allow");
  assert.equal(tray.decideCloseAction({ closeAction: "quit", trayAvailable: true }), "quit");
  assert.equal(tray.decideCloseAction({ closeAction: "minimize", trayAvailable: true }), "minimize");
  assert.equal(tray.decideCloseAction({ closeAction: "minimize", trayAvailable: false }), "quit");
  assert.equal(tray.decideCloseAction({ closeAction: "ask", trayAvailable: true, rendererReady: true }), "ask");
  assert.equal(tray.decideCloseAction({ closeAction: "ask", trayAvailable: true, rendererReady: false }), "fallback-ask");
});

test("tray controller builds menu, toggles show/hide label, and disposes cleanly", () => {
  let visible = true;
  let lastMenu: Array<{ label?: string; type?: string; click?: () => void }> = [];
  let destroyed = false;
  const calls: string[] = [];

  class MockTray {
    constructor(public icon: unknown) {}
    setToolTip() {}
    setContextMenu(menu: typeof lastMenu) { lastMenu = menu; }
    on() {}
    isDestroyed() { return destroyed; }
    destroy() { destroyed = true; }
  }

  const ctrl = tray.createTrayController({
    Tray: MockTray,
    Menu: { buildFromTemplate: (tpl: typeof lastMenu) => tpl },
    nativeImage: {
      createFromPath: () => ({
        isEmpty: () => false,
        resize: (opts: unknown) => ({ resized: opts }),
      }),
    },
    iconPath: "desktop/build/icon.png",
    platform: "win32",
    getLocale: () => "zh-CN",
    isWindowVisible: () => visible,
    onShowWindow: () => { visible = true; calls.push("show"); },
    onHideWindow: () => { visible = false; calls.push("hide"); },
    onNewChat: () => calls.push("new"),
    onQuickWindow: () => calls.push("quick"),
    onSettings: () => calls.push("settings"),
    onCheckUpdates: () => calls.push("updates"),
    onQuit: () => calls.push("quit"),
  });

  assert.equal(ctrl.init(), true);
  assert.equal(ctrl.hasTray(), true);
  assert.equal(lastMenu[0]?.label, "隐藏到托盘");
  assert.equal(lastMenu[lastMenu.length - 1]?.label, "退出 Nexon");

  lastMenu[0]?.click?.();
  assert.deepEqual(calls, ["hide"]);

  ctrl.update();
  assert.equal(lastMenu[0]?.label, "显示主窗口");

  lastMenu[lastMenu.length - 1]?.click?.();
  assert.deepEqual(calls, ["hide", "quit"]);

  ctrl.dispose();
  assert.equal(ctrl.hasTray(), false);
});

test("tray controller resolves 'system' language using getSystemLocale", () => {
  let lastMenu: Array<{ label?: string }> = [];
  class MockTray {
    setToolTip() {}
    setContextMenu(menu: typeof lastMenu) { lastMenu = menu; }
    on() {}
    isDestroyed() { return false; }
    destroy() {}
  }

  const ctrl = tray.createTrayController({
    Tray: MockTray,
    Menu: { buildFromTemplate: (tpl: typeof lastMenu) => tpl },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize: () => ({}) }) },
    iconPath: "desktop/build/icon.png",
    platform: "win32",
    getLocale: () => "system",
    getSystemLocale: () => "zh-CN",
    isWindowVisible: () => true,
    onShowWindow: () => {},
    onHideWindow: () => {},
    onNewChat: () => {},
    onQuickWindow: () => {},
    onSettings: () => {},
    onCheckUpdates: () => {},
    onQuit: () => {},
  });

  assert.equal(ctrl.init(), true);
  assert.equal(lastMenu[0]?.label, "隐藏到托盘");
  assert.equal(lastMenu[lastMenu.length - 1]?.label, "退出 Nexon");
  ctrl.dispose();
});
