// Pure helpers for scripts/android/journey.mjs (no adb, no I/O) so they can be unit-tested without an emulator:
// `am start -W` output, logcat parsing and the failure scan, and the Chrome DevTools target list.
// Tests: node --test scripts/android/journey-lib.test.mjs

export const PKG = "com.projectteamforyou.autoflow";
/** Capacitor serves the app from https://localhost (capacitor.config.json: server.androidScheme). */
export const APP_ORIGIN = "https://localhost";

/** `am start -W` → { status, totalTime, waitTime } (ms; null when the line is missing). */
export function parseAmStart(out) {
  const num = (re) => {
    const m = re.exec(out ?? "");
    return m ? +m[1] : null;
  };
  return {
    status: /Status:\s*(\w+)/.exec(out ?? "")?.[1] ?? null,
    totalTime: num(/TotalTime:\s*(\d+)/),
    waitTime: num(/WaitTime:\s*(\d+)/),
  };
}

/** One `logcat -v threadtime` line → { time, pid, tid, level, tag, msg } or null. */
export function parseLogcatLine(line) {
  const m = /^(\d\d-\d\d \d\d:\d\d:\d\d\.\d+)\s+(\d+)\s+(\d+)\s+([VDIWEFA])\s+(.*?)\s*:\s?(.*)$/.exec(line);
  return m ? { time: m[1], pid: +m[2], tid: +m[3], level: m[4], tag: m[5], msg: m[6] } : null;
}

/**
 * Console messages that come from Capacitor itself, not from AutoFlow, and are known to be harmless. Each one is
 * explained in docs (keep this list short: anything else from the page fails the journey).
 *  - SystemBars (Capacitor 8) injects the safe-area CSS variables on every insets change; the first ones can run
 *    before the document exists and land in its own try/catch. Later injections succeed.
 */
export const KNOWN_CONSOLE_NOISE = [/Error injecting safe area CSS: TypeError/];

/**
 * Everything in a logcat dump that fails the journey:
 *  - fatal:   a Java crash (FATAL EXCEPTION / "Process: <pkg>") or a native crash (Fatal signal) of the app
 *  - anr:     "ANR in <pkg>" (from system_server)
 *  - deadThread: a message posted to a quit Handler in the app ("sending message to a Handler on a dead thread"),
 *             the signature of a destroyed activity's WebView still calling Capacitor plugins
 *  - console: a console error from the app's WebView (Capacitor/Console, level E), minus [allow] patterns
 * [pids] limits the per-process checks to the app (an empty set = any process whose lines name the package).
 */
/** "MM-DD hh:mm:ss.mmm" → milliseconds within the year (enough to compare lines of one dump). */
export function logcatMs(time) {
  const m = /^(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\.(\d+)$/.exec(time ?? "");
  if (!m) return NaN;
  const [, mo, d, h, mi, s, ms] = m.map(Number);
  return ((((mo * 31 + d) * 24 + h) * 60 + mi) * 60 + s) * 1000 + Number(String(m[6]).padEnd(3, "0").slice(0, 3));
}

/**
 * A plugin call the destroyed page had already sent when its WebView went away reaches the quit bridge thread a
 * moment later (one "dead thread" warning right after "App destroyed"). That message is the old page's last; a
 * zombie WebView keeps calling for seconds (1.3.2: 2.5 s and 3.2 s later), so only this short window is excused.
 */
export const DEAD_THREAD_GRACE_MS = 1500;

export function scanLogcat(text, { pkg = PKG, pids = new Set(), allow = KNOWN_CONSOLE_NOISE, graceMs = DEAD_THREAD_GRACE_MS } = {}) {
  const issues = [];
  const lines = String(text ?? "").split(/\r?\n/);
  const ours = (l) => (pids.size ? pids.has(l.pid) : true);
  let lastDestroyed = -Infinity;
  for (let i = 0; i < lines.length; i++) {
    const l = parseLogcatLine(lines[i]);
    if (!l) continue;
    if (l.tag === "AndroidRuntime" && l.msg.startsWith("FATAL EXCEPTION")) {
      // the next lines name the process: "Process: <pkg>, PID: n"
      const next = lines.slice(i + 1, i + 4).map(parseLogcatLine).find((n) => n && n.tag === "AndroidRuntime" && n.msg.startsWith("Process:"));
      if ((next && next.msg.includes(pkg)) || (!next && pids.has(l.pid))) issues.push({ kind: "fatal", line: lines[i], detail: next?.msg ?? "" });
      continue;
    }
    if (l.tag === "libc" && /Fatal signal/.test(l.msg) && (pids.has(l.pid) || l.msg.includes(pkg))) {
      issues.push({ kind: "fatal", line: lines[i] });
      continue;
    }
    if (new RegExp(`ANR in ${pkg.replace(/\./g, "\\.")}\\b`).test(l.msg)) {
      issues.push({ kind: "anr", line: lines[i] });
      continue;
    }
    if (l.tag === "Capacitor" && l.msg === "App destroyed" && ours(l)) {
      lastDestroyed = logcatMs(l.time);
      continue;
    }
    if (/sending message to a Handler on a dead thread/.test(l.msg) && ours(l) && pids.size) {
      // one warning is followed by its exception line ("java.lang.IllegalStateException: Handler … dead thread"): count once
      const late = !(logcatMs(l.time) - lastDestroyed <= graceMs);
      if (!l.msg.startsWith("java.lang.IllegalStateException") && late) issues.push({ kind: "deadThread", line: lines[i] });
      continue;
    }
    if (l.tag === "Capacitor/Console" && l.level === "E" && ours(l)) {
      if (allow.some((re) => re.test(l.msg))) continue;
      issues.push({ kind: "console", line: lines[i] });
    }
  }
  return issues;
}

/** Lines logged by the app's process(es) that are worth reading in the report even when they do not fail it. */
export function countAppEvents(text, pids) {
  const c = { appDestroyed: 0, appStarted: 0, destroyedWebViewCalls: 0 };
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const l = parseLogcatLine(raw);
    if (!l || (pids.size && !pids.has(l.pid))) continue;
    if (l.tag === "Capacitor" && l.msg === "App destroyed") c.appDestroyed++;
    if (l.tag === "Capacitor" && l.msg === "Starting BridgeActivity") c.appStarted++;
    if (/destroyed WebView/i.test(l.msg)) c.destroyedWebViewCalls++;
  }
  return c;
}

