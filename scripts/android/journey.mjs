#!/usr/bin/env node
// A first-run user journey on a real Android emulator/device with the DEBUG APK (WebView debugging is on only in
// debug builds). Used by the manual `smoke` job of .github/workflows/android.yml; runs locally the same way:
//
//   emulator -avd <avd> &            # or a phone with USB debugging (only one device attached, or set ANDROID_SERIAL)
//   node scripts/android/journey.mjs --apk apps/android/android/app/build/outputs/apk/debug/app-debug.apk --out journey-out
//
// Options: --no-install (keep the installed app, still clears its data unless --keep-data), --keep-data,
//          --port 9223 (local DevTools port), --idle 5 (seconds to watch the app after the last step).
//
// Steps (screenshots in <out>/shots, the full logcat in <out>/logcat.txt, numbers in <out>/report.json):
//   1. cold start → welcome screen (time to first screen); the first-run Accessibility disclosure is declined
//   2. intro: Next ×3 → "How do you want to start?" → Easy → the Easy editor of a new Auto clicker
//   3. Library (Flows) shows the new flow; Settings opens
//   4. Accessibility round trip: Agree → Android Settings → Back without the switch → the app is in front (with the
//      "Restricted setting" hint where Android may block the switch); Agree again → the service is turned on → the
//      app comes back to the front by itself, still with ONE WebView. The hint never shows at launch.
//   5. a run over another app: Run → AutoFlow steps aside and the start bar shows → "Start" → the flow taps (the Halt
//      button is there) → Halt → the run is in the history as stopped; a second run is cancelled at the bar
//   6. a recording over another app: Start recording → AutoFlow steps aside → "Record" on the bar → three taps → the red
//      bar → AutoFlow comes back and opens a flow with the three taps
//   7. a flow started from a launcher shortcut (its intent, sent with adb): the start bar shows, sent again a new one takes
//      its place, and cancelled there it leaves nothing in the history
//   8. activity recreation (font size change, which AutoFlow does not handle in configChanges) — twice: after each,
//      exactly ONE WebView page may exist (a second one = the destroyed activity's WebView still running the app)
//   9. the app still responds: Library again, the flow is still there
// Fails on: any step timing out, an uncaught JS error / console.error in the app page (DevTools), or in logcat a
// crash/ANR of the app, a "Handler on a dead thread" warning in the app, or an app console error (journey-lib.mjs).
//
// Taps are real (`adb shell input tap`), mapped from CSS pixels with one calibration tap on the welcome logo; if that
// calibration cannot be measured the journey falls back to DevTools mouse clicks and says so in the report.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { calibrate, center, devtoolsSocket, findByText, parseEnTs, parseUiDump, toScreen } from "../play/demo-video-lib.mjs";
import {
  KNOWN_CONSOLE_NOISE, PKG, appPages, cdpErrorText, countAppEvents, describeTargets, pageTargets, parseAmStart, parseArgs, resumedPackage, scanLogcat, toggleService,
} from "./journey-lib.mjs";

const execFileP = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const args = parseArgs(process.argv.slice(2));
const OUT = resolve(args.out ?? "journey-out");
const SHOTS = join(OUT, "shots");
const PORT = +(args.port ?? 9223);
const IDLE_S = +(args.idle ?? 5);

