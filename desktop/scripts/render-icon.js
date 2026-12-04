// Renders build/icon.png from the Nexon mark. Run: npx electron scripts/render-icon.js
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
<defs>
<linearGradient id="ink" gradientUnits="userSpaceOnUse" x1="110" y1="420" x2="410" y2="80">
<stop offset="0" stop-color="#FFC42E"/><stop offset="0.3" stop-color="#FF8A2A"/>
<stop offset="0.56" stop-color="#FF4A4A"/><stop offset="0.78" stop-color="#D43DD0"/>
<stop offset="1" stop-color="#7A4DFF"/>
</linearGradient>
</defs>
<rect width="512" height="512" rx="116" fill="#0f0f11"/>
<path d="M 128 400 C 122 330 122 190 128 112 C 210 220 330 330 392 400 C 398 330 398 190 392 112"
 fill="none" stroke="url(#ink)" stroke-width="64" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 512, height: 512, show: false, transparent: true,
    webPreferences: { offscreen: true },
  });
  await win.loadURL("data:text/html," + encodeURIComponent(
    `<body style="margin:0;background:transparent">${svg}</body>`));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const image = await win.webContents.capturePage();
  const target = path.join(__dirname, "..", "build", "icon.png");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, image.toPNG());
  app.quit();
});
