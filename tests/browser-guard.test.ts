import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { browserAddress, metadataAddress, privateAddress, pageNavigationRefused, openLanded, openLoadFailed, historyStepRefused, historyStepOutcome } = require("../desktop/browser-guard.js") as {
  browserAddress: (value: unknown) => string | null;
  metadataAddress: (value: string) => boolean;
  privateAddress: (value: string) => boolean;
  pageNavigationRefused: (value: unknown, inFrame?: boolean) => boolean;
  openLanded: (after: string, title: string) => { ok: boolean; url?: string; title?: string; note?: string };
  openLoadFailed: (state: { error: unknown; aborted: boolean; held: boolean; before: string; after: string; title: string }) => { ok: boolean; url?: string; title?: string; note?: string };
  historyStepRefused: (target: unknown) => string | null;
  historyStepOutcome: (state: { before: string; after: string; held: number }) => { ok: boolean; url?: string; note?: string };
};

const PUBLIC_PAGE = "https://example.com/page";
const CLOUD_CREDENTIALS = "http://169.254.169.254/latest/meta-data/";

test("browser guard: an address the browser may load is http or https and nothing else", () => {
  assert.equal(browserAddress(" https://example.com/a "), "https://example.com/a");
  assert.equal(browserAddress("http://127.0.0.1:3000"), "http://127.0.0.1:3000/");
  for (const value of ["javascript:alert(1)", "file:///C:/Windows/win.ini", "data:text/html,x", "about:blank", "ftp://example.com/", "example.com", "", "   ", 42, null, undefined]) {
    assert.equal(browserAddress(value), null, String(value));
  }
});

/** Addresses a page must never lead the browser to, whatever spelling they take. */
const HELD = [
  "http://localhost/", "http://localhost:3000/", "http://dev.localhost:5173/", "http://printer.local/",
  "http://127.0.0.1/", "http://127.8.8.8:11434/api/tags", "http://[::1]:8080/", "http://[::ffff:127.0.0.1]/",
  "http://[::ffff:0:127.0.0.1]/", "http://[2002:7f00:1::]/", "http://[2002:a9fe:a9fe::]/",
  "http://10.0.0.5/", "http://172.16.3.4/", "http://172.31.255.1/", "http://192.168.0.1/router",
  "http://0.0.0.0/", "http://100.64.1.2/", "http://198.18.0.1/", "http://224.0.0.1/",
  "http://[fe80::1]/", "http://[fd12::1]/", "http://[64:ff9b::7f00:1]/",
  CLOUD_CREDENTIALS, "http://169.254.0.1/", "http://metadata.google.internal/computeMetadata/v1/", "http://metadata.goog/",
  "http://[fd00:ec2::254]/",
  // The same addresses as the address parser reads them in other spellings: shortened, hexadecimal,
  // octal, percent-encoded, with every trailing dot, and with something that looks like the host
  // in front of the real one.
  "http://127.1/", "http://0x7f.1/", "http://0177.0.0.1/", "http://0/", "http://%31%32%37.0.0.1/",
  "http://127.0.0.1../", "http://localhost../", "http://169.254.169.254../", "http://LOCALHOST./",
  "http://evil.com@127.0.0.1/", "http://user:pass@10.0.0.1:8080/",
  // The IPv4 address behind NAT64's well-known prefix, and the whole local-use block, where a
  // network may translate through a longer prefix and the address cannot be found.
  "http://[64:ff9b::a9fe:a9fe]/", "http://[64:ff9b:1:7f00:0:100::]/", "http://[64:ff9b:1:1234:7f:0:100:0]/",
  "http://[64:ff9b:1:808:0:808:7f00:1]/", "http://[64:ff9b:1:808:8:800::]/",
];

/** Addresses any page may go to. */
const OPEN = [
  "https://other.example.org/path?q=1", "http://8.8.8.8/", "http://[2606:4700::1111]/", "http://[::ffff:8.8.8.8]/",
  "http://[::ffff:0:8.8.8.8]/", "http://[2002:808:808::]/", "http://172.32.0.1/", "http://172.15.0.1/", "http://192.169.0.1/",
  "http://100.63.0.1/", "http://100.128.0.1/", "http://198.17.0.1/", "http://198.20.0.1/",
  // What only looks like this machine: in the user information, in the path, or in the query.
  "http://127.0.0.1@example.com/", "http://example.com/@127.0.0.1/", "http://example.com/?next=http://169.254.169.254/",
  // A public IPv4 address behind NAT64's well-known prefix, and an address beside these blocks
  // that is in neither of them.
  "http://[64:ff9b::808:808]/", "http://[64:ff9b:2::1]/",
];

