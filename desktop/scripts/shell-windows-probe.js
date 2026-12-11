// Repeatable checks for the approval, quick and file windows (see `desktop/app-main.js` and
// `desktop/preload.js`). Pure Node: nothing here starts Electron or a window.
//
// The window-level behaviour — a modal prompt above the main window, a global shortcut bringing the
// launcher up, and a `<script>` in a file window staying text — is walked through in a real app, as
// the plan's test plan asks. What can be checked without a display is checked here: the channels the
// two files agree on, the window options and cleanup in the source, and the injection technique.
//
//   node desktop/scripts/shell-windows-probe.js
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const desktop = path.join(__dirname, "..");
const main = fs.readFileSync(path.join(desktop, "app-main.js"), "utf8");
const preload = fs.readFileSync(path.join(desktop, "preload.js"), "utf8");
let failures = 0;

function check(label, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  [${detail}]` : ""}`);
  if (!ok) failures += 1;
}

function between(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  return from >= 0 && to > from ? source.slice(from, to) : "";
}

// --- the bridge and its handlers agree on every channel -------------------------------------------
const channels = [
  ["openApprovalWindow", "open-approval-window"],
  ["approvalPayload", "approval-payload"],
  ["quickWindow", "quick-window"],
  ["quickTarget", "quick-target"],
  ["hideWindow", "hide-window"],
  ["openFileWindow", "open-file-window"],
];
for (const [bridge, channel] of channels) {
  const expose = new RegExp(`${bridge}\\s*:\\s*\\([^)]*\\)\\s*=>\\s*ipcRenderer\\.invoke\\("${channel}"`);
  check(`preload exposes ${bridge} over invoke`, expose.test(preload), channel);
  check(`the shell handles ${channel}`, main.includes(`ipcMain.handle("${channel}"`), channel);
}
check("the approval window reads its payload through approval-payload",
  between(main, 'ipcMain.handle("approval-payload"', 'ipcMain.handle("quick-window"')
    .includes("return approvalData"));
check("only the approval window gets the payload",
  between(main, 'ipcMain.handle("approval-payload"', 'ipcMain.handle("quick-window"')
    .includes("event.sender !== approvalWin.webContents"));

// --- the query carries the window kind, never the hash -------------------------------------------
const urlRegion = between(main, "function windowURL(kind)", "function signInForChildren(url)");
check("window kind travels in a query parameter", urlRegion.includes('url.searchParams.set("window", kind)'));
check("the session hash is cleared from a child address", urlRegion.includes('url.hash = ""'));
check("the token is dropped so the redirect keeps the query", urlRegion.includes('url.search = ""')
  && !urlRegion.includes('searchParams.get("token")'));
const signIn = between(main, "async function signInForChildren(url)", "function childWebPreferences()");
check("a child window writes the sign-in cookie before loading",
  main.includes("signInForChildren(url)") && signIn.includes('cookies.set(')
    && signIn.includes('name: "nexon"') && signIn.includes("httpOnly: true"));
check("the approval window asks for window=approval", main.includes('windowURL("approval")'));
check("the quick window asks for window=quick", main.includes('windowURL("quick")'));

// --- approval window: modal, hidden until ready, titled by the app --------------------------------
const approval = between(main, "function showApprovalWindow(payload)", "function showQuickWindow()");
check("the approval window is a modal child of the main window",
  approval.includes("parent: win") && approval.includes("modal: true"), "parent + modal");
check("it stays hidden until ready to show", approval.includes("show: false")
  && approval.includes('once("ready-to-show"'));
check("it uses the application's own title", approval.includes('title: "Nexon"'), "Nexon");
check("it gets the isolated preload", approval.includes("webPreferences: childWebPreferences()"));
check("it is centred over the main window",
  approval.includes("parent.x + (parent.width - width) / 2")
    && approval.includes("parent.y + (parent.height - height) / 2"));
check("a second request updates and refocuses the open window",
  approval.includes("webContents.reload()") && approval.includes("approvalWin.focus()"));
check("its payload is shape-checked before it is stored",
  approval.includes("normalizeApproval(payload)") && main.includes("if (!approvalId || !sessionId) return null"));
check("a malformed payload opens no window", approval.includes("if (!data || !win) return { ok: false }"));
check("it closes with its window and drops the payload",
  approval.includes("approvalWin.on(\"closed\"") && approval.includes("approvalData = null"));
check("main-window focus closes a prompt that is still open",
  between(main, 'win.on("focus"', "guardNavigation(win.webContents)")
    .includes("approvalWin.close()"));

// --- quick window: always on top, borderless, focused input --------------------------------------
const quick = between(main, "function showQuickWindow()", "const QUICK_SHORTCUTS");
const reveal = between(main, "function revealQuickWindow()", "function showQuickWindow()");
check("the quick window is always on top and has no frame",
  quick.includes("alwaysOnTop: true") && quick.includes("frame: false"));
check("it is small and shows only when ready",
  quick.includes("show: false") && quick.includes('once("ready-to-show"'));