const STRINGS_XML = readFileSync(join(ROOT, "apps/android/android/app/src/main/res/values/strings.xml"), "utf8");
const xmlString = (name) => new RegExp(`<string name="${name}">([^<]*)<`).exec(STRINGS_XML)?.[1].replace(/\\(['"])/g, "$1");
const DECLINE = xmlString("a11y_disclosure_decline") ?? "No thanks";
const AGREE = xmlString("a11y_disclosure_agree") ?? "Agree";
const RESTRICTED_TITLE = xmlString("a11y_restricted_title");
const S = parseEnTs(readFileSync(join(ROOT, "apps/web/src/i18n/en.ts"), "utf8"));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s]`, ...a);

const report = { startedAt: new Date().toISOString(), apk: args.apk ?? null, steps: [], timings: {}, pages: [], jsErrors: [], logcatIssues: [], notes: [], ok: false };

class JourneyError extends Error {}
const fail = (msg) => {
  throw new JourneyError(msg);
};

/* ================================================================== adb */

async function adb(argv, { allowFail = false, timeout = 60_000, encoding = "utf8" } = {}) {
  try {
    const { stdout } = await execFileP("adb", argv, { timeout, maxBuffer: 128 * 1024 * 1024, encoding });
    return stdout;
  } catch (e) {
    if (allowFail) return encoding === "buffer" ? Buffer.alloc(0) : "";
    throw new Error(`adb ${argv.join(" ")} failed: ${String(e.stderr || e.message).trim()}`);
  }
}
const sh = (c, o) => adb(["shell", c], o);

async function waitFor(label, fn, { timeout = 30_000, interval = 500 } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(interval);
  }
  fail(`timed out after ${Math.round(timeout / 1000)}s waiting for ${label}${last ? ` (last error: ${last.message})` : ""}`);
}

let shotN = 0;
async function shot(name) {
  const buf = await adb(["exec-out", "screencap", "-p"], { encoding: "buffer", allowFail: true });
  const file = join(SHOTS, `${String(++shotN).padStart(2, "0")}-${name}.png`);
  if (buf.length) writeFileSync(file, buf);
  return file;
}

async function uiNodes() {
  const out = await sh("uiautomator dump /sdcard/journey-ui.xml", { allowFail: true, timeout: 30_000 });
  if (!/dumped to/i.test(out)) return [];
  return parseUiDump(await adb(["exec-out", "cat", "/sdcard/journey-ui.xml"], { allowFail: true }));
}

const appPids = async () => (await sh(`pidof ${PKG}`, { allowFail: true })).trim().split(/\s+/).filter(Boolean).map(Number);

/* ================================================================== DevTools */

class Cdp {
  constructor(ws, label) {
    this.label = label;
    this.id = 0;
    this.pending = new Map();
    this.closed = false;
    this.onEvent = null;
    this.bind(ws);
  }
  bind(ws) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString());
      } catch {
        return;
      }
      if (msg.method) return this.onEvent?.(msg.method, msg.params);
      const p = msg.id && this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
    });
    ws.addEventListener("close", () => {
      if (this.ws !== ws) return;
      this.closed = true;
      this.pending.forEach((p) => p.reject(new Error("devtools socket closed")));
      this.pending.clear();
    });
  }
  static async connect(url, label) {
    return new Cdp(await Cdp.open(url), label);
  }
  static async open(url) {
    if (typeof WebSocket !== "function") throw new Error("Node 22+ (global WebSocket) is required");
    const ws = new WebSocket(url);
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`cannot open ${url} (timeout)`)), 15_000);
      ws.addEventListener("open", () => (clearTimeout(timer), res()), { once: true });
      ws.addEventListener("error", () => (clearTimeout(timer), rej(new Error(`cannot open ${url}`))), { once: true });
    });
    return ws;
  }
  /**
   * The emulator's adb connection drops now and then, and the DevTools connection with it: back to the very same page.
   * A page that is gone (the WebView died or was made anew) stays an error.
   */
  async revive() {
    const { pid } = await forwardDevtools();
    if (+pid !== report.pidAtStart) throw new Error("devtools socket closed: the app's process is another one");
    const page = (await targets()).find((t) => t.id === this.targetId);
    if (!page) throw new Error("devtools socket closed: its page is gone");
    this.ws = null;
    this.bind(await Cdp.open(page.webSocketDebuggerUrl ?? `ws://127.0.0.1:${PORT}/devtools/page/${page.id}`));
    this.closed = false;
    await this.send("Runtime.enable");
    report.notes.push(`${this.label}: the adb connection dropped; attached to the same page again`);
  }
  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error("devtools socket closed"));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => this.pending.has(id) && (this.pending.delete(id), reject(new Error(`${method} timed out`))), 20_000);
    });
  }
  async eval(fn, arg) {
    if (this.closed && this.targetId) await this.revive();
    const r = await this.send("Runtime.evaluate", { expression: `(${fn})(${JSON.stringify(arg ?? null)})`, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
  close() {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

/** Forwards the app process's WebView DevTools socket to localhost:PORT (again after a restart of the process). */
async function forwardDevtools() {
  const pid = await waitFor("app process", async () => (await appPids())[0], { timeout: 60_000 });
  const socket = await waitFor("WebView DevTools socket (is this a debug APK?)", async () => devtoolsSocket(await sh("cat /proc/net/unix", { allowFail: true }), pid), { timeout: 60_000 });
  report.pidAtStart ??= +pid;
  await adb(["forward", "--remove", `tcp:${PORT}`], { allowFail: true });
  await adb(["forward", `tcp:${PORT}`, `localabstract:${socket}`]);
  return { pid, socket };
}

async function targets() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(5000) });
  return res.json();
}

/** Attaches to the live app page (optionally one that is not [notId]) and collects its JS errors. */
async function attach(label, { notId = null, timeout = 60_000 } = {}) {
  const page = await waitFor(`app page${notId ? " of the new activity" : ""}`, async () => appPages(await targets()).find((t) => t.id !== notId), { timeout, interval: 500 });
  const cdp = await Cdp.connect(page.webSocketDebuggerUrl ?? `ws://127.0.0.1:${PORT}/devtools/page/${page.id}`, label);
  cdp.targetId = page.id;
  cdp.onEvent = (method, params) => {
    const text = cdpErrorText(method, params);
    if (text && !KNOWN_CONSOLE_NOISE.some((re) => re.test(text))) {
      report.jsErrors.push({ page: label, text });
      log(`JS error in ${label}: ${text}`);
    }
  };
  await cdp.send("Runtime.enable");
  // errors thrown before we attached are not replayed by Runtime.enable; logcat (Capacitor/Console) covers those
  await waitFor("app UI rendered", () => cdp.eval(() => document.readyState === "complete" && !!document.querySelector(".onboard, .shell")), { timeout: 60_000 });
  log(`attached to ${label}: ${page.url} (${page.id.slice(0, 8)})`);
  return cdp;
}

/** Runs in the page: finds a visible element by selector + text, returns its CSS box and whether a tap would hit it. */
function pageFind(q) {
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none";
  };
  let els = [...document.querySelectorAll(q.sel)].filter(vis);
  if (q.text != null) els = els.filter((e) => (q.exact === false ? norm(e.innerText).includes(q.text) : norm(e.innerText) === q.text || norm(e.getAttribute("aria-label")) === q.text));
  const el = els[0];
  if (!el) return null;
  if (q.scroll) el.scrollIntoView({ block: "center" });
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const hit = document.elementFromPoint(cx, cy);
  return { cx, cy, hit: !!hit && (el === hit || el.contains(hit)), dpr: devicePixelRatio, text: norm(el.innerText).slice(0, 60) };
}

