import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BrowserTransportError,
  createBrowserSnapshot,
  interactivityFor,
  pageBlockedReasons,
  pageIsBlocked,
  parseBrowserDialog,
  readPageState,
  refsInvalidatedByNavigation,
  resolveRef,
  resolveRefAfterNavigation,
  type BrowserPageProbe,
  type BrowserSnapshot,
  type BrowserTransport,
  type BrowserTransportRequest,
} from "../src/browser-core.js";
import {
  BrowserWriteLedger,
  classifyWriteOutcome,
  isBrowserWriteAction,
  nextRetryDecision,
} from "../src/browser-write-ledger.js";
import { runBrowser } from "../src/tools/browser.js";

test("browser core: snapshot builds stable refs, resolves them, and never rebinds across navigation", () => {
  const first = createBrowserSnapshot({
    url: "https://example.com/login",
    revision: 1,
    controls: { inputs: ["Email", "Password"], clickables: ["Sign in"] },
  });
  assert.deepEqual(first.elements, [
    { ref: "e1", role: "input", name: "Email" },
    { ref: "e2", role: "input", name: "Password" },
    { ref: "e3", role: "clickable", name: "Sign in" },
  ]);
  assert.equal(resolveRef(first, "e2")?.name, "Password");
  assert.equal(resolveRef(first, " e3 ")?.role, "clickable");
  assert.equal(resolveRef(first, "e99"), null);

  // Re-reading the same page keeps the ref bound to the same element.
  const same = createBrowserSnapshot({
    url: "https://example.com/login",
    revision: 2,
    controls: { inputs: ["Email", "Password"], clickables: ["Sign in"] },
  });
  assert.equal(refsInvalidatedByNavigation(first, same), false);
  assert.deepEqual(resolveRefAfterNavigation(first, same, "e2"), { status: "valid", element: same.elements[1] });

  // The list was renumbered in place: the old ref rebinds only to the single matching element.
  const renumbered = createBrowserSnapshot({
    url: "https://example.com/login",
    revision: 3,
    controls: { inputs: ["Password"], clickables: ["Sign in"] },
  });
  const rebound = resolveRefAfterNavigation(first, renumbered, "e2");
  assert.equal(rebound.status, "rebound");
  assert.equal(rebound.status === "rebound" ? rebound.element.ref : "", "e1");
  assert.equal(resolveRefAfterNavigation(first, renumbered, "e3").status, "rebound");

  // Two candidates with the same role and label are ambiguous: stale rather than guessed.
  const ambiguous = createBrowserSnapshot({
    url: "https://example.com/login",
    revision: 4,
    controls: { clickables: ["Sign in", "Other", "Sign in"] },
  });
  const staleAmbiguous = resolveRefAfterNavigation(first, ambiguous, "e3");
  assert.equal(staleAmbiguous.status, "stale");
  assert.match(staleAmbiguous.status === "stale" ? staleAmbiguous.reason : "", /more than one/);

  // A navigation invalidates every old ref, even when the controls look identical.
  const navigated = createBrowserSnapshot({
    url: "https://example.com/next",
    revision: 4,
    controls: { inputs: ["Email", "Password"], clickables: ["Sign in"] },
  });
  assert.equal(refsInvalidatedByNavigation(first, navigated), true);
  const stale = resolveRefAfterNavigation(first, navigated, "e1");
  assert.equal(stale.status, "stale");
  assert.match(stale.status === "stale" ? stale.reason : "", /navigated/);

  // A backend document id wins over the URL (an in-page route stays the same document).
  const spa = createBrowserSnapshot({
    documentId: "doc-7",
    url: "https://example.com/app#one",
    revision: 5,
    controls: { clickables: ["Next"] },
  });
  const spaNext = createBrowserSnapshot({
    documentId: "doc-7",
    url: "https://example.com/app#two",
    revision: 6,
    controls: { clickables: ["Next"] },
  });
  assert.equal(refsInvalidatedByNavigation(spa, spaNext), false);

  // Without any page identity the old refs cannot be proven valid.
  const anonymous = createBrowserSnapshot({ controls: { clickables: ["Next"] } });
  const anonymousNext = createBrowserSnapshot({ revision: 2, controls: { clickables: ["Next"] } });
  assert.equal(refsInvalidatedByNavigation(anonymous, anonymousNext), true);

  // Controls are bounded like the rendered list.
  const many = createBrowserSnapshot({
    url: "https://example.com/many",
    controls: {
      inputs: Array.from({ length: 14 }, (_, index) => `Input ${index}`),
      clickables: Array.from({ length: 30 }, (_, index) => `Button ${index}`),
    },
  });
  assert.equal(many.elements.filter((element) => element.role === "input").length, 12);
  assert.equal(many.elements.filter((element) => element.role === "clickable").length, 24);
});

