// What the page cannot do by itself: ask the system for a folder, hear the application menu, raise a hand in the
// Dock when a turn ends in the background, show its own notice and come to the front when it is clicked, and
// know where a dropped file is. Everything else goes through the same local API the browser uses.
const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("nexonDesktop", {
  platform: process.platform,
  pickFolder: () => ipcRenderer.invoke("pick-folder"),
  listFonts: () => ipcRenderer.invoke("fonts:list"),
  saveAs: (name) => ipcRenderer.invoke("save-as", String(name)),
  saveFileAs: (cwd, filePath) => ipcRenderer.invoke("file:save-as", { cwd: String(cwd ?? ""), path: String(filePath ?? "") }),
  restartService: () => ipcRenderer.invoke("restart-service"),
  checkUpdates: () => ipcRenderer.invoke("check-updates"),
  installUpdate: () => ipcRenderer.invoke("install-update"),
  getUpdateState: () => ipcRenderer.invoke("get-update-state"),
  onUpdateState: (listener) => {
    const forward = (_event, state) => listener(state);
    ipcRenderer.on("update-state", forward);
    return () => ipcRenderer.removeListener("update-state", forward);
  },
  exportDiagnostics: () => ipcRenderer.invoke("export-diagnostics"),
  saveUIState: (changes) => ipcRenderer.invoke("save-ui-state", changes),
  ackUIState: (changes) => ipcRenderer.invoke("ack-ui-state", changes),
  lastFolder: () => ipcRenderer.invoke("last-folder"),
  rememberFolder: (folder) => ipcRenderer.send("folder", folder === null ? null : String(folder)),
  attention: () => ipcRenderer.send("attention"),
  // the dot on the taskbar button: how many conversations wait on the person, failed or replied, and its description
  taskbarBadge: (report) => ipcRenderer.send("taskbar-badge", report),
  focus: () => ipcRenderer.send("focus"),
  notify: (title, body, id, look) => ipcRenderer.send("notify", String(title || ""), String(body || ""),
    String(id || ""), { ok: Boolean(look?.ok), dark: Boolean(look?.dark), lang: String(look?.lang || ""),
      kind: String(look?.kind || "reply"), sound: look?.sound !== false }),
  // a file dropped on the page or picked: its path on disk ("" for one that has none, such as pasted data)
  pathFor: (file) => { try { return webUtils.getPathForFile(file) || ""; } catch { return ""; } },
  thumbnailFor: async (file) => {
    try {
      const path = webUtils.getPathForFile(file);
      return path ? await ipcRenderer.invoke("file-thumbnail", path) : "";
    } catch { return ""; }
  },
  // Returns the way to stop listening: a component that mounts and unmounts must not stack listeners.
  onCommand: (listener) => {
    const forward = (_event, name, value) => listener(name, value);
    ipcRenderer.on("command", forward);
    return () => ipcRenderer.removeListener("command", forward);
  },
  // The page's own title bar: window controls, the commands only the shell can run, and the clipboard.
  minimizeWindow: () => ipcRenderer.invoke("window-minimize"),
  toggleMaximizeWindow: () => ipcRenderer.invoke("window-toggle-maximize"),
  closeWindow: () => ipcRenderer.invoke("window-close"),
  windowCloseAction: (action) => ipcRenderer.invoke("window-close-action", String(action || "")),
  syncTray: () => ipcRenderer.invoke("sync-tray"),
  isWindowMaximized: () => ipcRenderer.invoke("window-is-maximized"),
  onWindowMaximized: (listener) => {
    const forward = (_event, value) => listener(Boolean(value));
    ipcRenderer.on("window-maximized", forward);
    return () => ipcRenderer.removeListener("window-maximized", forward);
  },
  pageCommand: (name) => ipcRenderer.invoke("page-command", String(name)),
  clipboardReadText: () => ipcRenderer.invoke("clipboard-read-text"),
  clipboardWriteText: (text) => ipcRenderer.invoke("clipboard-write-text", String(text ?? "")),
  // The built-in browser's page is a webview the renderer owns; a link meant for the outside is
  // handed to the system browser.
  openExternal: (url) => ipcRenderer.invoke("open-external", String(url ?? "")),
  openImageSystem: (payload) => ipcRenderer.invoke("open-image-system", payload),
  clearBrowserData: () => ipcRenderer.invoke("browser-clear-data"),
  browserExtensionStatus: () => ipcRenderer.invoke("browser-extension-status"),
  browserExtensionInstall: (browser) => ipcRenderer.invoke("browser-extension-install", String(browser ?? "")),
  browserExtensionUninstall: (browser) => ipcRenderer.invoke("browser-extension-uninstall", String(browser ?? "")),
  browserExtensionOpenPage: (browser) => ipcRenderer.invoke("browser-extension-open-page", String(browser ?? "")),
  browserExtensionOpenFolder: (browser) => ipcRenderer.invoke("browser-extension-open-folder", String(browser ?? "")),
  pickFile: () => ipcRenderer.invoke("pick-file"),
  pickApplication: () => ipcRenderer.invoke("pick-application"),
  // The shell's own windows: a small always-on-top launcher, and a read-only view of a file. The
  // file is fetched by the page over the local API; the shell never reads a path itself, and the
  // view only ever receives text. An approval is not a window: it is the card in the conversation.
  quickWindow: () => ipcRenderer.invoke("quick-window"),
  quickTarget: () => ipcRenderer.invoke("quick-target"),
  hideWindow: () => ipcRenderer.invoke("hide-window"),
  openFileWindow: (payload) => ipcRenderer.invoke("open-file-window", payload),  // A saved keybinding is read by the shell when it builds the window menu; this rebuilds it.
  rebuildMenu: () => ipcRenderer.invoke("menu-rebuild"),
});