class Ui {
  constructor(cdp, cal) {
    this.cdp = cdp;
    this.cal = cal;
  }
  find(q) {
    return this.cdp.eval(pageFind, q);
  }
  waitFind(label, q, timeout = 20_000) {
    return waitFor(label, () => this.find(q), { timeout, interval: 300 });
  }
  /** A tap on the centre of an element: a real touch when calibrated, else a DevTools mouse click. */
  async tap(label, q) {
    let r = await this.waitFind(label, q);
    // off screen (scroll it into view) or briefly covered (a toast): try a few times
    for (let i = 0; i < 4 && !r.hit; i++) {
      await this.find({ ...q, scroll: true });
      await sleep(500);
      r = await this.waitFind(label, q, 5000);
    }
    if (!r.hit) fail(`${label} is covered or off screen`);
    // The page knows a new screen before a busy emulator has drawn it, and a tap then goes to the old one: like a
    // person, tap what is on the screen. One tap only, so an app that loses one is still found out.
    await this.cdp.eval(() => new Promise((done) => {
      setTimeout(done, 3000);
      requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 250)));
    }));
    if (this.cal) {
      const p = toScreen(this.cal, r.cx, r.cy);
      log(`tap ${label} (“${r.text}”) at ${p.x},${p.y}`);
      await sh(`input tap ${p.x} ${p.y}`);
    } else {
      log(`click ${label} (“${r.text}”) via DevTools`);
      for (const type of ["mousePressed", "mouseReleased"]) {
        await this.cdp.send("Input.dispatchMouseEvent", { type, x: r.cx, y: r.cy, button: "left", clickCount: 1 });
      }
    }
    await sleep(300);
  }
  text() {
    return this.cdp.eval(() => document.body.innerText);
  }
  waitText(label, needle, timeout = 20_000) {
    return waitFor(label, async () => (await this.text()).includes(needle), { timeout, interval: 300 });
  }
  hash() {
    return this.cdp.eval(() => location.hash);
  }
}

/** Measures the CSS → screen mapping with one real tap on the (inert) welcome logo. */
async function calibrateTaps(cdp) {
  const r = await cdp.eval(pageFind, { sel: ".onboard img" });
  if (!r) return null;
  const wv = (await uiNodes()).find((n) => n.cls === "android.webkit.WebView" && n.bounds);
  const guess = { scale: r.dpr, offX: wv?.bounds.x1 ?? 0, offY: wv?.bounds.y1 ?? 0 };
  const p = toScreen(guess, r.cx, r.cy);
  await cdp.eval(() => {
    window.__afCal = null;
    window.addEventListener("pointerdown", (e) => (window.__afCal = { x: e.clientX, y: e.clientY }), { capture: true, once: true });
  });
  await sh(`input tap ${p.x} ${p.y}`);
  const seen = await waitFor("calibration tap", () => cdp.eval(() => window.__afCal), { timeout: 5000, interval: 200 }).catch(() => null);
  if (!seen) return null;
  const cal = calibrate(r.dpr, p.x, p.y, seen.x, seen.y);
  log(`tap calibration: ${JSON.stringify(cal)}`);
  return cal;
}

/* ================================================================== steps */

async function step(name, fn) {
  const start = Date.now();
  log(`── ${name}`);
  try {
    const out = await fn();
    report.steps.push({ name, ok: true, ms: Date.now() - start });
    return out;
  } catch (e) {
    report.steps.push({ name, ok: false, ms: Date.now() - start, error: e.message });
    throw e;
  }
}

/** Exactly one WebView page may exist, and it must be the app. Waits up to [settle] ms for a destroyed one to go. */
async function assertOnePage(when, settle = 20_000) {
  let list = [];
  let lastError = null;
  const end = Date.now() + settle;
  do {
    try {
      list = await targets();
      lastError = null;
    } catch (e) {
      // The DevTools socket can be recreated while the old WebView goes away: forward again and retry.
      lastError = e;
      list = [];
      await forwardDevtools().catch(() => undefined);
    }
    if (pageTargets(list).length === 1 && appPages(list).length === 1) break;
    await sleep(500);
  } while (Date.now() < end);
  if (lastError) report.notes.push(`${when}: DevTools list failed: ${lastError.message ?? lastError}`);
  report.pages.push({ when, pages: pageTargets(list).map((t) => ({ id: t.id, url: t.url })) });
  const pages = pageTargets(list).length;
  const apps = appPages(list).length;
  log(`WebView pages ${when}: ${describeTargets(list)}`);
  if (apps !== 1 || pages !== 1) {
    fail(`${when}: expected exactly ONE WebView page running the app, found ${apps} app page(s) and ${pages} page(s) in total: ${describeTargets(list)}` +
      (apps > 1 ? " — a destroyed activity's WebView is still running the app (zombie)" : ""));
  }
  return appPages(list)[0];
}