test("browser guard: the page's own navigation never leads to this machine, its network or a cloud instance's credentials", () => {
  // The model can click and type on whatever page is open, and a page can redirect by itself.
  for (const target of HELD) {
    assert.equal(pageNavigationRefused(target), true, `-> ${target}`);
  }
  for (const target of OPEN) {
    assert.equal(pageNavigationRefused(target), false, `-> ${target}`);
  }
  for (const target of ["javascript:alert(1)", "file:///C:/Windows/win.ini", "data:text/html,x", "about:blank", "", "not an address"]) {
    assert.equal(pageNavigationRefused(target), true, `-> ${target}`);
  }
});

test("browser guard: the rule takes the target and nothing else, so a page on this machine is held like any other", () => {
  // The rule is one function of the target. Where a navigation comes from is not read on purpose:
  // on a navigation sent from outside (the model's open, the address bar, back) a frame still
  // reports the page shown before it until the navigation commits, so "a page already on this
  // machine" cannot be told from a public page that redirects into the machine. A development page
  // the person opened therefore shows, and cannot follow its own links.
  assert.equal(pageNavigationRefused(PUBLIC_PAGE), false);
  assert.equal(pageNavigationRefused("http://127.0.0.1:3000/second"), true);
  assert.equal(pageNavigationRefused("http://127.0.0.1:3000/second", false), true);
  // The second argument only says whether a frame of the page is moving; it is false for the page.
  assert.equal(pageNavigationRefused("data:text/html,x"), true);
});

test("browser guard: a frame of the page may load what has no address on any network; the page itself may not", () => {
  // Sites build frames in place from these. Held, every such frame stayed blank (measured
  // 2026-12-12).
  for (const value of ["about:blank", "about:srcdoc", "data:text/html,%3Cp%3Ex", "blob:https://example.com/639ad09c", "javascript:void(0)"]) {
    assert.equal(pageNavigationRefused(value, true), false, value);
    assert.equal(pageNavigationRefused(value), true, `${value}, for the page itself`);
  }
  // A frame is held to the rest of the rule all the same.
  for (const value of ["http://127.0.0.1:3000/", "http://192.168.1.7/lan", CLOUD_CREDENTIALS, "http://metadata.goog/", "file:///C:/Windows/win.ini", "view-source:http://example.com/"]) {
    assert.equal(pageNavigationRefused(value, true), true, value);
  }
});

test("browser guard: what counts as this machine and the network around it", () => {
  for (const value of [
    "http://localhost/", "http://LOCALHOST./", "http://a.localhost/", "http://mdns.local/",
    "http://127.0.0.1/", "http://10.0.0.1/", "http://172.16.0.1/", "http://172.31.0.1/", "http://192.168.0.1/",
    "http://0.1.2.3/", "http://224.0.0.1/", "http://100.64.0.1/", "http://100.127.0.1/", "http://198.18.0.1/", "http://198.19.0.1/",
    "http://192.0.0.1/", "http://192.0.2.1/", "http://198.51.100.1/", "http://203.0.113.1/",
    "http://[::]/", "http://[::1]/", "http://[fe80::1]/", "http://[fec0::1]/", "http://[fc00::1]/", "http://[fdff::1]/",
    "http://[ff02::1]/", "http://[64:ff9b::a00:1]/", "http://[64:ff9b:1::a00:1]/", "http://[64:ff9b:1:a00:1:a00::]/", "http://[2001:db8::1]/",
    "http://[::ffff:192.168.0.1]/", "http://[::FFFF:10.0.0.1]/",
    // The IPv4 address in other IPv6 forms: translated, 6to4, and behind a NAT64 prefix.
    "http://[::ffff:0:192.168.0.1]/", "http://[::FFFF:0:10.0.0.1]/", "http://[::ffff:0:0.0.0.0]/",
    "http://[2002:c0a8:101::]/", "http://[2002:a9fe:a9fe::]/", "http://[2002::]/",
    "http://[64:ff9b::7f00:1]/", "http://[64:ff9b:1:7f00:0:100::]/", "http://[64:ff9b::]/", "http://[64:ff9b:1:808:8:800::]/",
    "not an address",
  ]) {
    assert.equal(privateAddress(value), true, value);
  }
  for (const value of [
    "http://example.com/", "http://8.8.8.8/", "http://172.15.0.1/", "http://172.32.0.1/", "http://192.169.0.1/",
    "http://100.63.0.1/", "http://100.128.0.1/", "http://198.17.0.1/", "http://198.20.0.1/", "http://1.1.1.1/",
    "http://192.0.1.1/", "http://198.51.101.1/", "http://203.0.114.1/", "http://223.255.255.255/",
    "http://[2001:4860:4860::8888]/", "http://[::ffff:8.8.8.8]/", "http://[::ffff:0:8.8.8.8]/", "http://[2002:808:808::]/",
    // A public IPv4 address behind NAT64's well-known prefix is that public address: holding the
    // whole prefix would refuse every name on a network that reaches IPv4 through it.
    "http://[64:ff9b::808:808]/", "http://[64:ff9b:2::1]/",
    "http://localhost.example.com/", "http://notlocalhost/",
  ]) {
    assert.equal(privateAddress(value), false, value);
  }
});

