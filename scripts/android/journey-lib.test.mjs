// node --test scripts/android/journey-lib.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  A11Y_SERVICE, APP_ORIGIN, appPages, cdpErrorText, countAppEvents, describeTargets, pageTargets, parseAmStart, parseArgs, parseLogcatLine, resumedPackage,
  scanLogcat, toggleService,
} from "./journey-lib.mjs";

// Real lines from the 1.3.2 emulator smoke logcat (run 49247987851), app pid 2413.
const REAL = `12-14 08:55:18.344  2413  2413 D Capacitor: App paused
12-14 08:55:18.362  2413  2413 D Capacitor: App destroyed
12-14 08:55:18.451  2413  2413 D Capacitor: Starting BridgeActivity
12-14 08:55:19.318  2413  2413 E Capacitor/Console: File: https://localhost/ - Line 1 - Msg: Uncaught TypeError: Cannot read properties of undefined (reading 'triggerEvent')
12-14 08:55:19.340  2413  2413 E Capacitor/Console: File:  - Line 6 - Msg: Error injecting safe area CSS: TypeError: Cannot read properties of null (reading 'style')
12-14 08:55:20.808  2413  2413 I Capacitor/Console: File:  - Line 349 - Msg: [object Object]
12-14 08:55:20.817  2413  2413 W MessageQueue: Handler (android.os.Handler) {8530b88} sending message to a Handler on a dead thread
12-14 08:55:20.817  2413  2413 W MessageQueue: java.lang.IllegalStateException: Handler (android.os.Handler) {8530b88} sending message to a Handler on a dead thread
12-14 08:55:04.654   561   592 E AppWidgetManager: java.lang.IllegalStateException: User 0 must be unlocked for widgets to be available`;

test("parseAmStart reads status and times", () => {
  const out = "Starting: Intent { cmp=com.projectteamforyou.autoflow/.MainActivity }\nStatus: ok\nLaunchState: COLD\nActivity: com.projectteamforyou.autoflow/.MainActivity\nTotalTime: 1234\nWaitTime: 1240\nComplete\n";
  assert.deepEqual(parseAmStart(out), { status: "ok", totalTime: 1234, waitTime: 1240 });
  assert.deepEqual(parseAmStart(""), { status: null, totalTime: null, waitTime: null });
});

test("parseLogcatLine splits threadtime lines, tags with slashes and spaces", () => {
  const l = parseLogcatLine("12-14 08:55:19.340  2413  2413 E Capacitor/Console: File:  - Line 6 - Msg: x: y");
  assert.deepEqual(l, { time: "12-14 08:55:19.340", pid: 2413, tid: 2413, level: "E", tag: "Capacitor/Console", msg: "File:  - Line 6 - Msg: x: y" });
  assert.equal(parseLogcatLine("12-14 08:55:04.634   561   561 E DisplayPowerController2[0]: failed").tag, "DisplayPowerController2[0]");
  assert.equal(parseLogcatLine("--------- beginning of main"), null);
});

test("scanLogcat flags the zombie WebView's dead-thread calls once each and the app's console errors", () => {
  const issues = scanLogcat(REAL, { pids: new Set([2413]) });
  assert.deepEqual(issues.map((i) => i.kind), ["console", "deadThread"]);
  assert.match(issues[0].line, /triggerEvent/);
  // the SystemBars safe-area noise is allowed; the system_server exception is not ours
});

test("scanLogcat ignores other processes and finds crashes and ANRs", () => {
  const log = [
    "12-14 09:00:00.000  999  999 E Capacitor/Console: File: x - Line 1 - Msg: other app",
    "12-14 09:00:00.000  999  999 W MessageQueue: Handler (android.os.Handler) {1} sending message to a Handler on a dead thread",
    "12-14 09:00:01.000  2413  2413 E AndroidRuntime: FATAL EXCEPTION: main",
    "12-14 09:00:01.000  2413  2413 E AndroidRuntime: Process: com.projectteamforyou.autoflow, PID: 2413",
    "12-14 09:00:01.000  777  777 E AndroidRuntime: FATAL EXCEPTION: main",
    "12-14 09:00:01.000  777  777 E AndroidRuntime: Process: com.example.other, PID: 777",
    "12-14 09:00:02.000   561   600 E ActivityManager: ANR in com.projectteamforyou.autoflow (com.projectteamforyou.autoflow/.MainActivity)",
    "12-14 09:00:02.000   561   600 E ActivityManager: ANR in com.projectteamforyou.autoflowx",
    "12-14 09:00:03.000  2413  2500 F libc    : Fatal signal 11 (SIGSEGV), code 1 in tid 2500 (Chrome_InProcRe), pid 2413 (foryou.autoflow)",
  ].join("\n");
  const kinds = scanLogcat(log, { pids: new Set([2413]) }).map((i) => i.kind);
  assert.deepEqual(kinds, ["fatal", "anr", "fatal"]);
});

test("scanLogcat: a crash that restarted the app under a new pid is still found by package name", () => {
  const log = "12-14 09:00:01.000  3001  3001 E AndroidRuntime: FATAL EXCEPTION: main\n12-14 09:00:01.000  3001  3001 E AndroidRuntime: Process: com.projectteamforyou.autoflow, PID: 3001";
  assert.equal(scanLogcat(log, { pids: new Set([2413]) }).length, 1);
});

