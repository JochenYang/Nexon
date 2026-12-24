// The colour a window paints before its page's first frame. The main window and the quick window
// exist before the service answers, so nothing inside the page can choose it: the saved theme does,
// and the system's mode only when the theme follows the system. Following the system unconditionally
// made a light theme flash dark at every start on a machine set to dark mode. The values mirror the
// `--background` tokens in `desktop/renderer/src/index.css`; the window-paint test keeps them equal.

const PRESET_BACKGROUNDS = {
  warm: { light: "#fbfaf5", dark: "#16181c" },
  frost: { light: "#f7f9fc", dark: "#0f151d" },
  moss: { light: "#f4f8f3", dark: "#101711" },
  dusk: { light: "#faf7fb", dark: "#15111c" },
};

/** The preset's own pair or the default paper pair: a settings file cannot invent a colour. */
function presetBackgrounds(preset) {
  return Object.prototype.hasOwnProperty.call(PRESET_BACKGROUNDS, preset)
    ? PRESET_BACKGROUNDS[preset]
    : PRESET_BACKGROUNDS.warm;
}

/**
 * `saved` is the settings file's contents and `systemDark` the OS mode. `light` and `dark` pick
 * themselves; `system`, a missing value and any other word follow the OS.
 */
function preStartBackground(saved, systemDark) {
  const theme = saved && typeof saved === "object" ? saved.web_theme : undefined;
  const dark = theme === "dark" ? true : theme === "light" ? false : Boolean(systemDark);
  return presetBackgrounds(saved && typeof saved === "object" ? saved.theme_preset : undefined)[dark ? "dark" : "light"];
}

module.exports = { PRESET_BACKGROUNDS, preStartBackground };
