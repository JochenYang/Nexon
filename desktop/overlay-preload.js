// Preload bridge for the transparent foreground-control overlay window.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("nexonOverlay", {
  onEvent: (listener) => ipcRenderer.on("overlay-event", (_event, payload) => listener(payload)),
});
