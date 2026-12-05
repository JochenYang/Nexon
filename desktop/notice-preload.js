// The notice card's page hears new notices and says whether it has cards, where they are and
// what was clicked; nothing more.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("freehandNotice", {
  onNotice: (listener) => ipcRenderer.on("notice", (event, note) => listener(note)),
  onClear: (listener) => ipcRenderer.on("clear", () => listener()),
  resize: (height) => ipcRenderer.send("notice-resize", Number(height) || 0),
  open: (id) => ipcRenderer.send("notice-open", String(id || "")),
  /** The cards' rectangles in the window's own coordinates; the main process decides what the pointer is over. */
  bounds: (rects) => ipcRenderer.send("notice-bounds", Array.isArray(rects) ? rects : []),
});