check("it is centred on the main window's display", quick.includes("getDisplayMatching(win.getBounds())"));
check("reopening raises the same window instead of building one",
  quick.includes("revealQuickWindow()") && main.includes("if (quickWin && !quickWin.isDestroyed())"));
check("the caret goes back into the quick field",
  reveal.includes("executeJavaScript(QUICK_FIELD)") && main.includes("quick-field"));
check("the field is found even if its test id changes", main.includes("'textarea, input'"));
check("it is hidden rather than destroyed", between(main, 'ipcMain.handle("hide-window"', 'ipcMain.handle("open-file-window"')
  .includes("quickWin.hide()"));
check("hiding a modal prompt closes it instead",
  between(main, 'ipcMain.handle("hide-window"', 'ipcMain.handle("open-file-window"')
    .includes("approvalWin.close()"));
check("a prompt can close itself after it was answered",
  between(main, 'ipcMain.handle("window-close"', 'ipcMain.handle("window-is-maximized"')
    .includes("approvalWin.close()"));
check("closing a child does not close the main window",
  between(main, 'ipcMain.handle("window-close"', 'ipcMain.handle("window-is-maximized"')
    .includes("if (trusted(event)) win?.close();"));

// --- global shortcut -----------------------------------------------------------------------------
const shortcuts = between(main, "const QUICK_SHORTCUTS", "function registerQuickShortcut()");
check("the first candidate is the one the plan suggested", shortcuts.includes('"CommandOrControl+Shift+Space"'),
  "CommandOrControl+Shift+Space");
check("candidates avoid the menu and page accelerators",
  !/"CmdOrCtrl\+(N|O|K|F|G|B|,|Shift\+G)"/.test(shortcuts) && !/"Alt\+[1-9]"/.test(shortcuts));
check("registration falls back when an accelerator is taken",
  shortcuts.includes("CommandOrControl+") && main.includes("for (const accelerator of QUICK_SHORTCUTS)"));
check("a taken accelerator is reported", main.includes("no global shortcut for the quick window is available"));
check("the chosen shortcut is named in the log", main.includes("quick window shortcut: ${quickShortcut}"));
check("registration happens once the app is ready",
  main.indexOf("registerQuickShortcut();") > main.indexOf("app.whenReady()")
    && main.indexOf("registerQuickShortcut();") < main.indexOf("await launchWithRecovery()"));
check("quitting unregisters the shortcut", between(main, 'app.on("will-quit"', "app.whenReady()")
  .includes("globalShortcut.unregisterAll()"));
check("quitting destroys the child windows", between(main, 'app.on("will-quit"', "app.whenReady()")
  .includes("child.destroy()"));
check("closing the main window closes the children too",
  between(main, 'win.on("closed"', 'ipcMain.handle("pick-folder"').includes("child.destroy()"));

// --- quick target reads the main window's session hash ------------------------------------------
const target = between(main, 'ipcMain.handle("quick-target"', 'ipcMain.handle("hide-window"');
check("the target is the main window's hash", target.includes("new URL(win.webContents.getURL()).hash"));
check("the leading # is not part of the id", target.includes("hash.slice(1)") && target.includes("|| null"));
check("an empty or missing hash is null", target.includes("sessionId: null"));

// --- file window: a policy that forbids everything, text injected as text ------------------------
check("the policy is exactly default-src 'none'", main.includes('const FILE_POLICY = "default-src \'none\'"'),
  "default-src 'none'");