async function setupDevice() {
  await adb(["logcat", "-G", "16M"], { allowFail: true }); // lines are counted later on: none may roll over
  await adb(["wait-for-device"], { timeout: 180_000 });
  await waitFor("sys.boot_completed", async () => (await sh("getprop sys.boot_completed", { allowFail: true })).trim() === "1", { timeout: 300_000, interval: 2000 });
  await waitFor("package manager", async () => (await sh("pm path android", { allowFail: true })).includes("package:"), { timeout: 120_000, interval: 2000 });
  for (const c of ["svc power stayon true", "input keyevent KEYCODE_WAKEUP", "wm dismiss-keyguard", "settings put system font_scale 1.0", "cmd statusbar collapse"]) {
    await sh(c, { allowFail: true });
  }
  const sdk = (await sh("getprop ro.build.version.sdk", { allowFail: true })).trim();
  const size = (await sh("wm size", { allowFail: true })).trim().replace(/\s+/g, " ");
  report.device = { sdk, size, webview: (await sh("dumpsys webviewupdate", { allowFail: true })).match(/Current WebView package \(name, version\): \(([^)]*)\)/)?.[1] ?? null };
  log(`device: API ${sdk}, ${size}, WebView ${report.device.webview ?? "?"}`);
}

async function installApp() {
  if (args["no-install"] !== "true") {
    if (!args.apk || !existsSync(args.apk)) fail("--apk <debug apk> is required (or --no-install)");
    log(`installing ${args.apk}`);
    await adb(["install", "-r", "-g", args.apk], { timeout: 240_000 });
  }
  await sh(`am force-stop ${PKG}`, { allowFail: true });
  if (args["keep-data"] !== "true") await sh(`pm clear ${PKG}`, { allowFail: true });
  // Granted, so that the first Run does not stop to ask for it.
  await sh(`pm grant ${PKG} android.permission.POST_NOTIFICATIONS`, { allowFail: true });
  await adb(["logcat", "-c"], { allowFail: true });
}

/** The native first-run disclosure (AccessibilityDisclosure.kt, 700 ms after launch) sits over the WebView: decline it. */
async function dismissDisclosure() {
  const node = await waitFor("first-run Accessibility disclosure", async () => findByText(await uiNodes(), new RegExp(`^${DECLINE}$`, "i")), { timeout: 8000, interval: 800 }).catch(() => null);
  if (!node) {
    report.notes.push("first-run Accessibility disclosure not seen (already answered, or the dump missed it)");
    return;
  }
  await shot("first-run-disclosure");
  const c = center(node.bounds);
  await sh(`input tap ${c.x} ${c.y}`);
  await waitFor("disclosure closed", async () => !findByText(await uiNodes(), new RegExp(`^${DECLINE}$`, "i")), { timeout: 8000, interval: 800 });
}

/** Changes the font scale (not in MainActivity's configChanges → the activity is destroyed and created again). */
async function recreate(ui, scale, label) {
  const before = ui.cdp.targetId;
  const destroyedBefore = countAppEvents(await adb(["logcat", "-d", "-v", "threadtime"], { allowFail: true }), new Set(await appPids())).appDestroyed;
  log(`font_scale ${scale} → activity recreation`);
  await sh(`settings put system font_scale ${scale}`);
  // the new activity's page replaces the old one; the old connection closes when its WebView is destroyed
  await waitFor(`activity recreation after font_scale ${scale} (a new WebView page)`, async () => appPages(await targets()).some((t) => t.id !== before), { timeout: 30_000, interval: 500 });
  const destroyedAfter = countAppEvents(await adb(["logcat", "-d", "-v", "threadtime"], { allowFail: true }), new Set(await appPids())).appDestroyed;
  if (destroyedAfter <= destroyedBefore) report.notes.push(`${label}: no "App destroyed" line in logcat after the font change`);
  const page = await assertOnePage(`after ${label}`);
  if (!ui.cdp.closed) report.notes.push(`${label}: the old page's DevTools connection stayed open`);
  ui.cdp.close();
  const cdp = await attach(`page after ${label}`, { notId: before });
  if (cdp.targetId !== page.id) fail(`${label}: attached to ${cdp.targetId} but the only page is ${page.id}`);
  ui.cdp = cdp;
  await shot(label.replace(/\s+/g, "-"));
}

const inFront = async () => resumedPackage(await sh("dumpsys activity activities", { allowFail: true }));

/** Turns AutoFlow's accessibility service on or off the way Settings does (adb's shell may write secure settings). */
async function setService(on) {
  const next = toggleService(await sh("settings get secure enabled_accessibility_services", { allowFail: true }), on);
  await sh(next ? `settings put secure enabled_accessibility_services ${next}` : "settings delete secure enabled_accessibility_services");
  await sh(`settings put secure accessibility_enabled ${next ? 1 : 0}`);
}

