// Pure update-flow helpers for the desktop shell: feed selection, state transitions, auto-check
// throttling and notification dedupe. Kept free of Electron so the tests exercise the same code the
// shell runs.

const MIRROR_UPDATE_BASE = "https://modelscope.cn/models/jochenYang/Nexon/resolve/master";
const GITHUB_UPDATE_BASE = "https://github.com/JochenYang/Nexon/releases/latest/download";
const DEFAULT_UPDATE_BASES = [MIRROR_UPDATE_BASE, GITHUB_UPDATE_BASE];

function normalizeBase(base) {
  return String(base ?? "").trim().replace(/\/+$/, "");
}

/** Feed bases in the order they should be tried: an explicit override first, else mirror then GitHub. */
function feedCandidates(override) {
  const custom = normalizeBase(override);
  return custom ? [custom] : [...DEFAULT_UPDATE_BASES];
}

function sourceKind(base) {
  if (base === MIRROR_UPDATE_BASE) return "mirror";
  if (base === GITHUB_UPDATE_BASE) return "github";
  return "custom";
}

function initialState(currentVersion = "") {
  return {
    status: "idle",
    currentVersion,
    version: null,
    percent: null,
    message: null,
    checkedAt: null,
    source: null,
    channel: "latest",
  };
}

/**
 * One immutable state update for an updater event. `checking`, `current` and `available` must not
 * interrupt a download in progress or a ready-to-install update of the same version; `error` only
 * becomes visible when no download is installed and ready.
 */
function reduce(state, event) {
  const current = state ?? initialState();
  const type = event?.type;
  if (type === "checking") {
    if (current.status === "downloading" || current.status === "downloaded") return current;
    return { ...current, status: "checking", message: null };
  }
  if (type === "current") {
    if (current.status === "downloading" || current.status === "downloaded") return current;
    return {
      ...current,
      status: "current",
      version: event.version ?? null,
      percent: null,
      message: null,
      checkedAt: event.checkedAt ?? current.checkedAt,
      source: event.source ?? current.source,
      channel: event.channel ?? current.channel,
    };
  }
  if (type === "available") {
    if (current.status === "downloaded" && current.version === event.version) {
      return {
        ...current,
        checkedAt: event.checkedAt ?? current.checkedAt,
        source: event.source ?? current.source,
        channel: event.channel ?? current.channel,
      };
    }
    if (current.status === "downloading" && current.version === event.version) return current;
    return {
      ...current,
      status: "available",
      version: event.version ?? null,
      percent: 0,
      message: null,
      checkedAt: event.checkedAt ?? current.checkedAt,
      source: event.source ?? current.source,
      channel: event.channel ?? current.channel,
    };
  }
  if (type === "downloading") {
    return {
      ...current,
      status: "downloading",
      percent: event.percent ?? current.percent ?? 0,
      message: null,
      version: event.version ?? current.version,
    };
  }
  if (type === "downloaded") {
    return {
      ...current,
      status: "downloaded",
      percent: 100,
      message: null,
      version: event.version ?? current.version,
    };
  }
  if (type === "error") {
    if (current.status === "downloaded") return current;
    return { ...current, status: "error", message: event.message ?? "Update failed", percent: null };
  }
  return current;
}

/** Whether an automatic check may run now: never during a download or a ready install, and throttled. */
function shouldAutoCheck(state, nowMs, lastCheckedMs, throttleMs) {
  const status = state?.status;
  if (status === "checking" || status === "downloading" || status === "downloaded") return false;
  if (!lastCheckedMs) return true;
  return nowMs - lastCheckedMs >= throttleMs;
}

/** The ready toast is shown once per version, however many checks or download events follow. */
function shouldNotifyReady(version, notifiedVersion) {
  return Boolean(version) && version !== notifiedVersion;
}

/** The next feed base to try after a failure, or null when the list is exhausted. */
function nextFallbackBase(bases, currentBase) {
  const index = bases.indexOf(currentBase);
  return index >= 0 && index + 1 < bases.length ? bases[index + 1] : null;
}

module.exports = {
  MIRROR_UPDATE_BASE,
  GITHUB_UPDATE_BASE,
  DEFAULT_UPDATE_BASES,
  normalizeBase,
  feedCandidates,
  sourceKind,
  initialState,
  reduce,
  shouldAutoCheck,
  shouldNotifyReady,
  nextFallbackBase,
};
