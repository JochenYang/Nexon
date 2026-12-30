import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Code mode: run one JavaScript program in a child process where the built-in file and search
 * tools are plain functions (`tools.read`, `tools.write`, ...). The program composes them with
 * loops, filters and branching, and only its result and console output come back.
 *
 * The program itself runs inside a fresh V8 realm with string code generation disabled and no
 * `require`, `process`, `fetch`, `module` or dynamic `import`; every effect goes through a tool
 * call the parent performs with the same path and credential rules as any other tool call. When
 * the runtime supports it the child also runs under Node's permission model, so filesystem and
 * process APIs stay blocked even if the realm were escaped.
 */

/** The legacy five file tools, offered inside code unless a session opts into extended tools. */
const ALLOWED_TOOLS = new Set(["read", "grep", "find", "write", "edit"]);
const LEGACY_ALLOWED_TOOLS: readonly string[] = ["read", "grep", "find", "write", "edit"];
const MAX_ALLOWED_TOOLS = 64;
/**
 * How many tool names the sandbox actually mounts. The caller's prompt lists the same names, so
 * a set larger than this is trimmed identically on both sides instead of declaring tools the
 * program cannot call.
 */
export const CODE_INNER_TOOL_LIMIT = MAX_ALLOWED_TOOLS;
const TOOL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
/** Reads and searches may overlap; writes, edits, bash and unknown tools run one at a time. */
const PARALLEL_TOOLS = new Set(["read", "grep", "find"]);
const DEFAULT_MAX_CONCURRENT_SUBCALLS = 4;
const MAX_CONCURRENT_SUBCALLS = 16;
/** Default sub-calls permitted per minute of a program's timeout (e.g. 2048 for a 120s timeout). */
export const DEFAULT_MAX_SUBCALLS_PER_MINUTE = 1024;
const DEFAULT_BRIDGE_BYTES = 8_000_000;
const MAX_BRIDGE_BYTES = 64_000_000;
const MAX_CODE_CHARS = 60_000;
const MAX_SCRIPT_PATH_CHARS = 400;
/** Allowlist file kept inside each saved-script root: `{ "scripts": { "name.js": "<sha256>" } }`. */
export const SCRIPT_ALLOWLIST_FILE = "scripts.allowlist.json";
const MAX_OUTPUT_CHARS = 60_000;
/** How large a value the child forwards before shortening; the full value still becomes an artifact. */
const MAX_VALUE_CHARS = 200_000;
const MAX_LOG_LINES = 200;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_STORE_KEY_CHARS = 200;
const MAX_STORE_VALUE_CHARS = 512_000;
const MAX_STORE_KEYS = 200;
const STORE_LOAD = "__nexon_store_load";
const STORE_WRITE = "__nexon_store_write";
/** The bridge name a program's `search(query)` uses to find and load tools mid-run. */
const TOOL_SEARCH_CALL = "__nexon_tool_search";
/** Bridge names for the program's `agent(prompt, opts)` and `llm(prompt, opts)` helpers. */
const CODE_AGENT_CALL = "__nexon_code_agent";
const CODE_LLM_CALL = "__nexon_code_llm";
const MAX_CODE_AGENT_CALLS = 2;
const MAX_CODE_LLM_CALLS = 8;
/** Most provider calls `llm()` may make in one code run, including schema retries. */
export const MAX_CODE_LLM_ATTEMPTS = 16;

/** Whether a helper failure is a provider usage/quota/rate limit rather than any error mentioning it. */
function isRateLimitFailure(err: unknown, message: string): boolean {
  const status = err && typeof err === "object" ? (err as { status?: unknown; code?: unknown }).status : undefined;
  if (status === 429) return true;
  if (/\b429\b/.test(message) && /(rate.?limit|too many requests|quota)/i.test(message)) return true;
  return /(rate.?limit exceeded|rate.?limit|too many requests|quota exceeded|insufficient_quota|resource_exhausted|usage limit exceeded)/i.test(message);
}