test("browser write ledger: classifies certain and uncertain writes and decides retries", () => {
  const notSent = classifyWriteOutcome({ sent: false });
  assert.deepEqual({ outcome: notSent.outcome, certainty: notSent.certainty, retryable: notSent.retryable },
    { outcome: "not-sent", certainty: "certain", retryable: true });

  const succeeded = classifyWriteOutcome({ sent: true, ok: true, phase: "committed", uncertain: false });
  assert.deepEqual({ outcome: succeeded.outcome, certainty: succeeded.certainty, retryable: succeeded.retryable },
    { outcome: "succeeded", certainty: "certain", retryable: false });

  const refused = classifyWriteOutcome({ sent: true, ok: false, phase: "not-started", uncertain: false, note: "nothing clickable says that" });
  assert.deepEqual({ outcome: refused.outcome, certainty: refused.certainty, retryable: refused.retryable },
    { outcome: "refused", certainty: "certain", retryable: true });

  // The backend must say so explicitly: missing fields and ambiguous ok:false answers are uncertain,
  // never inferred from the wording of the note.
  for (const input of [
    { sent: true, ok: true },
    { sent: true, ok: false, note: "nothing clickable says that" },
    { sent: true, ok: false, uncertain: true, note: "nothing clickable says that" },
    { sent: true, ok: true, phase: "sent", uncertain: false },
    { sent: true, ok: false, phase: "sent", uncertain: false },
  ]) {
    const lost = classifyWriteOutcome(input);
    assert.equal(lost.outcome, "uncertain", JSON.stringify(input));
    assert.equal(lost.certainty, "uncertain", JSON.stringify(input));
    assert.equal(lost.retryable, false, JSON.stringify(input));
  }
  // A definite refusal carrying an alarming word stays certain: no English-note regex decides it.
  const definiteRefusal = classifyWriteOutcome({
    sent: true, ok: false, phase: "not-started", uncertain: false,
    note: "the browser extension did not answer in time",
  });
  assert.equal(definiteRefusal.outcome, "refused");
  assert.equal(definiteRefusal.retryable, true);

  for (const failure of ["timeout", "network", "aborted", "response-lost", "unknown"] as const) {
    const uncertain = classifyWriteOutcome({ sent: true, failure });
    assert.equal(uncertain.outcome, "uncertain", failure);
    assert.equal(uncertain.certainty, "uncertain", failure);
    assert.equal(uncertain.retryable, false, failure);
    assert.match(uncertain.reason ?? "", /may have happened/, failure);
  }

  // Sent with neither an answer nor a failure reason is still unknown, not a refusal.
  const noAnswer = classifyWriteOutcome({ sent: true });
  assert.equal(noAnswer.outcome, "uncertain");
  assert.equal(noAnswer.retryable, false);

  assert.equal(isBrowserWriteAction("click"), true);
  assert.equal(isBrowserWriteAction("type"), true);
  assert.equal(isBrowserWriteAction("press"), true);
  assert.equal(isBrowserWriteAction("swipe"), true);
  assert.equal(isBrowserWriteAction("stop"), true);
  assert.equal(isBrowserWriteAction("read"), false);
  assert.equal(isBrowserWriteAction("scroll"), false);

  // A swipe interrupted after its touch started is uncertain, not a safe refusal.
  const interrupted = classifyWriteOutcome({
    sent: true,
    ok: false,
    phase: "sent",
    uncertain: true,
    note: "the touch gesture was interrupted after it started; the page may have changed - check with read or screenshot before retrying",
  });
  assert.equal(interrupted.outcome, "uncertain");
  assert.equal(interrupted.retryable, false);

  assert.equal(nextRetryDecision(undefined).decision, "retry");
  assert.equal(nextRetryDecision({ key: "k", action: "click", outcome: "refused", attempts: 1, at: 1 }).decision, "retry");
  assert.equal(nextRetryDecision({ key: "k", action: "click", outcome: "not-sent", attempts: 1, at: 1 }).decision, "retry");
  assert.equal(nextRetryDecision({ key: "k", action: "click", outcome: "succeeded", attempts: 1, at: 1 }).decision, "retry");
  const block = nextRetryDecision({
    key: "k", action: "click", outcome: "uncertain", attempts: 1, at: 1, reason: "timed out",
  });
  assert.equal(block.decision, "do-not-retry");
  assert.match(block.reason, /may already have happened/);

  const uncertain = classifyWriteOutcome({ sent: true, failure: "timeout" });
  // The ledger is bounded, keeps attempt counts, and can be reset.
  const ledger = new BrowserWriteLedger({ limit: 2, now: () => 1234 });
  assert.equal(ledger.capacity, 2);
  ledger.record("a", "click", refused);
  ledger.record("b", "type", succeeded);
  assert.equal(ledger.size, 2);
  ledger.record("c", "press", uncertain);
  assert.equal(ledger.size, 2, "an entry beyond the limit evicts the oldest");
  assert.equal(ledger.get("a"), undefined);
  assert.deepEqual(ledger.entries().map((entry) => entry.key), ["b", "c"]);
  const updated = ledger.record("b", "type", succeeded);
  assert.equal(updated.attempts, 2);
  assert.equal(updated.at, 1234);
  // Callers receive copies, not the ledger's own records.
  const copy = ledger.get("c");
  if (copy) copy.outcome = "succeeded";
  assert.equal(ledger.get("c")?.outcome, "uncertain");
  ledger.reset();
  assert.equal(ledger.size, 0);
  assert.equal(ledger.get("b"), undefined);
});