/** Asks for Accessibility like the app's own button does, agrees in the native dialog and waits for Android Settings. */
async function agreeAndOpenSettings(ui) {
  await ui.cdp.eval(() => {
    window.Capacitor.Plugins.AutoFlowNative.open_settings({ page: "accessibility" }).catch(() => undefined);
  });
  const node = await waitFor("Accessibility disclosure", async () => findByText(await uiNodes(), new RegExp(`^${AGREE}$`, "i")), { timeout: 15_000, interval: 800 });
  await shot("disclosure-agree");
  const c = center(node.bounds);
  await sh(`input tap ${c.x} ${c.y}`);
  await waitFor("Android Settings in front", async () => /settings/i.test((await inFront()) ?? ""), { timeout: 20_000 });
  await sleep(1500);
}

async function accessibilityRoundTrip(ui) {
  await setService(false);
  await agreeAndOpenSettings(ui);
  // Back without turning it on (Settings may need more than one Back to leave its own pages).
  for (let i = 0; i < 4 && (await inFront()) !== PKG; i++) {
    await sh("input keyevent KEYCODE_BACK");
    await sleep(1200);
  }
  await waitFor("the app in front again after Back", async () => (await inFront()) === PKG, { timeout: 10_000 });
  await sleep(1000);
  await shot("back-without-service");
  const nodes = await uiNodes();
  if (findByText(nodes, RESTRICTED_TITLE)) {
    const c = center((findByText(nodes, new RegExp(`^${xmlString("action_cancel")}$`, "i")) ?? fail("the restricted-setting hint has no Cancel button")).bounds);
    await sh(`input tap ${c.x} ${c.y}`);
    await waitFor("restricted-setting hint closed", async () => !findByText(await uiNodes(), RESTRICTED_TITLE), { timeout: 8000, interval: 800 });
  } else if (+report.device.sdk >= 33) report.notes.push("no restricted-setting hint after coming back without the service (expected for an adb install on Android 13+)");

  // No uiautomator from here until the app is back: its dump disconnects every accessibility service while it runs.
  await agreeAndOpenSettings(ui);
  await setService(true);
  await waitFor("the app coming back to the front once the service is on", async () => (await inFront()) === PKG, { timeout: 20_000 });
  if ((await assertOnePage("after the Accessibility round trip")).id !== ui.cdp.targetId) fail("the WebView was replaced during the Accessibility round trip");
  await shot("back-with-service");
  await setService(false);
}

/** The latest line of the app's log that matches, after [since] ones were there already. */
async function logged(re, since = 0) {
  const all = [...(await adb(["logcat", "-d", "-v", "brief"], { allowFail: true, timeout: 60_000 })).matchAll(new RegExp(re, "g"))];
  return all.length > since ? all.at(-1) : null;
}