/** The program the child runs: a tiny JSON-line bridge on stdin/stdout around the user's code. */
const BOOTSTRAP = `
"use strict";
const readline = require("node:readline");
const vm = require("node:vm");
let logs = [];
let logsTruncated = false;
const pending = new Map();
let nextId = 1;
const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");

// Host side of the bridge. It only ever passes primitive strings to the sandbox: the context
// callbacks turn them into its own promises and errors, so no host object reaches the program.
const hostCall = (name, argsJson, resolveText, rejectText) => {
  let args;
  try {
    args = JSON.parse(String(argsJson));
  } catch {
    rejectText("invalid tool arguments");
    return;
  }
  const id = nextId++;
  pending.set(id, { resolveText, rejectText });
  write({ type: "call", id, name, args });
};
const hostLog = (line) => {
  const str = String(line);
  if (logs.length < ${MAX_LOG_LINES}) {
    if (str.length > 2000) {
      logs.push(str.slice(0, 2000));
      logsTruncated = true;
    } else {
      logs.push(str);
    }
  } else {
    logsTruncated = true;
  }
};

const context = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
const setup = new vm.Script(\`
(function (hostCall, hostLog) {
  "use strict";
  const fmt = (value) => {
    if (typeof value === "string") return value;
    try {
      const json = JSON.stringify(value);
      if (json !== undefined) return json;
    } catch { /* fall through to String */ }
    return String(value);
  };
  class ToolCallError extends Error {
    constructor(toolName, message, facts) {
      super(String(message));
      this.name = "ToolCallError";
      this.toolName = typeof toolName === "string" ? toolName : "";
      if (facts && typeof facts === "object") {
        if (typeof facts.errorCode === "string") this.code = facts.errorCode;
        this.facts = facts;
      }
    }
  }
  globalThis.ToolCallError = ToolCallError;
  const makeError = (message, factsJson, toolName) => {
    let facts = undefined;
    if (factsJson) {
      try {
        const parsed = JSON.parse(String(factsJson));
        if (parsed && typeof parsed === "object") facts = parsed;
      } catch { /* diagnostics only */ }
    }
    return new ToolCallError(toolName, message, facts);
  };
  const console = {};
  for (const level of ["log", "info", "warn", "error"]) {
    console[level] = (...args) => { hostLog(args.map(fmt).join(" ")); };
  }
  // Null-prototype containers: MCP server names come from outside and a plain object would let
  // server names such as __proto__ or toString reach inherited properties.
  const tools = Object.create(null);
  const images = [];
  const inspections = [];
  const searches = [];
  const inspectedImages = [];
  let inspected = false;
  let inspectionsTruncated = false;
  let searchesTruncated = false;
  // The program's own in-memory memory across runs in this session: plain values and closures,
  // never serialized. A stopped or restarted worker starts with a fresh object.
  const state = {};
  const resetState = () => {
    // Clears own enumerable string properties; symbols, non-enumerable definitions and anything
    // attached to globalThis are outside this object.
    for (const key of Object.keys(state)) delete state[key];
  };
  const resetInspect = () => {
    images.length = 0;
    inspections.length = 0;
    searches.length = 0;
    inspectedImages.length = 0;
    inspected = false;
    inspectionsTruncated = false;
    searchesTruncated = false;
  };
  const registerImages = (listJson) => {
    if (!listJson) return;
    let list;
    try { list = JSON.parse(String(listJson)); } catch { return; }
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (item && typeof item === "object" && typeof item.id === "string") {
        images.push({
          __nexonImage: true,
          id: item.id,
          name: typeof item.name === "string" ? item.name : "",
          path: typeof item.path === "string" ? item.path : "",
        });
      }
    }
  };
  const inspect = (...values) => {
    inspected = true;
    for (const value of values) {
      if (inspections.length >= ${MAX_LOG_LINES}) {
        inspectionsTruncated = true;
        break;
      }
      if (value && typeof value === "object" && value.__nexonImage === true) {
        if (!inspectedImages.includes(value.id)) inspectedImages.push(value.id);
        inspections.push("[image] " + (value.name || value.id));
      } else if (typeof value === "string") {
        if (value.length > 2000) {
          inspections.push(value.slice(0, 2000));
          inspectionsTruncated = true;
        } else {
          inspections.push(value);
        }
      } else {
        const text = String(fmt(value) ?? value);
        if (text.length > 2000) {
          inspections.push(text.slice(0, 2000));
          inspectionsTruncated = true;
        } else {
          inspections.push(text);
        }
      }
    }
  };
  const inspectReport = () => ({
    inspected,
    inspectedImages: inspectedImages.slice(),
    inspections: inspections.slice(),
    ...(inspectionsTruncated ? { inspectionsTruncated: true } : {}),
    ...(searches.length > 0 ? { searches: searches.slice() } : {}),
    ...(searchesTruncated ? { searchesTruncated: true } : {}),
  });
  const parseFacts = (factsJson) => {
    if (!factsJson) return {};
    try {
      const facts = JSON.parse(String(factsJson));
      return facts && typeof facts === "object" ? facts : {};
    } catch {
      return {};
    }
  };
  const makeTool = (name) => {
    // Models often forget an await inside arguments (a promise where a string belongs). The
    // values are resolved here so the tool receives what the program meant, not an empty object.
    const resolveArgs = async (args) => {
      const seen = new Set();
      const memo = new WeakMap();
      // Follows a thenable chain by hand until a plain value: native Promise.resolve would take
      // over the chain itself and spin forever on a cycle such as a -> b -> a.
      const settle = (value) => new Promise((resolve, reject) => {
        const chain = new Set();
        const step = (current) => {
          if (current === null || typeof current !== "object" || typeof current.then !== "function") {
            resolve(current);
            return;
          }
          if (chain.has(current)) {
            reject(new Error("arguments contain an unresolvable thenable"));
            return;
          }
          chain.add(current);
          let called = false;
          try {
            current.then((next) => {
              if (called) return;
              called = true;
              step(next);
            }, (err) => {
              if (called) return;
              called = true;
              reject(err);
            });
          } catch (err) {
            if (called) return;
            called = true;
            reject(err);
          }
        };
        step(value);
      });
      const walk = async (value, depth) => {
        if (value === null || typeof value !== "object") return value;
        if (typeof value.then === "function") {
          return walk(await settle(value), depth);
        }
        if (depth > 12) throw new Error("arguments nest too deeply to resolve");
        if (memo.has(value)) return memo.get(value);
        if (seen.has(value)) throw new Error("arguments contain a cycle and cannot be sent");
        seen.add(value);
        try {
          if (Array.isArray(value)) {
            const out = [];
            for (const item of value) out.push(await walk(item, depth + 1));
            memo.set(value, out);
            return out;
          }
          const proto = Object.getPrototypeOf(value);
          if (proto !== Object.prototype && proto !== null) {
            memo.set(value, value);
            return value;
          }
          const out = {};
          for (const key of Object.keys(value)) {
            const item = await walk(value[key], depth + 1);
            Object.defineProperty(out, key, { value: item, enumerable: true, writable: true, configurable: true });
          }
          memo.set(value, out);
          return out;
        } finally {
          seen.delete(value);
        }
      };
      return walk(args, 0);
    };
    const callRaw = async (args, onOk, onErr) => {
      let resolved;
      try {
        resolved = await resolveArgs(args);
      } catch (err) {
        onErr(String(err && err.message ? err.message : err), "");
        return;
      }
      let text;
      try {
        text = JSON.stringify(resolved === undefined ? {} : resolved);
      } catch (err) {
        onErr(String(err && err.message ? err.message : err), "");
        return;
      }
      // The callbacks receive only primitive strings: any host object (even a parsed message
      // object) would carry the host realm's prototypes into this sandbox.
      hostCall(
        name,
        text,
        (output, imagesJson, structuredJson, factsJson) => {
          registerImages(imagesJson || "");
          onOk(output, structuredJson, factsJson);
        },
        onErr,
      );
    };
    const call = (args) => new Promise((resolve, reject) => {
      callRaw(args, (output) => resolve(output), (message, factsJson) => reject(makeError(message, factsJson, name)));
    });
    // safe(args) resolves to { ok, text, facts } instead of throwing, so a loop over many
    // calls can keep going after one fails without wrapping every call in try/catch.
    call.safe = (args) => new Promise((resolve) => {
      callRaw(
        args,
        (output, _structuredJson, factsJson) => resolve({ ok: true, text: String(output), facts: parseFacts(factsJson) }),
        (message, factsJson) => resolve({ ok: false, text: String(message), facts: parseFacts(factsJson) }),
      );
    });
    // json(args) resolves the structured value when the tool provides one, else { ok, text, facts }.
    call.json = (args) => new Promise((resolve, reject) => {
      callRaw(
        args,
        (output, structuredJson, factsJson) => {
          if (typeof structuredJson !== "string") {
            resolve({ ok: true, text: String(output), facts: parseFacts(factsJson) });
            return;
          }
          try {
            resolve(JSON.parse(structuredJson));
          } catch {
            resolve({ ok: true, text: String(output), facts: parseFacts(factsJson) });
          }
        },
        (message, factsJson) => reject(makeError(message, factsJson, name)),
      );
    });
    return call;
  };
  const mount = (names) => {
    for (const name of names) {
      if (typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name)
        && !Object.prototype.hasOwnProperty.call(tools, name)) {
        tools[name] = makeTool(name);
      }
    }
    // MCP tools are also reachable by namespace: tools.<server>.<tool> alongside the flat
    // tools["mcp__<server>__<tool>"]. A namespace never replaces a tool of the same name.
    for (const name of names) {
      if (typeof name !== "string" || !name.startsWith("mcp__")) continue;
      const rest = name.slice(5);
      const cut = rest.indexOf("__");
      if (cut <= 0 || cut + 2 >= rest.length) continue;
      const server = rest.slice(0, cut);
      const tool = rest.slice(cut + 2);
      if (!Object.prototype.hasOwnProperty.call(tools, name)) continue;
      if (typeof tools[name] !== "function") continue;
      const existing = Object.prototype.hasOwnProperty.call(tools, server) ? tools[server] : undefined;
      if (existing !== undefined && (typeof existing !== "object" || existing === null)) continue;
      const group = existing || Object.create(null);
      if (Object.prototype.hasOwnProperty.call(group, tool)) continue;
      group[tool] = tools[name];
      tools[server] = group;
    }
  };
  const define = (namesJson) => {
    let names;
    try { names = JSON.parse(String(namesJson)); } catch { names = []; }
    if (!Array.isArray(names)) return;
    // Each run sees exactly the tool set its host allows now; old references in state still
    // call through the bridge and are checked against that run's allowlist on the host side.
    for (const key of Object.keys(tools)) delete tools[key];
    mount(names);
  };
  const parseArgs = (text) => JSON.parse(String(text));
  const BRIDGE_TOOL_LABELS = {
    "${STORE_LOAD}": "load",
    "${STORE_WRITE}": "store",
    "${TOOL_SEARCH_CALL}": "search",
    "${CODE_AGENT_CALL}": "agent",
    "${CODE_LLM_CALL}": "llm",
  };
  const displayToolName = (name) => Object.prototype.hasOwnProperty.call(BRIDGE_TOOL_LABELS, name)
    ? BRIDGE_TOOL_LABELS[name]
    : name;
  const call = (name, payload) => new Promise((resolve, reject) => {
    let text;
    try {
      text = JSON.stringify(payload);
    } catch (err) {
      reject(err);
      return;
    }
    hostCall(name, text, resolve, (message, factsJson) => reject(makeError(message, factsJson, displayToolName(name))));
  });
  // Session-scoped values: JSON only, written to the host when the program finishes.
  const store = (key, value, desc) => call("${STORE_WRITE}", {
    key: String(key),
    value,
    ...(desc === undefined ? {} : { desc: String(desc) }),
  }).then(() => undefined);
  const load = (key) => call("${STORE_LOAD}", { key: String(key) }).then((text) => {
    const parsed = JSON.parse(String(text));
    return parsed && parsed.found ? parsed.value : undefined;
  });
  // Find and load tools while the program runs: the reply names them, and they are mounted on
  // the tools object (flat and by namespace) before the promise resolves.
  const search = (query) => call("${TOOL_SEARCH_CALL}", { query: String(query) }).then((text) => {
    let names = [];
    try { names = JSON.parse(String(text)); } catch { names = []; }
    if (!Array.isArray(names)) names = [];
    const usable = names.filter((name) => typeof name === "string");
    if (usable.length > 0) {
      mount(usable);
      if (searches.length < ${MAX_LOG_LINES}) searches.push(String(query) + " -> " + usable.join(", "));
      else searchesTruncated = true;
    }
    return usable;
  });
  const agent = (prompt, options) => call("${CODE_AGENT_CALL}", {
    prompt: String(prompt),
    ...(options && typeof options === "object" ? { options } : {}),
  });
  const llm = (prompt, options) => call("${CODE_LLM_CALL}", {
    prompt: String(prompt),
    ...(options && typeof options === "object" ? { options } : {}),
  }).then((text) => {
    // With a schema the host validates and returns JSON; the script gets the value, not a string.
    if (options && typeof options === "object" && options.schema !== undefined) return JSON.parse(String(text));
    return text;
  });
  globalThis.__nexonFormat = (value) => (value === undefined ? "" : fmt(value));
  globalThis.__nexonClip = (value) => {
    const text = String(value);
    return text.length > ${MAX_VALUE_CHARS} ? text.slice(0, ${MAX_VALUE_CHARS}) + " … (output truncated)" : text;
  };
  globalThis.__nexonFormatError = (err) => (err && err.stack ? String(err.stack).slice(0, 4000) : String(err));
  // A typo such as tools.readd is a plain TypeError from the sandbox. Name what does exist, so the
  // next attempt does not have to guess.
  const hintFor = (value) => {
    const message = value && value.message ? String(value.message) : String(value);
    const base = globalThis.__nexonFormatError(value);
    if (!value || value.name !== "TypeError") return base;
    const match = /tools\.([A-Za-z0-9_.-]+) is not a function/.exec(message);
    const marker = "Cannot read properties of undefined (reading '";
    let missingTool = "";
    if (message.startsWith(marker)) {
      const end = message.indexOf("'", marker.length);
      if (end > marker.length) missingTool = message.slice(marker.length, end);
    }
    if (!match && !missingTool) return base;
    const known = Object.keys(tools).filter((key) => typeof tools[key] === "function");
    const namespaces = Object.keys(tools).filter((key) => tools[key] && typeof tools[key] === "object");
    let hint = "";
    if (match) {
      const wanted = match[1];
      const close = known
        .map((name) => ({ name, score: name.startsWith(wanted.slice(0, 2)) ? 2 : name.includes(wanted[0] || "") ? 1 : 0 }))
        .filter((row) => row.score > 0)
        .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
        .slice(0, 2)
        .map((row) => row.name);
      const suggestion = close.length > 0 ? " Did you mean " + close.map((name) => "tools." + name).join(" or ") + "?" : "";
      const sample = known.length > 0 ? " Available: " + known.slice(0, 12).join(", ") + "." : "";
      hint = suggestion + sample + " Call a tool as await tools.<name>(args).";
    } else {
      const tool = missingTool;
      const hasTool = namespaces.filter((server) => tools[server] && Object.prototype.hasOwnProperty.call(tools[server], tool));
      // Only a namespaced tool lookup gets this hint; an ordinary data object missing a field
      // produces the same TypeError message and must not be mistaken for a tool typo.
      if (hasTool.length === 0 && namespaces.length === 0) return base;
      const sample = known.length > 0 ? " Available: " + known.slice(0, 12).join(", ") + "." : "";
      const groups = namespaces.length > 0 ? " Namespaces: " + namespaces.slice(0, 8).join(", ") + "." : "";
      hint = (hasTool.length > 0 ? " Did you mean " + hasTool.map((server) => "tools." + server + "." + tool).join(" or ") + "?" : "")
        + sample + groups + " Call a tool as await tools.<name>(args).";
    }
    return base + String.fromCharCode(10) + hint;
  };
  globalThis.__nexonHint = hintFor;
  return { tools, define, parseArgs, console, store, load, search, agent, llm, inspect, images, state, resetState, resetInspect, inspectReport };
})\`);
const bridge = setup.runInContext(context)(hostCall, hostLog);

let running = false;
// The worker stays alive between runs: the context, state and the tool closures survive, while
// per-run output, inspections and pending calls start clean each time.
// A fire-and-forget inner call the program never awaited must not kill the resident worker:
// its rejection has no handler, and its late reply is simply ignored once pending is cleared.
process.on("unhandledRejection", () => { /* unawaited inner call from the program */ });
function finishRun(payload) {
  pending.clear();
  write({ type: "result", ...payload, logs, ...(logsTruncated ? { logsTruncated: true } : {}) });
  running = false;
}
function run(code, argsJson, toolNames) {
  running = true;
  logs.length = 0;
  logsTruncated = false;
  try {
    bridge.resetInspect();
  } catch { /* a fresh context has nothing to reset */ }
  try {
    bridge.define(JSON.stringify(Array.isArray(toolNames) ? toolNames : []));
  } catch { /* the host validates names before sending them */ }
  let parsedArgs;
  try {
    parsedArgs = argsJson === undefined ? undefined : bridge.parseArgs(String(argsJson));
  } catch (err) {
    finishRun({ ok: false, error: "invalid program arguments: " + (err && err.message ? String(err.message) : String(err)) });
    return;
  }
  let program;
  try {
    program = new vm.Script(
      "(async function (tools, console, store, load, args, inspect, images, state, resetState, search, agent, llm) {\\n"
      + "try {\\n"
      + "const __value = await (async function () {\\nlet result;\\n"
      + code
      + "\\n;return result;\\n})();\\n"
      + "return JSON.stringify({ ok: true, value: __nexonClip(__nexonFormat(__value)) });\\n"
      + "} catch (err) {\\n"
      + "return JSON.stringify({ ok: false, error: __nexonHint(err) });\\n"
      + "}\\n"
      + "})",
    );
  } catch (err) {
    finishRun({ ok: false, error: err && err.stack ? String(err.stack).slice(0, 4000) : String(err) });
    return;
  }
  let pendingProgram;
  try {
    pendingProgram = program.runInContext(context)(
      bridge.tools, bridge.console, bridge.store, bridge.load, parsedArgs, bridge.inspect, bridge.images,
      bridge.state, bridge.resetState, bridge.search, bridge.agent, bridge.llm,
    );
  } catch (err) {
    finishRun({ ok: false, error: err && err.stack ? String(err.stack).slice(0, 4000) : String(err) });
    return;
  }
  Promise.resolve(pendingProgram).then((raw) => {
    let parsed;
    try {
      parsed = JSON.parse(String(raw));
    } catch {
      parsed = { ok: false, error: "the program returned an unreadable result" };
    }
    const report = bridge.inspectReport();
    if (parsed && parsed.ok === true) finishRun({ ok: true, value: String(parsed.value === undefined ? "" : parsed.value), ...report });
    else finishRun({ ok: false, error: String((parsed && parsed.error) || "the program failed"), ...report });
  }, (err) => {
    finishRun({ ok: false, error: err && err.stack ? String(err.stack).slice(0, 4000) : String(err), ...bridge.inspectReport() });
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
// The host keeps this worker alive between runs; when the host goes away its pipe closes and
// the worker exits instead of lingering as an orphan.
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "run") {
    if (running) return;
    run(
      String(msg.code || ""),
      typeof msg.argsJson === "string" ? msg.argsJson : undefined,
      Array.isArray(msg.toolNames) ? msg.toolNames : [],
    );
    return;
  }
  const waiter = pending.get(msg.id);
  if (!waiter) return;
  pending.delete(msg.id);
  if (msg.ok) {
    // Serialize on the host and pass strings only; a structured value must never cross realms
    // as an object reference, or the program can reach the host realm through its constructor.
    let structuredJson;
    if (msg.structured !== undefined) {
      try {
        const encoded = JSON.stringify(msg.structured);
        if (typeof encoded === "string") structuredJson = encoded;
      } catch { /* the text result still comes back */ }
    }
    const imagesJson = Array.isArray(msg.images) ? JSON.stringify(msg.images) : "";
    let factsJson = "";
    if (msg.facts !== undefined) {
      try {
        const encoded = JSON.stringify(msg.facts);
        if (typeof encoded === "string") factsJson = encoded;
      } catch { /* the text result still comes back */ }
    }
    waiter.resolveText(
      String(msg.text === undefined ? "" : msg.text),
      imagesJson,
      structuredJson,
      factsJson,
    );
  } else {
    waiter.rejectText(String(msg.error || "tool failed"), msg.facts ? JSON.stringify(msg.facts) : "");
  }
});
`;

