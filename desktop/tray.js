// System tray and window close-action helpers for the desktop shell.
// Pure helpers are exported so Node tests can verify label resolution and close behavior directly.

const TRAY_LABELS = {
  "zh-CN": {
    tooltip: "Nexon",
    show: "显示主窗口",
    hide: "隐藏到托盘",
    newChat: "新建会话",
    quick: "快速窗口",
    settings: "设置",
    updates: "检查更新",
    quit: "退出 Nexon",
  },
  en: {
    tooltip: "Nexon",
    show: "Show Nexon",
    hide: "Hide to tray",
    newChat: "New conversation",
    quick: "Quick window",
    settings: "Settings",
    updates: "Check for updates",
    quit: "Quit Nexon",
  },
  ja: {
    tooltip: "Nexon",
    show: "Nexon を表示",
    hide: "トレイに隠す",
    newChat: "新しい会話",
    quick: "クイックウィンドウ",
    settings: "設定",
    updates: "アップデートを確認",
    quit: "Nexon を終了",
  },
  ko: {
    tooltip: "Nexon",
    show: "Nexon 표시",
    hide: "트레이로 숨기기",
    newChat: "새 대화",
    quick: "빠른 창",
    settings: "설정",
    updates: "업데이트 확인",
    quit: "Nexon 종료",
  },
  fr: {
    tooltip: "Nexon",
    show: "Afficher Nexon",
    hide: "Masquer dans la barre",
    newChat: "Nouvelle conversation",
    quick: "Fenêtre rapide",
    settings: "Paramètres",
    updates: "Rechercher des mises à jour",
    quit: "Quitter Nexon",
  },
  es: {
    tooltip: "Nexon",
    show: "Mostrar Nexon",
    hide: "Ocultar en la bandeja",
    newChat: "Nueva conversación",
    quick: "Ventana rápida",
    settings: "Configuración",
    updates: "Buscar actualizaciones",
    quit: "Salir de Nexon",
  },
};

function resolveTrayLocale(setting, systemLocale = "") {
  const candidate = setting && setting !== "system" ? String(setting) : String(systemLocale || "");
  if (candidate.startsWith("zh")) return "zh-CN";
  if (candidate.startsWith("ja")) return "ja";
  if (candidate.startsWith("ko")) return "ko";
  if (candidate.startsWith("fr")) return "fr";
  if (candidate.startsWith("es")) return "es";
  return "en";
}

function trayLabelsFor(locale) {
  return TRAY_LABELS[resolveTrayLocale(locale)] || TRAY_LABELS.en;
}

function normalizeCloseAction(value) {
  if (value === "minimize" || value === "quit" || value === "ask") return value;
  return "ask";
}

/** Decide what clicking the window close control does given the current state and saved setting. */
function decideCloseAction({ isQuitting = false, smoke = false, closeAction = "ask", trayAvailable = false, rendererReady = true } = {}) {
  if (isQuitting || smoke) return "allow";
  const action = normalizeCloseAction(closeAction);
  if (action === "quit") return "quit";
  if (action === "minimize") return trayAvailable ? "minimize" : "quit";
  return rendererReady ? "ask" : "fallback-ask";
}

function createTrayTemplate({ labels, windowVisible, onToggleWindow, onNewChat, onQuickWindow, onSettings, onCheckUpdates, onQuit }) {
  return [
    { label: windowVisible ? labels.hide : labels.show, click: onToggleWindow },
    { label: labels.newChat, click: onNewChat },
    { label: labels.quick, click: onQuickWindow },
    { type: "separator" },
    { label: labels.settings, click: onSettings },
    { label: labels.updates, click: onCheckUpdates },
    { type: "separator" },
    { label: labels.quit, click: onQuit },
  ];
}

function createTrayController({ Tray, Menu, nativeImage, iconPath, platform, getLocale, getSystemLocale = () => "", isWindowVisible, onShowWindow, onHideWindow, onNewChat, onQuickWindow, onSettings, onCheckUpdates, onQuit }) {
  let tray = null;

  function makeIcon() {
    const img = nativeImage.createFromPath(iconPath);
    if (!img || img.isEmpty?.()) return iconPath;
    const size = platform === "darwin" ? 18 : platform === "linux" ? 22 : 16;
    return img.resize({ width: size, height: size, quality: "best" });
  }

  function update() {
    if (!tray || tray.isDestroyed?.()) return false;
    const labels = trayLabelsFor(resolveTrayLocale(getLocale(), getSystemLocale()));
    tray.setToolTip?.(labels.tooltip);
    const visible = Boolean(isWindowVisible());
    const menu = Menu.buildFromTemplate(createTrayTemplate({
      labels,
      windowVisible: visible,
      onToggleWindow: () => {
        if (isWindowVisible()) onHideWindow();
        else onShowWindow();
      },
      onNewChat,
      onQuickWindow,
      onSettings,
      onCheckUpdates,
      onQuit,
    }));
    tray.setContextMenu(menu);
    return true;
  }

  function init() {
    if (tray && !tray.isDestroyed?.()) {
      update();
      return true;
    }
    try {
      tray = new Tray(makeIcon());
      tray.on?.("click", () => onShowWindow());
      tray.on?.("double-click", () => onShowWindow());
      update();
      return true;
    } catch {
      tray = null;
      return false;
    }
  }

  function hasTray() {
    return Boolean(tray && !tray.isDestroyed?.());
  }

  function dispose() {
    if (!tray) return;
    try {
      if (!tray.isDestroyed?.()) tray.destroy();
    } catch {
      // exiting
    }
    tray = null;
  }

  return { init, update, hasTray, dispose };
}

module.exports = {
  TRAY_LABELS,
  resolveTrayLocale,
  trayLabelsFor,
  normalizeCloseAction,
  decideCloseAction,
  createTrayTemplate,
  createTrayController,
};