/** Run, from the flow's card in the Library, with the service on: no uiautomator in here (it disconnects the service). */
async function runOverAnotherApp(ui) {
  await setService(true);
  await waitFor("the page to know that the service is on", async () => ui.cdp.eval(() => !document.querySelector(".modal")), { timeout: 5000 });
  await sleep(1500);
  const front = async () => {
    await sh(`am start -n ${PKG}/.MainActivity`);
    await waitFor("the app in front", async () => (await inFront()) === PKG, { timeout: 15_000 });
    await sleep(1000);
  };
  const ended = async (n) => (await adb(["logcat", "-d", "-v", "brief"], { allowFail: true })).match(/\(manual\) ended: stopped/g)?.length >= n;
  const press = async (nth) => {
    await ui.tap("Library (Flows) tab", NAV(S["nav.flows"]));
    // On this small screen the card can end below the bottom bar.
    await ui.waitFind("the flow's card", { sel: ".flow-card", text: S["new.name.click"], exact: false });
    await ui.cdp.eval(() => document.querySelector(".flow-card button.primary").scrollIntoView({ block: "center" }));
    await sleep(600);
    await ui.tap("Run on the flow's card", { sel: ".flow-card button.primary", text: S["flows.run"], exact: false });
    const bar = await waitFor("the start bar", () => logged("start bar at (\\d+),(\\d+) cancel (\\d+),(\\d+)", nth), { timeout: 15_000 });
    // Not Android's Settings either, which lie behind the app after the service was switched on: nothing may be tapped there.
    await waitFor("AutoFlow and Settings out of the way", async () => ![PKG, "com.android.settings"].includes(await inFront()), { timeout: 10_000 });
    await sleep(1000);
    return { x: +bar[1], y: +bar[2], cancel: { x: +bar[3], y: +bar[4] } };
  };
  const at = await press(0);
  await shot("start-bar");
  if (await logged("halt button at")) fail("the Halt button shows before the run was started");
  await sh(`input tap ${at.x} ${at.y}`);
  const halt = await waitFor("the Halt button once it runs", () => logged("halt button at (\\d+),(\\d+)"), { timeout: 10_000 });
  await sleep(4000);
  await shot("running-over-another-app");
  if ((await inFront()) === PKG) fail("AutoFlow came to the front during the run");
  await sh(`input tap ${halt[1]} ${halt[2]}`);
  await waitFor("the run stopped by Halt", () => ended(1), { timeout: 10_000 });
  // Once more, without a way back through AutoFlow; and gone when the user is back there.
  await waitFor("the bar that offers another run", () => logged("start bar at", 1), { timeout: 10_000 });
  await sleep(800);
  await shot("again-bar");
  await front();
  await waitFor("the offer withdrawn", () => ended(2), { timeout: 10_000 });
  // Its taps are in the history: it did not only wait.
  const runs = await waitFor("the run in the history", () => ui.cdp.eval(() => new Promise((done) => {
    const o = indexedDB.open("autoflow");
    o.onsuccess = () => {
      const g = o.result.transaction("runs").objectStore("runs").getAll();
      g.onsuccess = () => { o.result.close(); done(g.result.filter((r) => r.status === "stopped").map((r) => ({ actions: r.actions }))); };
    };
  })).then((r) => r.length && r), { timeout: 15_000 });
  if (!(runs[0].actions > 0)) fail(`the run tapped nothing: ${JSON.stringify(runs)}`);
  report.notes.push(`run over another app: ${runs[0].actions} taps in about 4 s`);
  await press(2);
  await front();
  await ui.tap("Stop in the app", { sel: ".pulse button", text: S["pulse.stop"], exact: false });
  await waitFor("the waiting run stopped from the app", () => ended(3), { timeout: 10_000 });
  // Run pressed again while the first one still waits: the new one takes its place; then ✕ on the bar.
  await press(3);
  await front();
  const again = await press(4);
  await waitFor("the first of the two replaced", () => ended(4), { timeout: 10_000 });
  await sh(`input tap ${again.cancel.x} ${again.cancel.y}`);
  await waitFor("the run cancelled at the bar", () => ended(5), { timeout: 10_000 });
  await front();
  const kept = await ui.cdp.eval(() => new Promise((done) => {
    const o = indexedDB.open("autoflow");
    o.onsuccess = () => { const g = o.result.transaction("runs").objectStore("runs").getAll(); g.onsuccess = () => { o.result.close(); done(g.result.length); }; };
  }));
  if (kept !== 1) fail(`runs that were cancelled before they began are in the history: ${kept} instead of 1`);
  await waitFor("no run bar in the app", () => ui.cdp.eval(() => !document.querySelector(".pulse")), { timeout: 10_000 });
  await shot("after-cancelled-run");
  await setService(false);
}