test("scanLogcat allow-list can be widened and narrowed", () => {
  assert.equal(scanLogcat(REAL, { pids: new Set([2413]), allow: [] }).filter((i) => i.kind === "console").length, 2);
  assert.equal(scanLogcat(REAL, { pids: new Set([2413]), allow: [/./] }).filter((i) => i.kind === "console").length, 0);
});

test("countAppEvents counts the activity lifecycle in the app's process", () => {
  assert.deepEqual(countAppEvents(REAL, new Set([2413])), { appDestroyed: 1, appStarted: 1, destroyedWebViewCalls: 0 });
});

test("appPages keeps only live app documents", () => {
  const list = [
    { id: "AAAA1111", type: "page", url: `${APP_ORIGIN}/#/flows` },
    { id: "BBBB2222", type: "page", url: "about:blank" },
    { id: "CCCC3333", type: "service_worker", url: `${APP_ORIGIN}/sw.js` },
    { id: "DDDD4444", type: "page", url: "https://localhost.evil.example/" },
    { id: "EEEE5555", type: "page", url: APP_ORIGIN },
  ];
  assert.deepEqual(appPages(list).map((t) => t.id), ["AAAA1111", "EEEE5555"]);
  assert.equal(pageTargets(list).length, 4);
  assert.equal(appPages(null).length, 0);
  assert.match(describeTargets(list), /AAAA1111 https:\/\/localhost\/#\/flows \| BBBB2222 about:blank/);
  assert.equal(describeTargets([]), "no page targets");
});

test("cdpErrorText formats exceptions and console errors, ignores the rest", () => {
  assert.equal(
    cdpErrorText("Runtime.exceptionThrown", { exceptionDetails: { text: "Uncaught", url: "https://localhost/a.js", lineNumber: 9, exception: { description: "TypeError: x is undefined" } } }),
    "uncaught: TypeError: x is undefined (https://localhost/a.js:10)",
  );
  assert.equal(cdpErrorText("Runtime.consoleAPICalled", { type: "error", args: [{ type: "string", value: "boom" }, { type: "object", description: "Error: e" }] }), "console.error: boom Error: e");
  assert.equal(cdpErrorText("Runtime.consoleAPICalled", { type: "log", args: [] }), null);
  assert.equal(cdpErrorText("Page.loadEventFired", {}), null);
});

test("parseArgs", () => {
  assert.deepEqual(parseArgs(["--apk", "a.apk", "--no-install", "--out", "o"]), { apk: "a.apk", "no-install": "true", out: "o" });
});

test("scanLogcat excuses only the destroyed page's last in-flight call (within 1.5 s of App destroyed)", () => {
  const pids = new Set([2151]);
  const dead = (t) => `12-17 ${t}  2151  2151 W MessageQueue: Handler (android.os.Handler) {ec3d076} sending message to a Handler on a dead thread`;
  const destroyed = "12-17 06:29:18.539  2151  2151 D Capacitor: App destroyed";
  // 1.3.3 CI run: the old page's triggers_sync arrived 0.1 s after the destroy — harmless.
  assert.deepEqual(scanLogcat([destroyed, dead("06:29:18.657")].join("\n"), { pids }), []);
  // 1.3.2 zombie: calls kept failing seconds later — still a failure.
  assert.deepEqual(scanLogcat([destroyed, dead("06:29:21.100")].join("\n"), { pids }).map((i) => i.kind), ["deadThread"]);
  // No destroy at all: always a failure.
  assert.deepEqual(scanLogcat(dead("06:29:18.657"), { pids }).map((i) => i.kind), ["deadThread"]);
});

test("resumedPackage reads the activity in front from every dumpsys format", () => {
  const rec = (pkg, cls) => `ActivityRecord{5a1c2f3 u0 ${pkg}/${cls} t12}`;
  assert.equal(resumedPackage(`  topResumedActivity=${rec("com.android.settings", ".SubSettings")}\n  ResumedActivity: ${rec("com.x", ".Y")}`), "com.android.settings");
  assert.equal(resumedPackage(`    mResumedActivity: ${rec("com.projectteamforyou.autoflow", ".MainActivity")}`), "com.projectteamforyou.autoflow");
  assert.equal(resumedPackage("  mLastPausedActivity: ActivityRecord{1 u0 com.a/.B t1}\n  topResumedActivity=null"), null);
  assert.equal(resumedPackage(""), null);
});

test("toggleService keeps the other accessibility services", () => {
  assert.equal(toggleService("null\n", true), A11Y_SERVICE);
  assert.equal(toggleService("com.a/.B", true), `com.a/.B:${A11Y_SERVICE}`);
  assert.equal(toggleService(`com.a/.B:${A11Y_SERVICE}`, true), `com.a/.B:${A11Y_SERVICE}`);
  assert.equal(toggleService(`${A11Y_SERVICE}:com.a/.B`, false), "com.a/.B");
  assert.equal(toggleService(A11Y_SERVICE, false), "");
});

test("the service the journey turns on is the one in the manifest", () => {
  const manifest = readFileSync(new URL("../../apps/android/android/app/src/main/AndroidManifest.xml", import.meta.url), "utf8");
  assert.ok(manifest.includes(`android:name="${A11Y_SERVICE.split("/")[1].replace(/^com\.projectteamforyou\.autoflow\./, ".")}"`));
});