check("the policy is sent as a response header",
  /["']Content-Security-Policy["']\s*:\s*FILE_POLICY/.test(main));
check("the file view has a scheme of its own",
  main.includes("protocol.registerSchemesAsPrivileged")
    && main.includes("scheme: FILE_SCHEME") && main.includes("standard: true") && main.includes("secure: true"));
check("the scheme is answered by this process", main.includes("protocol.handle(FILE_SCHEME"));
check("an unknown view id is a 404", main.includes('return new Response("Not found"'));
check("the served document never changes with the payload",
  main.includes("const FILE_VIEW_HTML =") && !between(main, "const FILE_VIEW_HTML", "function viewSession()")
    .includes("${"));
const served = between(main, "const FILE_VIEW_HTML", "function viewSession()");
check("the served document has no script", !/<script/i.test(served), "static html");
check("the served document has no inline handler", !/\son[a-z]+\s*=/i.test(served));
check("the scheme is declared before the app is ready",
  main.indexOf("protocol.registerSchemesAsPrivileged(") < main.indexOf("app.whenReady()"));

const file = between(main, "function openFileWindow(payload)", "function createWindow(url)");
check("the file window has no node access", file.includes("nodeIntegration: false"));
check("it keeps context isolation and the sandbox", file.includes("contextIsolation: true") && file.includes("sandbox: true"));
check("it uses the file policy's own session", file.includes("session: viewSession()"));
check("its payload is text, never markup", file.includes('typeof payload?.text === "string"'));
check("too-large text is refused, not truncated", file.includes("too-large") && file.includes("FILE_TEXT_LIMIT"));
check("the text reaches textContent", file.includes("node.textContent = "));
check("the text is re-applied after a reload", file.includes('on("did-finish-load"')
  && file.includes("executeJavaScript(injection)"));
check("the text is embedded as a string literal", file.includes("JSON.stringify(text)"));
check("no HTML sink is used in the file window", !/innerHTML|insertAdjacentHTML|document\.write/.test(file));
check("the window title comes from the caller", file.includes("show: false, title,"));
check("the page may not rename the window", file.includes('on("page-title-updated"')
  && file.includes("event.preventDefault()"));
check("navigation and popups are denied", file.includes("setWindowOpenHandler") && file.includes("will-navigate"));
check("the child windows share the main window's navigation guard",
  approval.includes("guardNavigation(") && quick.includes("guardNavigation("));
check("a closed file window drops its page", file.includes("filePages.delete(id)") && file.includes("fileWindows.delete(window)"));

// --- the injection technique, run for real in a VM -----------------------------------------------
// Same shape the shell builds: the value is a JSON string literal, never markup or code.
function injectionFor(text) {
  return "(() => { const node = document.getElementById(\"nexon-file-content\");"
    + " if (!node) return false; node.textContent = " + JSON.stringify(text) + "; return true; })()";
}
check("the shell builds the same injection shape",
  file.includes('const injection = "(() => { const node = document.getElementById(\\"nexon-file-content\\");"'));
check("the shell returns whether a node was found", file.includes("if (!node) return false;"));

const samples = [
  "<script>globalThis.pwned = true</script>",
  "</pre><script>alert(1)</script>",
  "</script><img src=x onerror=globalThis.pwned=true>",
  '"); globalThis.pwned = true; ("',
  "line one\nline two\t\"quoted\" \\ backslash",
  "]]></script>${globalThis.pwned = true}`",
];
for (const sample of samples) {
  let received = null;
  const context = vm.createContext({
    document: { getElementById: () => ({
      set textContent(value) { received = value; },
      get textContent() { return received; },
    }) },
  });
  let ran = false;
  try {
    const returned = vm.runInContext(injectionFor(sample), context);
    ran = returned === true;
  } catch {
    ran = false;
  }
  check(`a hostile sample stays text: ${JSON.stringify(sample.slice(0, 28))}`,
    ran && received === sample && context.pwned === undefined,
    ran ? "" : "injection did not run");
}

check("the shell caps the file title", file.includes("payload.title.slice(0, 300)"));
check("a file window is not opened for a non-string payload", file.includes('if (text === null) return { ok: false, error: "invalid" }'));

// --- the protocol callback, run for real ----------------------------------------------------------
// The header is checked on a real Response object built by the shell's own callback, not only as
// text in the file. Brace matching is enough here: the callback's strings hold no braces.
function callbackSource(source, marker) {
  const at = source.indexOf(marker);
  if (at < 0) return "";
  const open = source.indexOf("{", at + marker.length);
  if (open < 0) return "";
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    else if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(at + marker.length, index + 1).trim();
    }
  }
  return "";
}

(async () => {
  const handlerSource = callbackSource(main, "fileSession.protocol.handle(FILE_SCHEME, ");
  check("the protocol callback can be read from the shell", handlerSource.startsWith("(request) => {"),
    handlerSource.slice(0, 24));
  const pages = new Map([["0badf00d",
    "<!doctype html><html><body><pre id=\"nexon-file-content\"></pre></body></html>"]]);
  const handler = handlerSource
    ? new Function("Response", "FILE_POLICY", "filePages", `return ${handlerSource}`)(
      Response, "default-src 'none'", pages)
    : null;
  if (!handler) {
    check("the protocol callback ran", false, "callback not found");
  } else {
    const hit = await handler({ url: "nexon-file://0badf00d/" });
    check("a served page answers 200", hit.status === 200, String(hit.status));
    check("the page carries default-src 'none' as a header",
      hit.headers.get("Content-Security-Policy") === "default-src 'none'",
      String(hit.headers.get("Content-Security-Policy")));
    check("the page is html with no sniffing and no cache",
      hit.headers.get("Content-Type") === "text/html; charset=utf-8"
        && hit.headers.get("Cache-Control") === "no-store"
        && hit.headers.get("X-Content-Type-Options") === "nosniff");
    check("the page has a text node to fill", (await hit.text()).includes('id="nexon-file-content"'));
    const miss = await handler({ url: "nexon-file://deadbeef/" });
    check("an unknown view id answers 404", miss.status === 404, String(miss.status));
    check("the 404 also carries the policy",
      miss.headers.get("Content-Security-Policy") === "default-src 'none'");
    const garbage = await handler({ url: "not a url" });
    check("a malformed address answers 404, not throws", garbage.status === 404, String(garbage.status));
  }
  console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error(`FAIL  the probe itself threw  [${error?.message ?? error}]`);
  process.exit(1);
});