test("browser guard: a cloud instance's credentials are told apart from any other private address", () => {
  for (const value of [CLOUD_CREDENTIALS, "http://169.254.0.1/", "http://169.254.255.254/", "http://metadata.google.internal/", "http://METADATA.GOOG/", "http://[fd00:ec2::254]/",
    "http://100.100.100.200/", "http://[::ffff:169.254.169.254]/", "http://[::ffff:0:169.254.169.254]/", "http://[2002:a9fe:a9fe::]/", "http://[64:ff9b::a9fe:a9fe]/",
    "http://[64:ff9b:1:a9fe:0:a9fe::]/", "http://[64:ff9b::6464:64c8]/"]) {
    assert.equal(metadataAddress(value), true, value);
  }
  for (const value of ["http://127.0.0.1/", "http://169.253.0.1/", "http://169.255.0.1/", "http://168.254.0.1/", "http://100.100.100.201/", "http://metadatax.google.internal/", "http://notmetadata.google.internal/", "http://8.8.8.8/",
    "http://[::ffff:0:127.0.0.1]/", "http://[2002:7f00:1::]/", "http://[::ffff:169.253.0.2]/", "http://[64:ff9b::808:808]/"]) {
    assert.equal(metadataAddress(value), false, value);
  }
  // Anything under `metadata.` is held before a name is resolved: a private DNS zone could point
  // such a name at a metadata endpoint.
  for (const value of ["http://metadata.example.org/", "http://metadata.google.internal.example.com/"]) {
    assert.equal(metadataAddress(value), true, value);
  }
  // Both answers agree with the one rule the model's own open is held to.
  assert.equal(privateAddress(CLOUD_CREDENTIALS), true);
});

test("browser guard: what open answers when its load did not finish", () => {
  const shown = "https://example.com/";
  const heldNote = "the page leads on to an address the built-in browser does not go to, so it was not opened";
  // A redirect the rule held ends the load with the same error as a failed one and leaves the page
  // where it was (measured 2026-12-12): the model is told why, not given an error code.
  assert.deepEqual(
    openLoadFailed({ error: "ERR_FAILED (-2) loading 'https://example.org/'", aborted: false, held: true, before: shown, after: shown, title: "Example Domain" }),
    { ok: false, note: heldNote },
  );
  // A load that failed.
  const failed = openLoadFailed({ error: "ERR_NAME_NOT_RESOLVED (-105) loading 'https://example.org/'", aborted: false, held: false, before: shown, after: shown, title: "Example Domain" });
  assert.equal(failed.ok, false);
  assert.match(String(failed.note), /^the page could not be opened: ERR_NAME_NOT_RESOLVED/);
  // The page replaced the navigation it was opened with and has already moved: where it stands is
  // the answer, whatever else was held on the way.
  assert.deepEqual(
    openLoadFailed({ error: "ERR_ABORTED (-3) loading 'https://example.org/'", aborted: true, held: true, before: shown, after: "https://example.org/welcome", title: "Welcome" }),
    { ok: true, url: "https://example.org/welcome", title: "Welcome" },
  );
  // An abort that left the page where it was is not a move.
  for (const before of [shown, "about:blank"]) {
    const still = openLoadFailed({ error: "ERR_ABORTED (-3) loading 'https://example.org/'", aborted: true, held: false, before, after: before, title: "" });
    assert.equal(still.ok, false, `from ${before}`);
  }
  // Whether a load was aborted is the error's own word: its message carries a URL the model chose,
  // and one that happens to contain the abort code must not turn a failure into a move.
  const framed = openLoadFailed({ error: "ERR_FAILED (-2) loading 'https://example.org/ERR_ABORTED/-3'", aborted: false, held: false, before: shown, after: "https://example.org/ERR_ABORTED/-3", title: "x" });
  assert.equal(framed.ok, false);
});