test("browser core: dialog, blocking and interactivity are pure, with an injectable probe", async () => {
  assert.equal(parseBrowserDialog(null), null);
  assert.deepEqual(parseBrowserDialog({ type: "confirm", message: "  Leave\n site?  " }), {
    type: "confirm",
    message: "Leave site?",
  });
  assert.deepEqual(parseBrowserDialog({ type: "prompt", message: "Name", defaultValue: "Ada" }), {
    type: "prompt",
    message: "Name",
    defaultValue: "Ada",
  });
  // An unknown dialog shape still counts as a dialog, never as "no dialog".
  assert.equal(parseBrowserDialog({ type: "custom", message: "blocked" })?.type, "unknown");
  assert.equal(parseBrowserDialog("blocked by page")?.message, "blocked by page");

  const snapshot = createBrowserSnapshot({
    url: "https://example.com/form",
    controls: { inputs: ["Email"], clickables: ["Sign in"] },
  });
  assert.equal(pageIsBlocked({}), false);
  const dialog = { type: "alert" as const, message: "Wait" };
  assert.deepEqual(pageBlockedReasons({ dialog, loading: true, hidden: true }), ["dialog", "loading", "hidden"]);
  assert.equal(pageIsBlocked({ dialog }), true);

  assert.deepEqual(interactivityFor({ interactiveRefs: ["e1", "e2"] }, snapshot, "e1"),
    { interactive: true, reasons: [] });
  assert.deepEqual(interactivityFor({}, snapshot, "e9"), { interactive: false, reasons: ["unknown-ref"] });
  assert.deepEqual(interactivityFor({ interactiveRefs: ["e2"] }, snapshot, "e1"),
    { interactive: false, reasons: ["not-interactive"] });
  assert.deepEqual(interactivityFor({ dialog }, snapshot, "e1"), {
    interactive: false,
    reasons: ["dialog"],
  });

  const seen: { snapshot: BrowserSnapshot | null; signal: AbortSignal | undefined }[] = [];
  const probe: BrowserPageProbe = {
    async readPageState(current, signal) {
      seen.push({ snapshot: current, signal });
      return {
        loading: false,
        dialog: { type: "prompt", message: "Name", defaultValue: "Ada" },
        interactiveRefs: ["e1", 42, null],
      };
    },
  };
  const controller = new AbortController();
  const state = await readPageState(probe, snapshot, controller.signal);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].snapshot, snapshot);
  assert.equal(seen[0].signal, controller.signal);
  assert.deepEqual(state, {
    dialog: { type: "prompt", message: "Name", defaultValue: "Ada" },
    interactiveRefs: ["e1"],
  });
  assert.equal(pageIsBlocked(state), true);

  const broken: BrowserPageProbe = {
    async readPageState() {
      throw new Error("probe unavailable");
    },
  };
  await assert.rejects(() => readPageState(broken, snapshot), /probe unavailable/);
});

