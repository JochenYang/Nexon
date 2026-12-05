// Renders build/icon.png from build/nexon-app-icon.svg, the one source of the app icon: the window's
// icon, the notification's, and the file the packager turns into the executable's and the shortcut's.
// Run from desktop/: npx electron scripts/render-icon.js
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const SOURCE = path.join(__dirname, "..", "build", "nexon-app-icon.svg");
const SIZE = 512;

// The same picture on every machine, whatever the display's scaling: one CSS pixel is one texel.
app.commandLine.appendSwitch("force-device-scale-factor", "1");

app.whenReady().then(async () => {
  const svg = fs.readFileSync(SOURCE, "utf8");
  // An <img> keeps the SVG's own viewBox: the mark lands exactly where the file draws it, and a
  // title or role inside the file never becomes page content.
  const page = `<body style="margin:0;background:transparent">`
    + `<img width="${SIZE}" height="${SIZE}" src="data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}">`
    + `</body>`;
  const win = new BrowserWindow({
    width: SIZE, height: SIZE, show: false, transparent: true,
    webPreferences: { offscreen: true },
  });
  await win.loadURL("data:text/html," + encodeURIComponent(page));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const image = await win.webContents.capturePage();
  const target = path.join(__dirname, "..", "build", "icon.png");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, image.toPNG());
  app.quit();
});