test("browser guard: where the page stands after a load or a history step is read against the rule once more", () => {
  const landed = "the page moved on to this machine or the network around it, where the built-in browser does not go; it was stopped";
  // The page replaced what it was opened with, or what a step went to, and stands on this machine.
  assert.deepEqual(openLanded("http://127.0.0.1:8080/admin", "Router"), { ok: false, note: landed });
  assert.deepEqual(openLanded("http://192.168.1.1/", ""), { ok: false, note: landed });
  assert.deepEqual(openLanded("https://example.org/welcome", "Welcome"), { ok: true, url: "https://example.org/welcome", title: "Welcome" });
  // The same through the failed-load path: a move that ends where the rule refuses is not an answer.
  const movedInto = openLoadFailed({ error: "ERR_ABORTED (-3)", aborted: true, held: false, before: "https://example.com/", after: "http://10.0.0.5/", title: "Intranet" });
  assert.equal(movedInto.ok, false);
  assert.equal(movedInto.note, landed);
});

test("browser guard: a step through history is decided by the page it would show, before it is taken", () => {
  const local = "that page is on this machine or the network around it, where the built-in browser's history does not go";
  assert.equal(historyStepRefused("https://example.com/page"), null);
  assert.equal(historyStepRefused("https://8.8.8.8/"), null);
  for (const target of ["http://127.0.0.1:3000/", "http://localhost:5173/", "http://192.168.1.7/lan", CLOUD_CREDENTIALS, "http://metadata.goog/", "http://127.0.0.1../", "file:///C:/Windows/win.ini", "javascript:alert(1)"]) {
    assert.equal(historyStepRefused(target), local, String(target));
  }
  // An entry that cannot be read is refused, not stepped through.
  const unreadable = "the page that step would show has no address that can be read, so the built-in browser's history does not go there";
  for (const target of [undefined, null, "", 42, {}]) assert.equal(historyStepRefused(target), unreadable, String(target));
  // The blank page the browser starts on has no address either, and is not this machine.
  assert.match(String(historyStepRefused("about:blank")), /blank page the browser starts on/);
});

test("browser guard: what a history step answers once it was taken", () => {
  const shown = "https://example.com/";
  // A step that landed elsewhere.
  assert.deepEqual(historyStepOutcome({ before: shown, after: "https://example.org/", held: 0 }), { ok: true, url: "https://example.org/" });
  // A step onto a page that now answers with a redirect into the machine: the rule holds the
  // redirect on the way and the page does not move at all (measured 2026-12-12). That is a
  // refusal, not a step that happened to land where it started.
  const held = historyStepOutcome({ before: shown, after: shown, held: 1 });
  assert.equal(held.ok, false);
  assert.match(String(held.note), /leads on to this machine/);
  // The same page before and after, and nothing held: a step between two entries of one address,
  // or a page that has not landed yet. It is reported as it stands.
  assert.deepEqual(historyStepOutcome({ before: shown, after: shown, held: 0 }), { ok: true, url: shown });
  // A step that landed where the rule refuses.
  const into = historyStepOutcome({ before: shown, after: "http://127.0.0.1:8080/", held: 1 });
  assert.equal(into.ok, false);
  assert.match(String(into.note), /moved on to this machine/);
});