/** Cut the middle out of a string, keeping its beginning and end, and say how much went. */
function keepEnds(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const room = Math.max(40, maxChars - 60);
  const head = Math.ceil(room * 0.6);
  const tail = room - head;
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}…[${omitted} chars omitted]… (output truncated)${tail > 0 ? text.slice(-tail) : ""}`;
}

/**
 * Shorten a value that is too large to inline while keeping its shape: a long string keeps its
 * beginning and end and says how many characters went, an array keeps its first and last items,
 * an object keeps its first and last keys, and nesting deeper than four levels is folded. The
 * result is bounded by `maxChars`; what does not fit as text is cut the same way.
 */
export function shortenStructured(value: string, maxChars = MAX_OUTPUT_CHARS): string {
  if (value.length <= maxChars) return value;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return keepEnds(value, maxChars);
  }
  if (parsed === null || typeof parsed !== "object") return keepEnds(value, maxChars);
  const stringCap = Math.max(80, Math.min(2000, Math.floor(maxChars / 8)));
  const walk = (node: unknown, depth: number): unknown => {
    if (typeof node === "string") return keepEnds(node, stringCap);
    if (node === null || typeof node !== "object") return node;
    if (depth >= 4) return Array.isArray(node) ? `[… ${node.length} nested items folded …]` : "[… nested object folded …]";
    if (Array.isArray(node)) {
      if (node.length <= 6) return node.map((item) => walk(item, depth + 1));
      const first = node.slice(0, 2).map((item) => walk(item, depth + 1));
      const last = node.slice(-2).map((item) => walk(item, depth + 1));
      return [...first, `…[${node.length - 4} items omitted]…`, ...last];
    }
    const keys = Object.keys(node);
    if (keys.length <= 6) {
      const out: Record<string, unknown> = {};
      for (const key of keys) out[key] = walk((node as Record<string, unknown>)[key], depth + 1);
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const key of keys.slice(0, 3)) out[key] = walk((node as Record<string, unknown>)[key], depth + 1);
    out[`…[${keys.length - 6} keys omitted]…`] = true;
    for (const key of keys.slice(-3)) out[key] = walk((node as Record<string, unknown>)[key], depth + 1);
    return out;
  };
  let text: string;
  try {
    text = JSON.stringify(walk(parsed, 0));
  } catch {
    return keepEnds(value, maxChars);
  }
  return text.length > maxChars ? keepEnds(text, maxChars) : text;
}

export interface CodeRunControl {
  /** Pauses the program's wall clock while an approval or hook waits; call the returned function to resume. */
  pause: () => () => void;
  /** Spends one provider call from the run's `llm()` attempt budget; false when it is exhausted. */
  spendLlmAttempt?: () => boolean;
}

export type CodeApprovalStatus = "not-required" | "allowed" | "denied";

/** Facts one inner tool call reports back through the code bridge. */
export interface CodeToolFacts {
  approval?: CodeApprovalStatus;
  truncated?: boolean;
  backgroundTaskId?: string;
  errorCode?: string;
}

export interface CodeToolOutcome {
  ok: boolean;
  text: string;
  facts?: CodeToolFacts;
  /** Image descriptors this call produced, for programs that select them with `inspect`. */
  images?: Array<{ id: string; name?: string; path?: string }>;
  /** Machine-readable value for `tools.<name>.json(args)`. */
  structured?: unknown;
}

/** One sub-call recorded on the program's result, ordered by its bridge id. */
export interface SubcallFact {
  id: number;
  name: string;
  ok: boolean;
  approval: CodeApprovalStatus;
  truncated: boolean;
  backgroundTaskId?: string;
  errorCode?: string;
}

export interface CodeScriptRoot {
  root: string;
  source?: string;
}

export interface CodeRunOptions {
  workdir: string;
  /** Runs one inner tool call under the session's normal path/policy rules. */
  runTool: (name: string, args: unknown, signal?: AbortSignal, control?: CodeRunControl) => Promise<CodeToolOutcome>;
  signal?: AbortSignal;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Session-scoped JSON values for `store`/`load`; updated when a program finishes, not when it is stopped. */
  store?: Map<string, string>;
  /** Tool names exposed as `tools.<name>`; absent keeps the legacy five file tools. */
  allowedTools?: readonly string[];
  /** Most independent read-only sub-calls running at once (default 4, capped at 16). */
  maxConcurrent?: number;
  /** Sub-call quota scaled by timeoutMs (default 1024 per minute; e.g. 2048 at 120s). */
  maxSubCallsPerMinute?: number;
  /** Total bytes allowed across the parent/child bridge in both directions. */
  bridgeByteBudget?: number;
  /** JSON value visible to the program as `args` (used by saved scripts). */
  args?: unknown;
  /**
   * Finds tools by query while the program runs (`search(query)`); the names it returns are
   * mounted on `tools` for the rest of that run, under the same allowlist as any other call.
   */
  resolveTools?: (request: { query?: string; names?: string[] }) => Promise<string[]>;
  /**
   * Runs one `agent(prompt, opts)` call from inside a program: a foreground sub-agent whose
   * report comes back as text. Absent means the helper is not offered in this run.
   */
  codeAgent?: (prompt: string, options: Record<string, unknown>, signal: AbortSignal, control?: CodeRunControl) => Promise<string>;
  /**
   * Runs one `llm(prompt, opts)` call from inside a program: a single model call with no tools
   * and no history. Absent means the helper is not offered in this run.
   */
  codeLlm?: (prompt: string, options: Record<string, unknown>, signal: AbortSignal, control?: CodeRunControl) => Promise<string>;
}

export interface CodeRunResult {
  ok: boolean;
  text: string;
  /** Sub-calls the program finished successfully, in call order; a failed run names them so they are not redone. */
  completed?: string[];
  /** The result value before shortening, when it was too large to inline; the full text to keep as an artifact. */
  full?: string;
  /** Structured facts for every sub-call, ordered by bridge sub-call id. */
  facts?: SubcallFact[];
  /** True when the program called `inspect(...)` at least once. */
  inspected?: boolean;
  /** Ids of the inner images the program selected with `inspect(...)`. */
  inspectedImages?: string[];
  /** True when captured output, logs, inspections or diagnostics were truncated. */
  outputTruncated?: boolean;
  /** Stable error classification when the run itself stopped (for example a bridge budget overrun). */
  errorCode?: string;
}

export interface ParsedCodeArgumentsOk {
  ok: true;
  code?: string;
  path?: string;
  args?: unknown;
  rationale?: string;
  parallel?: number;
}

export type ParsedCodeArguments = ParsedCodeArgumentsOk | { ok: false; reason: string };

function parsedParallel(value: unknown): { ok: true; parallel?: number } | { ok: false; reason: string } {
  if (value === undefined || value === null) return { ok: true };
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_CONCURRENT_SUBCALLS) {
    return { ok: false, reason: `parallel must be an integer from 1 to ${MAX_CONCURRENT_SUBCALLS}` };
  }
  return { ok: true, parallel: value };
}

/** Reads the `code` tool arguments: inline `code` or a saved `path`, plus optional `args`. */
export function parseCodeArguments(args: unknown): ParsedCodeArguments {
  const row = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
  const rationale = typeof row.rationale === "string" ? row.rationale.trim().slice(0, 300) : undefined;
  const hasCode = typeof row.code === "string";
  const hasPath = typeof row.path === "string";
  if (hasCode && hasPath) return { ok: false, reason: "code accepts either `code` or `path`, not both" };
  const parallel = parsedParallel(row.parallel);
  if (!parallel.ok) return { ok: false, reason: parallel.reason };
  let parsedArgs: unknown;
  if (Object.hasOwn(row, "args") && row.args !== undefined) {
    try {
      if (JSON.stringify(row.args) === undefined) return { ok: false, reason: "args must be JSON-serializable" };
    } catch (err) {
      return { ok: false, reason: `args are not JSON-serializable: ${err instanceof Error ? err.message : String(err)}` };
    }
    parsedArgs = row.args;
  }
  if (hasPath) {
    const rawPath = (row.path as string).trim();
    if (!rawPath) return { ok: false, reason: "path needs the saved script path in `path`" };
    if (rawPath.length > MAX_SCRIPT_PATH_CHARS) return { ok: false, reason: `path may be at most ${MAX_SCRIPT_PATH_CHARS} characters` };
    return {
      ok: true,
      path: rawPath,
      ...(parsedArgs !== undefined ? { args: parsedArgs } : {}),
      ...(rationale ? { rationale } : {}),
      ...(parallel.parallel !== undefined ? { parallel: parallel.parallel } : {}),
    };
  }
  if (!hasCode || !(row.code as string).trim()) return { ok: false, reason: "code needs the JavaScript program in `code`" };
  if ((row.code as string).length > MAX_CODE_CHARS) return { ok: false, reason: `code may be at most ${MAX_CODE_CHARS} characters` };
  return {
    ok: true,
    code: row.code as string,
    ...(parsedArgs !== undefined ? { args: parsedArgs } : {}),
    ...(rationale ? { rationale } : {}),
    ...(parallel.parallel !== undefined ? { parallel: parallel.parallel } : {}),
  };
}

function insideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function normalizedScriptPath(raw: string): { ok: true; relative: string } | { ok: false; reason: string; errorCode: string } {
  if (raw.includes("\0")) return { ok: false, reason: "the script path contains a NUL byte", errorCode: "invalid_path" };
  if (path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith("/") || raw.startsWith("\\") || raw.startsWith("~")) {
    return { ok: false, reason: "the script path must be relative to an allowed script root", errorCode: "outside_root" };
  }
  if (/(^|[\\/])\.\.([\\/]|$)/.test(raw)) {
    return { ok: false, reason: 'the script path may not contain ".."', errorCode: "outside_root" };
  }
  if (process.platform === "win32" && raw.includes(":")) {
    return { ok: false, reason: 'the script path may not contain ":" on Windows', errorCode: "invalid_path" };
  }
  const relative = path.posix.normalize(raw.replace(/\\/g, "/").replace(/^\.\//, ""));
  if (!relative || relative === "." || relative.startsWith("../") || relative === "..") {
    return { ok: false, reason: "the script path is empty or leaves the allowed script root", errorCode: "outside_root" };
  }
  return { ok: true, relative };
}

function allowlistEntries(rootPath: string): { ok: true; entries: Map<string, string> } | { ok: false; reason: string; errorCode: string } {
  const file = path.join(rootPath, SCRIPT_ALLOWLIST_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, entries: new Map() };
    return { ok: false, reason: `could not read the saved-script allowlist: ${err instanceof Error ? err.message : String(err)}`, errorCode: "unreadable_allowlist" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "the saved-script allowlist is not valid JSON", errorCode: "invalid_allowlist" };
  }
  const rows = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>).scripts
    : undefined;
  if (!rows || typeof rows !== "object" || Array.isArray(rows)) {
    return { ok: false, reason: 'the saved-script allowlist needs a "scripts" object', errorCode: "invalid_allowlist" };
  }
  const entries = new Map<string, string>();
  for (const [key, value] of Object.entries(rows as Record<string, unknown>)) {
    const normalized = path.posix.normalize(String(key).replace(/\\/g, "/").replace(/^\.\//, ""));
    if (!normalized || normalized.startsWith("../") || typeof value !== "string") {
      return { ok: false, reason: `the saved-script allowlist entry ${JSON.stringify(key)} is invalid`, errorCode: "invalid_allowlist" };
    }
    entries.set(normalized, value);
  }
  return { ok: true, entries };
}

export type SavedScriptResult =
  | { ok: true; code: string; path: string; root: string; sha256: string }
  | { ok: false; reason: string; errorCode: string };

/**
 * Load a saved script by its path relative to one of the allowed roots. The script must be named
 * in the root's allowlist with its sha256 digest; traversal, absolute paths, symlink escapes and
 * modified content are refused.
 */
export function loadSavedScript(rawPath: string, roots: readonly CodeScriptRoot[]): SavedScriptResult {
  const normalized = normalizedScriptPath(rawPath);
  if (!normalized.ok) return normalized;
  const relative = normalized.relative;
  let sawRoot = false;
  for (const entry of roots) {
    let rootPath: string;
    try {
      rootPath = path.resolve(entry.root);
      if (!fs.statSync(rootPath).isDirectory()) continue;
    } catch {
      continue;
    }
    sawRoot = true;
    const allow = allowlistEntries(rootPath);
    if (!allow.ok) return allow;
    const expected = allow.entries.get(relative);
    if (expected === undefined) continue;
    if (!/^[0-9a-f]{64}$/i.test(expected)) {
      return { ok: false, reason: `the allowlist entry for ${relative} is not a sha256 hex digest`, errorCode: "invalid_allowlist" };
    }
    const lexical = path.resolve(rootPath, ...relative.split("/"));
    if (!insideRoot(rootPath, lexical)) {
      return { ok: false, reason: `saved script "${rawPath}" is outside its allowed script root`, errorCode: "outside_root" };
    }
    let realRoot: string;
    let realFile: string;
    try {
      realRoot = fs.realpathSync.native(rootPath);
      realFile = fs.realpathSync.native(lexical);
    } catch {
      return { ok: false, reason: `saved script "${rawPath}" could not be read`, errorCode: "unreadable" };
    }
    if (!insideRoot(realRoot, realFile)) {
      return { ok: false, reason: `saved script "${rawPath}" resolves outside its allowed script root`, errorCode: "outside_root" };
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(realFile);
    } catch {
      return { ok: false, reason: `saved script "${rawPath}" could not be read`, errorCode: "unreadable" };
    }
    if (!stat.isFile()) {
      return { ok: false, reason: `saved script "${rawPath}" is not a regular file`, errorCode: "unreadable" };
    }
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(realFile);
    } catch (err) {
      return { ok: false, reason: `saved script "${rawPath}" could not be read: ${err instanceof Error ? err.message : String(err)}`, errorCode: "unreadable" };
    }
    if (bytes.length > MAX_CODE_CHARS * 4) {
      return { ok: false, reason: `saved script "${rawPath}" is larger than allowed`, errorCode: "too_large" };
    }
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    if (sha256 !== expected.toLowerCase()) {
      return { ok: false, reason: `saved script "${rawPath}" failed sha256 verification`, errorCode: "sha256_mismatch" };
    }
    const code = bytes.toString("utf8");
    if (code.length > MAX_CODE_CHARS) {
      return { ok: false, reason: `saved script "${rawPath}" may be at most ${MAX_CODE_CHARS} characters`, errorCode: "too_large" };
    }
    return { ok: true, code, path: relative, root: rootPath, sha256 };
  }
  return {
    ok: false,
    reason: sawRoot
      ? `saved script "${rawPath}" is not allowlisted; add it to ${SCRIPT_ALLOWLIST_FILE} with its sha256`
      : `saved script "${rawPath}" is not inside an allowed script root`,
    errorCode: "not_allowlisted",
  };
}

let permissionFlag: Promise<string[] | null> | null = null;

/** The permission-model flag this runtime accepts (checked once per process), or null when none does. */
function probeFlag(execPath: string, env: NodeJS.ProcessEnv, flag: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const probe = spawn(execPath, [flag, "-e", "0"], { env, stdio: "ignore", windowsHide: true });
      const timer = setTimeout(() => { try { probe.kill(); } catch { /* gone */ } resolve(false); }, 4000);
      probe.on("error", () => { clearTimeout(timer); resolve(false); });
      probe.on("close", (code) => { clearTimeout(timer); resolve(code === 0); });
    } catch {
      resolve(false);
    }
  });
}

function childFlags(execPath: string, env: NodeJS.ProcessEnv): Promise<string[] | null> {
  if (permissionFlag) return permissionFlag;
  permissionFlag = (async () => {
    for (const flag of ["--permission", "--experimental-permission"]) {
      if (await probeFlag(execPath, env, flag)) return [flag];
    }
    return null;
  })();
  return permissionFlag;
}

interface ScheduledCall<T> {
  readonly mode: "parallel" | "sequential";
  readonly task: (signal: AbortSignal, control: CodeRunControl) => Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
  readonly controller: AbortController;
  readonly removeAbort?: () => void;
}

/**
 * One program's queue of inner calls: up to the configured limit of read-only calls run together,
 * while a write, edit, bash or unknown tool waits for active calls, runs alone, and blocks later
 * calls until it ends. A sequential call therefore cannot be starved by a stream of parallel
 * reads, and two writes never overlap.
 */
class SubcallScheduler {
  private readonly queue: ScheduledCall<unknown>[] = [];
  private readonly active = new Set<ScheduledCall<unknown>>();
  private closed = false;
  private readonly maxConcurrent: number;

  constructor(
    private readonly control: CodeRunControl,
    maxConcurrent = DEFAULT_MAX_CONCURRENT_SUBCALLS,
  ) {
    this.maxConcurrent = Number.isInteger(maxConcurrent)
      ? Math.min(MAX_CONCURRENT_SUBCALLS, Math.max(1, maxConcurrent))
      : DEFAULT_MAX_CONCURRENT_SUBCALLS;
  }

  run<T>(mode: "parallel" | "sequential", task: (signal: AbortSignal, control: CodeRunControl) => Promise<T>, signal: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new Error("the program has ended"));
    if (signal.aborted) return Promise.reject(new Error("the program was stopped"));
    return new Promise<T>((resolve, reject) => {
      const controller = new AbortController();
      const item: ScheduledCall<T> = { mode, task, resolve, reject, controller };
      if (signal.aborted) {
        reject(new Error("the program was stopped"));
        return;
      }
      const onAbort = (): void => {
        const at = this.queue.indexOf(item as ScheduledCall<unknown>);
        if (at >= 0) this.queue.splice(at, 1);
        controller.abort();
        reject(new Error("the program was stopped"));
        this.pump();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      (item as { removeAbort?: () => void }).removeAbort = () => signal.removeEventListener("abort", onAbort);
      this.queue.push(item as ScheduledCall<unknown>);
      this.pump();
    });
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    for (const item of this.queue.splice(0)) {
      item.removeAbort?.();
      item.controller.abort();
      item.reject(new Error("the program has ended"));
    }
    for (const item of this.active) item.controller.abort();
  }

  /** Whether a sequential call (write, edit, bash or unknown tool) is currently running. */
  private sequentialActive(): boolean {
    for (const item of this.active) {
      if (item.mode === "sequential") return true;
    }
    return false;
  }

  private pump(): void {
    if (this.closed) return;
    for (;;) {
      const next = this.queue[0];
      if (!next) return;
      if (next.mode === "sequential") {
        if (this.active.size > 0) return;
        this.start(this.queue.shift()!);
        return;
      }
      // A running sequential call blocks every later call, including parallel reads enqueued
      // after it already started (not only those queued behind it in order).
      if (this.sequentialActive()) return;
      if (this.active.size >= this.maxConcurrent) return;
      this.start(this.queue.shift()!);
    }
  }

  private start(item: ScheduledCall<unknown>): void {
    this.active.add(item);
    void item.task(item.controller.signal, this.control).then(item.resolve, item.reject).finally(() => {
      item.removeAbort?.();
      this.active.delete(item);
      this.pump();
    });
  }
}

function resolvedAllowedTools(configured: readonly string[] | undefined): Set<string> {
  if (configured === undefined) return new Set(ALLOWED_TOOLS);
  const out = new Set<string>();
  for (const name of configured.slice(0, MAX_ALLOWED_TOOLS)) {
    if (typeof name === "string" && TOOL_NAME_PATTERN.test(name)) out.add(name);
  }
  return out.size > 0 ? out : new Set(ALLOWED_TOOLS);
}

function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

export interface CodeWorkerOptions {
  workdir: string;
  env?: NodeJS.ProcessEnv;
  /** Kill an idle worker after this many milliseconds; defaults to 10 minutes. */
  idleMs?: number;
  /** Tell the model when a stopped or recycled worker cleared its in-memory state. */
  stateNotice?: boolean;
}

interface WorkerChild {
  proc: ReturnType<typeof spawn>;
}

interface ActiveRun {
  onStdout: (chunk: Buffer) => void;
  onStderr: (chunk: Buffer) => void;
  onClose: (code: number | null) => void;
  onError: (err: Error) => void;
  finish: (value: CodeRunResult, kill: boolean) => void;
}

const DEFAULT_IDLE_MS = 10 * 60_000;

/**
 * One resident JavaScript worker for a conversation: the same sandbox context stays alive across
 * `code` calls so the program's `state` object and closures survive between runs, while every run
 * gets fresh output, inspections, tool set and timeout. A timeout, abort, crash or idle recycle
 * kills the process; the next run starts a fresh one and its in-memory state is gone.
 */
export class CodeWorker {
  private child: WorkerChild | null = null;
  private flags: string[] | null = null;
  private active: ActiveRun | null = null;
  private busy: Promise<unknown> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private notice: string | null = null;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly idleMs: number;
  private readonly stateNotice: boolean;

  constructor(options: CodeWorkerOptions) {
    this.env = options.env;
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this.stateNotice = options.stateNotice === true;
  }

  /** Runs one program, waiting for any previous run to finish first. */
  run(code: string, options: CodeRunOptions): Promise<CodeRunResult> {
    if (this.closed) return Promise.resolve({ ok: false, text: "[code] the code worker is closed." });
    const task = this.busy.then(() => this.runOne(code, options), () => this.runOne(code, options));
    this.busy = task.then(() => undefined, () => undefined);
    return task.then((result) => {
      this.armIdle();
      return result;
    }, (err: unknown) => {
      this.armIdle();
      return { ok: false, text: `[code] the code worker failed: ${err instanceof Error ? err.message : String(err)}` };
    });
  }

  /** Stops the resident process; the next run starts a fresh one if the worker is still open. */
  close(): void {
    this.closed = true;
    this.clearIdle();
    if (this.active) this.active.finish({ ok: false, text: "[code] the code worker was closed; the program was stopped." }, true);
    this.killChild();
  }

  private clearIdle(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private armIdle(): void {
    this.clearIdle();
    if (this.closed || !this.child || this.active) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.active || !this.child) return;
      this.killChild();
      if (this.stateNotice) this.notice = "[code] the idle code worker was recycled; its in-memory state was cleared.";
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  private killChild(): void {
    const entry = this.child;
    this.child = null;
    if (!entry) return;
    try { entry.proc.kill(); } catch { /* gone */ }
  }

  private async ensureChild(options: CodeRunOptions): Promise<{ entry: WorkerChild } | { error: string }> {
    if (this.child) return { entry: this.child };
    const env: NodeJS.ProcessEnv = {
      ...(this.env ?? options.env ?? {}),
      ELECTRON_RUN_AS_NODE: "1",
      NODE_OPTIONS: "",
    };
    if (this.flags === null) {
      const flags = await childFlags(process.execPath, env);
      if (flags === null) {
        return { error: "[code] this runtime does not offer Node's permission model; refusing to run the program." };
      }
      this.flags = flags;
    }
    let proc: ReturnType<typeof spawn>;
    try {
      // The child has no filesystem access of its own (tools run in the host); starting it in the
      // temp folder keeps the project folder free to move or delete while the worker is resident.
      proc = spawn(process.execPath, [...this.flags, "--max-old-space-size=256", "-e", BOOTSTRAP], {
        cwd: os.tmpdir(),
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      return { error: `[code] could not start the program: ${err instanceof Error ? err.message : String(err)}` };
    }
    const entry: WorkerChild = { proc };
    this.child = entry;
    // The worker is a conversation-scoped service, not a reason for the host process to stay
    // alive: unref it and its pipes, and the child exits on its own when stdin closes. The pipe
    // streams are Sockets at runtime (they carry unref) even though their static type is Stream.
    const unref = (stream: unknown): void => {
      try { (stream as { unref?: () => void } | null)?.unref?.(); } catch { /* already gone */ }
    };
    proc.unref();
    unref(proc.stdin);
    unref(proc.stdout);
    unref(proc.stderr);
    proc.stdout?.on("data", (chunk: Buffer) => {
      if (this.child !== entry) return;
      this.active?.onStdout(chunk);
    });
    proc.stderr?.on("data", (chunk: Buffer) => {
      if (this.child !== entry) return;
      this.active?.onStderr(chunk);
    });
    proc.stdin?.on("error", () => { /* a program that exits early closes its pipe */ });
    proc.on("error", (err) => {
      if (this.child !== entry) return;
      if (this.active) this.active.onError(err);
      else {
        this.child = null;
        if (this.stateNotice) this.notice = "[code] the code worker failed to start; its in-memory state was cleared.";
      }
    });
    proc.on("close", (code) => {
      if (this.child !== entry) return;
      this.child = null;
      if (this.active) this.active.onClose(code);
      else if (!this.closed && this.stateNotice) {
        this.notice = "[code] the code worker exited; its in-memory state was cleared.";
      }
    });
    return { entry };
  }

  private async runOne(code: string, options: CodeRunOptions): Promise<CodeRunResult> {
  if (this.closed) return { ok: false, text: "[code] the code worker is closed." };
  if (options.signal?.aborted) return { ok: false, text: "[code] the turn was interrupted before the program started." };
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  let argsJson: string | undefined;
  if (options.args !== undefined) {
    try {
      argsJson = JSON.stringify(options.args);
    } catch (err) {
      return { ok: false, text: `[code] arguments are not JSON-serializable: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  const allowedTools = resolvedAllowedTools(options.allowedTools);
  const maxConcurrent = boundedInt(options.maxConcurrent, DEFAULT_MAX_CONCURRENT_SUBCALLS, 1, MAX_CONCURRENT_SUBCALLS);
  const maxSubCallsPerMinute = boundedInt(options.maxSubCallsPerMinute, DEFAULT_MAX_SUBCALLS_PER_MINUTE, 1, 100_000);
  const maxSubCalls = Math.max(1, Math.floor((timeoutMs * maxSubCallsPerMinute) / 60_000));
  const bridgeBudget = boundedInt(options.bridgeByteBudget, DEFAULT_BRIDGE_BYTES, 1024, MAX_BRIDGE_BYTES);
  const spawned = await this.ensureChild(options);
  if ("error" in spawned) return { ok: false, text: spawned.error };
  this.clearIdle();
  const entry = spawned.entry;
  const child = entry.proc;
  const notice = this.notice;
  this.notice = null;
  return new Promise<CodeRunResult>((resolve) => {
    // Each program has its own abort scope: a timeout or interruption stops inner tool calls too.
    const runAbort = new AbortController();
    let settled = false;
    let buffer = "";
    let stderr = "";
    let logs: string[] = [];
    let logsTruncated = false;
    let inspections: string[] = [];
    let inspectionsTruncated = false;
    let searches: string[] = [];
    let searchesTruncated = false;
    let agentCalls = 0;
    let llmCalls = 0;
    let llmAttempts = 0;
    let totalSubCalls = 0;
    let helperStopped = "";
    let inspected = false;
    let inspectedImages: string[] = [];
    let result: { ok: boolean; value?: string; error?: string } | null = null;
    /** Values written by this program; committed only when the program reports its own result. */
    const staged = new Map<string, string>();
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let remainingMs = timeoutMs;
    let timerStartedAt = Date.now();
    let pauseDepth = 0;
    /** Bytes crossing the bridge in both directions, capped by the budget below. */
    let bridgeBytes = 0;
    let nextOrder = 1;
    /** Inner calls that already finished successfully, with their invocation order. */
    const completed: Array<{ order: number; label: string }> = [];
    const subcallFacts: Array<{ order: number; fact: SubcallFact }> = [];
    const orderedCompleted = (): string[] => [...completed].sort((a, b) => a.order - b.order).map((row) => row.label);
    const orderedFacts = (): SubcallFact[] => [...subcallFacts].sort((a, b) => a.order - b.order).map((row) => row.fact);
    /** Model-visible sub-call facts omit only the default approval and non-truncated fields. */
    const compactFacts = (facts: SubcallFact[]): Array<Record<string, unknown>> => facts.map((fact) => ({
      id: fact.id,
      name: fact.name,
      ok: fact.ok,
      ...(fact.approval !== "allowed" ? { approval: fact.approval } : {}),
      ...(fact.truncated ? { truncated: true } : {}),
      ...(fact.backgroundTaskId ? { backgroundTaskId: fact.backgroundTaskId } : {}),
      ...(fact.errorCode ? { errorCode: fact.errorCode } : {}),
    }));
    const completedText = (): string => {
      const rows = orderedCompleted();
      if (rows.length === 0) return "";
      const shown = rows.slice(0, 50);
      const more = rows.length - shown.length;
      return `\n[completed] ${rows.length} sub-call(s) already done; do not redo them:\n${shown.map((row) => `- ${row}`).join("\n")}${more > 0 ? `\n- … ${more} more` : ""}`;
    };
    const withCompleted = (text: string): string => text.includes("[completed]") ? text : `${text}${completedText()}`;
    const clearTimer = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
    };
    const control: CodeRunControl = {
      pause: () => {
        if (settled) return () => {};
        if (pauseDepth === 0) {
          clearTimer();
          remainingMs = Math.max(0, remainingMs - (Date.now() - timerStartedAt));
        }
        pauseDepth += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          pauseDepth = Math.max(0, pauseDepth - 1);
          if (pauseDepth === 0 && !settled) {
            if (remainingMs <= 0) onTimeout();
            else armTimer();
          }
        };
      },
      spendLlmAttempt: () => {
        if (llmAttempts >= MAX_CODE_LLM_ATTEMPTS) return false;
        llmAttempts += 1;
        return true;
      },
    };
    const scheduler = new SubcallScheduler(control, maxConcurrent);
    const finish = (value: CodeRunResult, kill = true): void => {
      if (settled) return;
      settled = true;
      clearTimer();
      scheduler.stop();
      options.signal?.removeEventListener("abort", onAbort);
      if (!runAbort.signal.aborted) runAbort.abort();
      if (kill) this.killChild();
      this.active = null;
      const facts = orderedFacts();
      const base = !value.facts && facts.length > 0 ? { ...value, facts } : value;
      const withFacts = completed.length > 0 && !base.ok
        ? { ...base, text: withCompleted(base.text), completed: orderedCompleted() }
        : base;
      let text = withFacts.text;
      if (kill && this.stateNotice && !/state was cleared|state was lost/.test(text) && !/worker was closed/.test(text)) {
        text += "\n[code] The code worker was restarted; in-memory state was cleared.";
      }
      if (notice && !text.includes(notice)) text += `\n${notice}`;
      resolve(text === withFacts.text ? withFacts : { ...withFacts, text });
    };
    const bridgeBudgetText = `[code] the bridge byte budget (${bridgeBudget} bytes) was exceeded; the program was stopped.`;
    const exceedBridgeBudget = (): void => finish({
      ok: false,
      text: bridgeBudgetText,
      errorCode: "bridge_budget_exceeded",
    });
    const onTimeout = (): void => finish({ ok: false, text: `[code] the program did not finish within ${Math.round(timeoutMs / 1000)}s and was stopped.` });
    const armTimer = (): void => {
      if (settled) return;
      timerStartedAt = Date.now();
      timeoutTimer = setTimeout(onTimeout, Math.max(0, remainingMs));
    };
    const onAbort = (): void => finish({ ok: false, text: "[code] the turn was interrupted; the program was stopped." });
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) { onAbort(); return; }
    armTimer();

    const writeToChild = (line: string): boolean => {
      if (settled) return false;
      const bytes = Buffer.byteLength(line, "utf8");
      if (bridgeBytes + bytes > bridgeBudget) {
        exceedBridgeBudget();
        return false;
      }
      bridgeBytes += bytes;
      try {
        child.stdin?.write(line);
        return true;
      } catch {
        return false;
      }
    };

    const format = (): CodeRunResult => {
      const head: string[] = [];
      if (result?.ok) head.push("[code] done");
      else head.push(`[code] failed: ${result?.error ?? "the program ended without a result"}`);
      if (logs.length > 0) head.push(`[console]\n${logs.join("\n")}`);
      if (inspections.length > 0) head.push(`[inspect]\n${inspections.join("\n")}`);
      if (searches.length > 0) head.push(`[search]\n${searches.join("\n")}`);
      const facts = orderedFacts();
      if (facts.length > 0) head.push(`[subcalls]\n${JSON.stringify(compactFacts(facts))}`);
      const tail = result?.ok ? [] : [completedText().trim()].filter(Boolean);
      const value = result?.value ?? "";
      const build = (shown: string): string => [...head, ...(shown ? [`[result]\n${shown}`] : []), ...tail].join("\n");
      let text = build(value);
      let full: string | undefined;
      let outputTruncated = logsTruncated || inspectionsTruncated || searchesTruncated;
      if (text.length > MAX_OUTPUT_CHARS) {
        full = text;
        outputTruncated = true;
        const room = Math.max(1000, MAX_OUTPUT_CHARS - (text.length - value.length) - 80);
        text = build(value ? shortenStructured(value, room) : "");
        if (text.length > MAX_OUTPUT_CHARS) text = keepEnds(text, MAX_OUTPUT_CHARS);
      }
      return {
        ok: Boolean(result?.ok),
        text,
        ...(full ? { full } : {}),
        ...(outputTruncated ? { outputTruncated: true } : {}),
        ...(facts.length > 0 ? { facts } : {}),
        ...(inspected ? { inspected: true, inspectedImages: inspectedImages.slice() } : {}),
      };
    };

    const handleLine = (line: string): void => {
      if (settled || !line.trim()) return;
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(line) as Record<string, unknown>; } catch {
        // A raw write from the program is output, not protocol.
        if (logs.length < MAX_LOG_LINES) {
          if (line.length > 2000) {
            logs.push(line.slice(0, 2000));
            logsTruncated = true;
          } else {
            logs.push(line);
          }
        } else {
          logsTruncated = true;
        }
        return;
      }
      if (msg.type === "call") {
        const id = msg.id;
        const name = typeof msg.name === "string" ? msg.name : "";
        const order = nextOrder++;
        const callId = typeof id === "number" && Number.isInteger(id) && id > 0 ? id : order;
        const reply = (payload: Record<string, unknown>): void => {
          if (settled) return;
          writeToChild(`${JSON.stringify(payload)}\n`);
        };
        if (name === CODE_AGENT_CALL || name === CODE_LLM_CALL) {
          const helper = name === CODE_AGENT_CALL ? "agent" : "llm";
          const args = msg.args && typeof msg.args === "object" && !Array.isArray(msg.args)
            ? msg.args as Record<string, unknown>
            : {};
          const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
          if (!prompt) {
            reply({ id, ok: false, error: `${helper}(prompt) needs a non-empty prompt` });
            return;
          }
          const callback = helper === "agent" ? options.codeAgent : options.codeLlm;
          if (!callback) {
            reply({ id, ok: false, error: `${helper}() is not available in this session` });
            return;
          }
          if (helperStopped) {
            reply({ id, ok: false, error: `${helper}() was not started: an earlier call hit a limit (${helperStopped})` });
            return;
          }
          const limit = helper === "agent" ? MAX_CODE_AGENT_CALLS : MAX_CODE_LLM_CALLS;
          const used = helper === "agent" ? agentCalls : llmCalls;
          if (used >= limit) {
            reply({ id, ok: false, error: `this code run may call ${helper}() at most ${limit} times` });
            return;
          }
          if (helper === "agent") agentCalls += 1;
          else llmCalls += 1;
          const helperOptions = args.options && typeof args.options === "object" && !Array.isArray(args.options)
            ? args.options as Record<string, unknown>
            : {};
          void callback(prompt.slice(0, 60_000), helperOptions, runAbort.signal, control)
            .then((text) => { reply({ id, ok: true, text: String(text ?? "") }); })
            .catch((err: unknown) => {
              const message = err instanceof Error ? err.message : String(err);
              if (isRateLimitFailure(err, message)) helperStopped = message.slice(0, 200);
              reply({ id, ok: false, error: message });
            });
          return;
        }
        if (name === TOOL_SEARCH_CALL) {
          const args = msg.args && typeof msg.args === "object" && !Array.isArray(msg.args)
            ? msg.args as Record<string, unknown>
            : {};
          if (!options.resolveTools) {
            reply({ id, ok: false, error: "search is not available in this session" });
            return;
          }
          const query = typeof args.query === "string" ? args.query.trim() : "";
          if (!query) {
            reply({ id, ok: false, error: "search needs a query" });
            return;
          }
          void options.resolveTools({ query })
            .then((names) => {
              const proposed = Array.isArray(names)
                ? names.filter((row): row is string => typeof row === "string" && TOOL_NAME_PATTERN.test(row)).slice(0, 32)
                : [];
              const accepted: string[] = [];
              for (const toolName of proposed) {
                if (allowedTools.has(toolName)) {
                  accepted.push(toolName);
                  continue;
                }
                if (allowedTools.size >= CODE_INNER_TOOL_LIMIT) continue;
                // Mount it for this run before the reply lands: the program's next statement
                // calls it, so the tool set grows inside the same run.
                allowedTools.add(toolName);
                accepted.push(toolName);
              }
              reply({ id, ok: true, text: JSON.stringify(accepted) });
            })
            .catch((err: unknown) => {
              reply({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
            });
          return;
        }
        if (name === STORE_LOAD || name === STORE_WRITE) {
          const args = msg.args && typeof msg.args === "object" && !Array.isArray(msg.args)
            ? msg.args as Record<string, unknown>
            : {};
          const key = typeof args.key === "string" ? args.key : "";
          if (!options.store) {
            reply({ id, ok: false, error: "store and load are not available in this session" });
            return;
          }
          if (!key.trim() || key.length > MAX_STORE_KEY_CHARS || /[\u0000-\u001f\u007f]/.test(key)) {
            reply({ id, ok: false, error: `store key must be 1-${MAX_STORE_KEY_CHARS} printable characters` });
            return;
          }
          if (name === STORE_LOAD) {
            const valueJson = staged.get(key) ?? options.store.get(key);
            if (valueJson === undefined) {
              reply({ id, ok: true, text: JSON.stringify({ found: false }) });
            } else {
              try {
                reply({ id, ok: true, text: JSON.stringify({ found: true, value: JSON.parse(valueJson) }) });
              } catch {
                reply({ id, ok: false, error: "the stored value is unreadable" });
              }
            }
            return;
          }
          if (!("value" in args) || args.value === undefined) {
            reply({ id, ok: false, error: "store needs a JSON-serializable value" });
            return;
          }
          let valueJson: string;
          try {
            valueJson = JSON.stringify(args.value);
          } catch (err) {
            reply({ id, ok: false, error: `store value is not JSON-serializable: ${err instanceof Error ? err.message : String(err)}` });
            return;
          }
          if (valueJson === undefined || valueJson.length > MAX_STORE_VALUE_CHARS) {
            reply({ id, ok: false, error: `store value must be JSON and at most ${MAX_STORE_VALUE_CHARS} characters` });
            return;
          }
          if (!staged.has(key) && !options.store.has(key) && options.store.size + staged.size >= MAX_STORE_KEYS) {
            reply({ id, ok: false, error: `a session may keep at most ${MAX_STORE_KEYS} stored values` });
            return;
          }
          staged.set(key, valueJson);
          reply({ id, ok: true, text: "" });
          return;
        }
        if (!allowedTools.has(name)) {
          reply({ id, ok: false, error: `tool ${name} is not available inside code` });
          return;
        }
        totalSubCalls += 1;
        if (totalSubCalls > maxSubCalls) {
          finish({
            ok: false,
            errorCode: "subcall-limit",
            text: `[code] exceeded its limit of ${maxSubCalls} tool calls (${maxSubCallsPerMinute} per minute of its ${Math.round(timeoutMs / 1000)}s timeout); call ${totalSubCalls} was not dispatched. The program may contain a runaway loop; check termination or split the work into smaller code calls.`,
          }, true);
          return;
        }
        const mode = PARALLEL_TOOLS.has(name) ? "parallel" : "sequential";
        void scheduler.run(mode, (signal, runControl) => options.runTool(name, msg.args ?? {}, signal, runControl), runAbort.signal)
          .then((outcome) => {
            if (outcome.ok) {
              let args = "";
              try { args = JSON.stringify(msg.args ?? {}).slice(0, 120); } catch { args = "?"; }
              completed.push({ order, label: `${name}(${args})` });
            }
            const reported = outcome.facts ?? {};
            const fact: SubcallFact = {
              id: callId,
              name,
              ok: outcome.ok,
              approval: reported.approval ?? "not-required",
              truncated: reported.truncated === true,
              ...(reported.backgroundTaskId ? { backgroundTaskId: reported.backgroundTaskId } : {}),
              ...(reported.errorCode
                ? { errorCode: reported.errorCode }
                : outcome.ok ? {} : { errorCode: "tool-failed" }),
            };
            subcallFacts.push({ order, fact });
            reply({
              id,
              ok: outcome.ok,
              text: outcome.text,
              ...(outcome.images && outcome.images.length > 0 ? { images: outcome.images } : {}),
              ...(outcome.structured !== undefined ? { structured: outcome.structured } : {}),
              ...(Object.keys(reported).length > 0 ? { facts: reported } : {}),
              ...(outcome.ok ? {} : { error: outcome.text }),
            });
          }).catch((err: unknown) => {
            const failure = err instanceof Error ? err.message : String(err);
            const errFacts = {
              approval: "not-required" as const,
              truncated: false,
              errorCode: "tool-cancelled",
            };
            subcallFacts.push({
              order,
              fact: {
                id: callId,
                name,
                ok: false,
                ...errFacts,
              },
            });
            reply({ id, ok: false, error: failure, facts: errFacts });
          });
        return;
      }
      if (msg.type === "result") {
        result = {
          ok: msg.ok === true,
          ...(typeof msg.value === "string" ? { value: msg.value } : {}),
          ...(typeof msg.error === "string" ? { error: msg.error } : {}),
        };
        if (Array.isArray(msg.logs)) {
          const allLogs = msg.logs.filter((row): row is string => typeof row === "string");
          if (allLogs.length > MAX_LOG_LINES) logsTruncated = true;
          logs = allLogs.slice(0, MAX_LOG_LINES);
        }
        if (msg.logsTruncated === true) logsTruncated = true;
        if (Array.isArray(msg.inspections)) {
          const allInspections = msg.inspections.filter((row): row is string => typeof row === "string");
          if (allInspections.length > MAX_LOG_LINES) inspectionsTruncated = true;
          inspections = allInspections.slice(0, MAX_LOG_LINES);
        }
        if (msg.inspectionsTruncated === true) inspectionsTruncated = true;
        inspected = msg.inspected === true;
        if (Array.isArray(msg.searches)) {
          const allSearches = msg.searches.filter((row): row is string => typeof row === "string");
          if (allSearches.length > MAX_LOG_LINES) searchesTruncated = true;
          searches = allSearches.slice(0, MAX_LOG_LINES);
        }
        if (msg.searchesTruncated === true) searchesTruncated = true;
        inspectedImages = Array.isArray(msg.inspectedImages)
          ? msg.inspectedImages.filter((row): row is string => typeof row === "string").slice(0, MAX_LOG_LINES)
          : [];
        // The program reached its own result (returned or threw): keep what it stored. A stop,
        // timeout or crash never gets here, so partial state is discarded.
        if (options.store && staged.size > 0) {
          for (const [key, value] of staged) options.store.set(key, value);
          staged.clear();
        }
        // The worker stays alive for the next run; this run's result is complete now.
        finish(format(), false);
      }
    };
    const restartNote = (text: string): string => this.stateNotice && !/state was cleared|state was lost/.test(text)
      ? `${text}\n[code] The code worker exited; in-memory state was cleared.`
      : text;
    this.active = {
      onStdout: (chunk: Buffer) => {
        if (settled) return;
        if (bridgeBytes + chunk.length > bridgeBudget) {
          exceedBridgeBudget();
          return;
        }
        bridgeBytes += chunk.length;
        buffer += chunk.toString("utf8");
        if (buffer.length > MAX_OUTPUT_CHARS * 24) {
          finish({ ok: false, text: "[code] the program produced far more output than allowed and was stopped." }, true);
          return;
        }
        for (;;) {
          if (settled) break;
          const at = buffer.indexOf("\n");
          if (at < 0) break;
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + 1);
          handleLine(line);
        }
      },
      onStderr: (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4000); },
      onClose: (code) => {
        if (settled) return;
        if (result !== null || buffer.trim()) {
          if (buffer.trim()) handleLine(buffer);
          if (result !== null) { finish(format(), false); return; }
        }
        const detail = stderr.trim() || `exit ${code ?? "none"}`;
        finish({ ok: false, text: restartNote(`[code] the program ended before reporting a result: ${detail.slice(0, 600)}`) }, false);
      },
      onError: (err) => finish({ ok: false, text: restartNote(`[code] could not start the program: ${err.message}`) }, true),
      finish: (value, kill) => finish(value, kill),
    };
    try {
      const line = `${JSON.stringify({
        type: "run",
        code,
        toolNames: [...allowedTools],
        ...(argsJson !== undefined ? { argsJson } : {}),
      })}\n`;
      if (!writeToChild(line)) return;
    } catch (err) {
      finish({ ok: false, text: `[code] could not send the program: ${err instanceof Error ? err.message : String(err)}` }, true);
    }
  });
  }
}

/** Run one JavaScript program; inner tool calls go through `runTool`. */
export async function runCodeProgram(code: string, options: CodeRunOptions): Promise<CodeRunResult> {
  const worker = new CodeWorker({ workdir: options.workdir, env: options.env });
  try {
    return await worker.run(code, options);
  } finally {
    worker.close();
  }
}