/** Record a macro, over whatever is behind AutoFlow. The service on, so no uiautomator in here either. */
async function recordOverAnotherApp(ui) {
  await setService(true);
  await sleep(1500);
  await sh(`am start -n ${PKG}/.MainActivity`);
  await waitFor("the app in front", async () => (await inFront()) === PKG, { timeout: 15_000 });
  await ui.cdp.eval(() => void (location.hash = "#/new/record"));
  await ui.tap("Start recording", { sel: ".card button.primary", text: S["record.start"], exact: false });
  const bar = await waitFor("the bar that waits to record", () => logged("record bar at (\\d+),(\\d+)"), { timeout: 15_000 });
  await waitFor("AutoFlow and Settings out of the way", async () => ![PKG, "com.android.settings"].includes(await inFront()), { timeout: 10_000 });
  await sleep(1000);
  await shot("record-bar");
  if (await logged("recording banner at")) fail("it records before Record was tapped");
  await sh(`input tap ${bar[1]} ${bar[2]}`);
  const banner = await waitFor("the red bar while it records", () => logged("recording banner at (\\d+),(\\d+)"), { timeout: 10_000 });
  await sleep(500);
  const [w, h] = (/(\d+)x(\d+)/.exec(report.device.size) ?? fail("screen size not known")).slice(1).map(Number);
  for (let i = 0; i < 3; i++) {
    await sh(`input tap ${Math.round(w / 2)} ${Math.round(h / 2)}`);
    await sleep(1200);
  }
  await shot("recording");
  await sh(`input tap ${banner[1]} ${banner[2]}`);
  await waitFor("AutoFlow back in front", async () => (await inFront()) === PKG, { timeout: 15_000 });
  await waitFor("the recorded flow opened", async () => /^#\/flows\/f_/.test(await ui.hash()), { timeout: 20_000, interval: 300 });
  const id = (await ui.hash()).replace("#/flows/", "").split("?")[0];
  const steps = await waitFor("the recorded flow", () => ui.cdp.eval((id) => new Promise((done) => {
    const o = indexedDB.open("autoflow");
    o.onsuccess = () => {
      const g = o.result.transaction("flows").objectStore("flows").get(id);
      g.onsuccess = () => { o.result.close(); done(g.result?.steps.map((s) => s.type)); };
    };
  }), id), { timeout: 15_000 });
  if (steps.filter((s) => s === "click").length !== 3) fail(`three taps were recorded as: ${steps.join(", ")}`);
  await shot("recorded-flow");
  await setService(false);
}

/** All rows of one of the app's tables. */
const rows = (ui, table) => ui.cdp.eval((table) => new Promise((done) => {
  const o = indexedDB.open("autoflow");
  o.onsuccess = () => {
    const g = o.result.transaction(table).objectStore(table).getAll();
    g.onsuccess = () => { o.result.close(); done(g.result.map((r) => ({ id: r.id, name: r.name }))); };
  };
}), table);

/** The intent of a launcher shortcut (RunRequests.kt), twice. The service on, so no uiautomator in here either. */
async function runFromShortcut(ui) {
  await setService(true);
  await sleep(1500);
  const flow = (await rows(ui, "flows")).find((f) => f.name.startsWith(S["new.name.click"])) ?? fail("the auto clicker is not in the Library");
  const before = (await rows(ui, "runs")).length;
  const all = async () => adb(["logcat", "-d", "-v", "brief"], { allowFail: true, timeout: 60_000 });
  const count = async (re) => (await all()).match(re)?.length ?? 0;
  const bars = await count(/start bar at/g);
  const ends = await count(/\(manual\) ended: stopped/g);
  const open = async (nth) => {
    await sh(`am start -a ${PKG}.action.RUN_FLOW -n ${PKG}/.MainActivity --es flowId ${flow.id}`);
    const bar = await waitFor("the start bar of the shortcut's flow", () => logged("start bar at (\\d+),(\\d+) cancel (\\d+),(\\d+)", bars + nth), { timeout: 20_000 });
    await waitFor("AutoFlow out of the way", async () => (await inFront()) !== PKG, { timeout: 10_000 });
    await sleep(2000);
    return { x: +bar[3], y: +bar[4] };
  };
  await open(0);
  await shot("shortcut-start-bar");
  const cancel = await open(1);
  await waitFor("the first of the two replaced", async () => (await count(/\(manual\) ended: stopped/g)) === ends + 1, { timeout: 10_000 });
  await sh(`input tap ${cancel.x} ${cancel.y}`);
  await waitFor("the run cancelled at the bar", async () => (await count(/\(manual\) ended: stopped/g)) === ends + 2, { timeout: 10_000 });
  // Opened the usual way, and a moment for a request that would be answered twice.
  await sh(`am start -n ${PKG}/.MainActivity`);
  await waitFor("the app in front", async () => (await inFront()) === PKG, { timeout: 15_000 });
  await sleep(3000);
  if ((await count(/start bar at/g)) !== bars + 2) fail("a flow asked for twice was started more often");
  const after = (await rows(ui, "runs")).length;
  if (after !== before) fail(`runs that were cancelled before they began are in the history: ${after} instead of ${before}`);
  await setService(false);
}

/* ================================================================== the journey */

/** A main-navigation entry: the phone bottom bar, or the sidebar on a wide screen (only visible ones match). */
const NAV = (text) => ({ sel: ".mobile-nav a, aside a.nav-link", text, exact: false });

async function journey() {
  mkdirSync(SHOTS, { recursive: true });
  await setupDevice();
  await installApp();

  const launchAt = Date.now();
  let ui;
  await step("cold start → welcome screen", async () => {
    const am = parseAmStart(await sh(`am start -W -n ${PKG}/.MainActivity`, { timeout: 90_000 }));
    report.timings.amStart = am;
    if (am.status && am.status !== "ok") fail(`am start status ${am.status}`);
    await forwardDevtools();
    const cdp = await attach("first page");
    ui = new Ui(cdp, null);
    await ui.waitText("welcome screen", S["onboard.s1.title"], 60_000);
    report.timings.welcomeMs = Date.now() - launchAt;
    log(`welcome screen after ${report.timings.welcomeMs} ms (am start TotalTime ${am.totalTime ?? "?"} ms)`);
    await dismissDisclosure();
    // a page in another language (device locale) would not match the English texts below
    if (!(await ui.text()).includes(S["common.next"])) {
      await ui.cdp.eval(() => {
        const sel = document.querySelector(".onboard select");
        if (!sel) return;
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(sel, "en");
        sel.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await ui.waitText("English welcome screen", S["common.next"], 15_000);
    }
    await shot("welcome");
    if (findByText(await uiNodes(), RESTRICTED_TITLE)) fail("the restricted-setting hint showed at launch");
    // the launch itself must not leave a second WebView behind (the 1.3.2 smoke log had one)
    await assertOnePage("after launch");
    ui.cal = await calibrateTaps(ui.cdp);
    if (!ui.cal) report.notes.push("tap calibration not measured: DevTools mouse clicks were used instead of adb taps");
    report.input = ui.cal ? "adb input tap" : "devtools mouse";
  });

  await step("intro → Easy → editor", async () => {
    for (const k of ["onboard.s2.title", "onboard.s3.title", "onboard.choose"]) {
      await ui.tap("Next", { sel: ".onboard button.primary", text: S["common.next"], exact: false });
      await ui.waitText(`intro: ${S[k]}`, S[k]);
    }
    await shot("choose-mode");
    await ui.tap("Easy", { sel: ".onboard button.choice", text: S["mode.easy"], exact: false });
    await waitFor("editor route (#/flows/f_…)", async () => /^#\/flows\/f_/.test(await ui.hash()), { timeout: 20_000, interval: 300 });
    await ui.waitText("Easy editor", S["easy.what"]);
    await ui.waitFind("autosave", { sel: ".editor-bar span", text: S["editor.savedShort"] }, 15_000).catch(() => report.notes.push("editor did not show “Saved” within 15 s"));
    await shot("easy-editor");
  });

  await step("Library and Settings", async () => {
    await ui.tap("Library (Flows) tab", NAV(S["nav.flows"]));
    await ui.waitFind("the new flow in the Library", { sel: ".flow-card", text: S["new.name.click"], exact: false });
    await shot("library");
    await ui.tap("Settings tab", NAV(S["nav.settings"]));
    await ui.waitFind("Settings page", { sel: ".topbar :is(h1, h2)", text: S["nav.settings"] });
    await shot("settings");
  });

  await step("Accessibility: Settings and back", () => accessibilityRoundTrip(ui));

  await step("run over another app", () => runOverAnotherApp(ui));

  await step("record over another app", () => recordOverAnotherApp(ui));

  await step("started from a launcher shortcut", () => runFromShortcut(ui));

  await step("activity recreation ×2 → one WebView", async () => {
    await recreate(ui, "1.3", "recreation 1");
    await recreate(ui, "1.0", "recreation 2");
  });

  await step("app still responds", async () => {
    await ui.tap("Library (Flows) tab", NAV(S["nav.flows"]));
    await ui.waitFind("the flow in the Library after recreation", { sel: ".flow-card", text: S["new.name.click"], exact: false });
    await shot("library-after-recreation");
    log(`watching the app for ${IDLE_S}s`);
    await sleep(IDLE_S * 1000);
    await assertOnePage("at the end", 0);
  });
}

async function finish(error) {
  const pids = await appPids();
  report.pidsAtEnd = pids;
  const logcat = await adb(["logcat", "-d", "-v", "threadtime"], { allowFail: true, timeout: 120_000 });
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, "logcat.txt"), logcat);
  // the app's pid(s) during the run: the current ones plus every pid that logged for the package
  const pidSet = new Set([...pids, ...(report.pidAtStart ? [report.pidAtStart] : [])]);
  report.logcatIssues = scanLogcat(logcat, { pids: pidSet });
  report.appEvents = countAppEvents(logcat, pidSet);
  const problems = [];
  if (error) problems.push(error.message);
  if (report.pidAtStart && !pids.includes(report.pidAtStart)) problems.push(`the app process changed (pid ${report.pidAtStart} → ${pids.join(",") || "none"}): it crashed or was killed`);
  for (const i of report.logcatIssues) problems.push(`logcat ${i.kind}: ${i.line.trim()}`);
  for (const e of report.jsErrors) problems.push(`${e.page}: ${e.text}`);
  if (error) {
    await shot("FAILED").catch(() => undefined);
    const xml = await adb(["exec-out", "uiautomator dump /sdcard/journey-ui.xml >/dev/null && cat /sdcard/journey-ui.xml"], { allowFail: true, timeout: 40_000 });
    if (xml) writeFileSync(join(OUT, "FAILED-ui.xml"), xml);
  }
  report.ok = problems.length === 0;
  report.problems = problems;
  report.finishedAt = new Date().toISOString();
  writeFileSync(join(OUT, "report.json"), JSON.stringify(report, null, 2));
  await adb(["forward", "--remove", `tcp:${PORT}`], { allowFail: true });
  await sh("settings put system font_scale 1.0", { allowFail: true });
  // Also after a failure in the middle of the round trip: the device is left as it was found.
  await setService(false).catch(() => undefined);

  console.log("\n================ journey summary");
  for (const s of report.steps) console.log(`${s.ok ? "PASS" : "FAIL"}  ${s.name} (${(s.ms / 1000).toFixed(1)} s)${s.error ? ` — ${s.error}` : ""}`);
  console.log(`time to welcome screen: ${report.timings.welcomeMs ?? "?"} ms (am start TotalTime ${report.timings.amStart?.totalTime ?? "?"} ms)`);
  for (const n of report.notes) console.log(`note: ${n}`);
  if (problems.length) {
    for (const p of problems) {
      console.log(`::error::${p.replace(/\r?\n/g, " ")}`);
    }
    console.log(`\nFAILED (${problems.length} problem(s)) — screenshots, logcat.txt and report.json in ${OUT}`);
  } else console.log(`\nOK — screenshots, logcat.txt and report.json in ${OUT}`);
  return report.ok;
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isCli) {
  let error = null;
  // a run that never ends would only end at the job timeout, without artifacts
  const watchdog = setTimeout(() => {
    console.error("journey watchdog: 15 minutes passed");
    finish(new Error("journey took longer than 15 minutes")).finally(() => process.exit(1));
  }, 15 * 60_000);
  try {
    await journey();
  } catch (e) {
    error = e;
    console.error(e instanceof JourneyError ? `journey failed: ${e.message}` : e.stack || e.message);
  }
  clearTimeout(watchdog);
  const ok = await finish(error).catch((e) => (console.error(`could not finish the report: ${e.message}`), false));
  process.exit(ok ? 0 : 1);
}