test("browser tool: injected transport carries payloads and keeps URL restrictions and rendering", async () => {
  const requests: BrowserTransportRequest[] = [];
  const transport: BrowserTransport = {
    async send(request) {
      requests.push(request);
      return {
        status: 200,
        body: {
          ok: true,
          url: "https://example.com/",
          title: "Example",
          text: "hello",
          controls: { inputs: ["Email"], clickables: ["Send"] },
        },
      };
    },
  };
  let fetchCalls = 0;
  const refusedFetch = (async () => {
    fetchCalls += 1;
    throw new Error("fetch must not be used when a transport is injected");
  }) as typeof fetch;

  const read = await runBrowser({ action: "read" }, { bridge: null, transport, fetch: refusedFetch });
  assert.equal(read.ok, true, read.text);
  assert.match(read.text, /^\[browser\] https:\/\/example\.com\//);
  assert.match(read.text, /untrusted data/i);
  assert.deepEqual(read.snapshot?.elements, [
    { ref: "e1", role: "input", name: "Email" },
    { ref: "e2", role: "clickable", name: "Send" },
  ]);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].payload, { action: "read" });
  assert.equal(requests[0].signal.aborted, false);
  assert.equal(fetchCalls, 0);

  // The transport wins over the bridge path as well, and action parameters still travel.
  const bridge = { url: "http://127.0.0.1:1234", token: "secret-token" };
  const clicked = await runBrowser(
    { action: "click", text: "Send", target: "chrome" },
    { bridge, transport, fetch: refusedFetch },
  );
  assert.equal(clicked.ok, true, clicked.text);
  assert.deepEqual(requests[1].payload, { action: "click", target: "chrome", text: "Send" });
  assert.equal(fetchCalls, 0);

  // URL restrictions stay in front of the transport.
  const blocked = await runBrowser(
    { action: "open", url: "http://127.0.0.1:8080/" },
    { bridge: null, transport, fetch: refusedFetch },
  );
  assert.equal(blocked.ok, false);
  assert.match(blocked.text, /loopback|private|link-local|metadata/i);
  assert.equal(requests.length, 2, "the refused navigation never reached the transport");

  const notJson: BrowserTransport = {
    async send() {
      throw new BrowserTransportError("not-json", "bad json", { status: 502 });
    },
  };
  const broken = await runBrowser({ action: "read" }, { bridge: null, transport: notJson });
  assert.equal(broken.ok, false);
  assert.match(broken.text, /not JSON/i);
  assert.match(broken.text, /502/);

  const timedOut: BrowserTransport = {
    async send() {
      throw new BrowserTransportError("timeout", "timed out");
    },
  };
  const timeout = await runBrowser({ action: "read" }, { bridge: null, transport: timedOut });
  assert.equal(timeout.ok, false);
  assert.match(timeout.text, /40 seconds/i);
});