/** The DevTools `/json/list` entries that are pages (one per live WebView document). */
export function pageTargets(list) {
  return (Array.isArray(list) ? list : []).filter((t) => t && t.type === "page");
}

/** Pages that run the app (served from [origin]); a destroyed WebView's page is gone from the list. */
export function appPages(list, origin = APP_ORIGIN) {
  return pageTargets(list).filter((t) => typeof t.url === "string" && (t.url === origin || t.url.startsWith(`${origin}/`)));
}

/** Short one-line description of a target list for failure messages. */
export function describeTargets(list) {
  const pages = pageTargets(list);
  if (!pages.length) return "no page targets";
  return pages.map((t) => `${t.id?.slice(0, 8) ?? "?"} ${t.url}${t.attached ? " (attached)" : ""}`).join(" | ");
}

/** A Runtime.exceptionThrown / Runtime.consoleAPICalled(error) CDP event → a readable line, or null if not an error. */
export function cdpErrorText(method, params) {
  if (method === "Runtime.exceptionThrown") {
    const d = params?.exceptionDetails ?? {};
    const where = d.url ? ` (${d.url}:${(d.lineNumber ?? 0) + 1})` : "";
    return `uncaught: ${d.exception?.description ?? d.text ?? "exception"}${where}`;
  }
  if (method === "Runtime.consoleAPICalled" && (params?.type === "error" || params?.type === "assert")) {
    const text = (params.args ?? []).map((a) => (a.value !== undefined ? String(a.value) : a.description ?? a.type)).join(" ");
    return `console.${params.type}: ${text}`;
  }
  return null;
}

/** Package of the activity in front, from `dumpsys activity activities` ("topResumedActivity", older: "mResumedActivity"). */
export function resumedPackage(dump) {
  const m = /\b(?:topResumedActivity|mResumedActivity|ResumedActivity)[=:]\s*ActivityRecord\{\S+ u\d+ ([\w.]+)\//.exec(dump ?? "");
  return m ? m[1] : null;
}

/** AutoFlow's accessibility service as Android stores it in `enabled_accessibility_services`. */
export const A11Y_SERVICE = `${PKG}/${PKG}.a11y.AutoFlowAccessibilityService`;

/** The `enabled_accessibility_services` setting ("a/b:c/d", "null" when unset) with [service] added or removed. */
export function toggleService(setting, on, service = A11Y_SERVICE) {
  const rest = String(setting ?? "").trim().split(":").filter((s) => s && s !== "null" && s !== service);
  return (on ? [...rest, service] : rest).join(":");
}

/** Minimal argv parser: --key value / --flag. */
export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[a.slice(2)] = next;
      i++;
    } else out[a.slice(2)] = "true";
  }
  return out;
}
