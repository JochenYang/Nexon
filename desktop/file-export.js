// Streams a download response straight to a file the person chose, so a large export never has
// to pass through the page or sit in main-process memory as one buffer.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");

async function writeResponseToFile(response, filePath) {
  if (!response || !response.ok) {
    const status = response ? response.status : "no response";
    const text = response ? await response.text().catch(() => "") : "";
    throw new Error("download failed (" + status + "): " + String(text).slice(0, 200));
  }
  // Write beside the target and only rename over it once the whole transfer succeeds: overwriting
  // an existing file must never truncate or delete the person's previous copy on a mid-stream error.
  const dir = path.dirname(filePath);
  const tempPath = path.join(dir, ".nexon-save-" + process.pid + "-" + crypto.randomBytes(6).toString("hex") + ".part");
  try {
    if (response.body) {
      const source = Readable.fromWeb(response.body);
      await pipeline(source, fs.createWriteStream(tempPath, { flags: "wx" }));
    } else {
      await fs.promises.writeFile(tempPath, "", { flag: "wx" });
    }
    await fs.promises.rename(tempPath, filePath);
  } catch (err) {
    await fs.promises.rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

module.exports = { writeResponseToFile };