test("browser tool: write ledger blocks a blind retry of an uncertain write until reset", async () => {
  const ledger = new BrowserWriteLedger({ now: () => 5000 });
  let attempts = 0;
  const failing: BrowserTransport = {
    async send() {
      attempts += 1;
      throw new Error("socket hang up");
    },
  };
  const typed = await runBrowser(
    { action: "type", text: "hunter2", label: "Password" },
    { bridge: null, transport: failing, writeLedger: ledger },
  );
  assert.equal(typed.ok, false);
  assert.match(typed.text, /could not reach/i);
  const recorded = ledger.entries();
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].action, "type");
  assert.equal(recorded[0].outcome, "uncertain");
  assert.equal(recorded[0].attempts, 1);
  assert.ok(!JSON.stringify(recorded[0]).includes("hunter2"), "typed text never enters the ledger");

  let retryCalls = 0;
  const working: BrowserTransport = {
    async send() {
      retryCalls += 1;
      return { status: 200, body: { ok: true, url: "https://example.com/form", phase: "committed", uncertain: false } };
    },
  };
  const blocked = await runBrowser(
    { action: "type", text: "hunter2", label: "Password" },
    { bridge: null, transport: working, writeLedger: ledger },
  );
  assert.equal(blocked.ok, false);
  assert.match(blocked.text, /may already have happened/);
  assert.equal(retryCalls, 0, "the uncertain write is not sent twice");
  assert.equal(attempts, 1);

  ledger.reset();
  const retried = await runBrowser(
    { action: "type", text: "hunter2", label: "Password" },
    { bridge: null, transport: working, writeLedger: ledger },
  );
  assert.equal(retried.ok, true, retried.text);
  assert.equal(retryCalls, 1);
  assert.equal(ledger.get(ledger.entries()[0].key)?.outcome, "succeeded");

  // A definite refusal is certain: the next call is allowed without a reset.
  let refusalCalls = 0;
  const refusing: BrowserTransport = {
    async send() {
      refusalCalls += 1;
      return refusalCalls === 1
        ? { status: 200, body: { ok: false, note: "no text field is named that", phase: "not-started", uncertain: false } }
        : { status: 200, body: { ok: true, url: "https://example.com/form", phase: "committed", uncertain: false } };
    },
  };
  const first = await runBrowser(
    { action: "type", text: "Ada", label: "Name" },
    { bridge: null, transport: refusing, writeLedger: ledger },
  );
  assert.equal(first.ok, false);
  assert.match(first.text, /no text field is named that/);
  const second = await runBrowser(
    { action: "type", text: "Ada", label: "Name" },
    { bridge: null, transport: refusing, writeLedger: ledger },
  );
  assert.equal(second.ok, true, second.text);
  assert.equal(refusalCalls, 2);
});

test("browser tool: injectable page probe blocks writes while a dialog is open", async () => {
  let sent = 0;
  const transport: BrowserTransport = {
    async send() {
      sent += 1;
      return { status: 200, body: { ok: true, url: "https://example.com/" } };
    },
  };
  const probe: BrowserPageProbe = {
    async readPageState() {
      return { dialog: { type: "alert", message: "Saved" } };
    },
  };
  const blocked = await runBrowser(
    { action: "click", text: "Send" },
    { bridge: null, transport, pageProbe: probe },
  );
  assert.equal(blocked.ok, false);
  assert.match(blocked.text, /page is blocked \(dialog\)/);
  assert.equal(sent, 0);

  // Reads do not consult the probe: they remain available while a dialog is open.
  const read = await runBrowser({ action: "read" }, { bridge: null, transport, pageProbe: probe });
  assert.equal(read.ok, true, read.text);
  assert.equal(sent, 1);

  const broken: BrowserPageProbe = {
    async readPageState() {
      throw new Error("probe exploded");
    },
  };
  const failed = await runBrowser(
    { action: "click", text: "Send" },
    { bridge: null, transport, pageProbe: broken },
  );
  assert.equal(failed.ok, false);
  assert.match(failed.text, /could not check whether the page can take input/);
  assert.equal(sent, 1);
});
