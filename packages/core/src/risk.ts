/**
 * Static risk analysis. Produces a 0–100 score, a grade and the reasons, so users see
 * what a flow can do before they run it or install a shared template.
 */
import type { Flow, Step } from "./schema.js";
import { walkSteps } from "./schema.js";

export type RiskLevel = "low" | "medium" | "high";

export interface RiskFinding {
  stepId?: string;
  /** i18n key, e.g. "risk.fileDelete". */
  key: string;
  weight: number;
  /** Requires an explicit confirmation before the run starts. */
  needsConfirm: boolean;
}

export interface RiskReport {
  score: number;
  level: RiskLevel;
  findings: RiskFinding[];
  needsConfirm: boolean;
  /** Permission labels shown on template cards and the pre-run sheet. */
  permissions: string[];
}

const SENSITIVE_URL = /(pay|checkout|bank|transfer|wallet|purchase|billing|order|captcha|login|signin|auth)/i;
/** `{{...}}` interpolation: the real target is only known at run time, so keyword checks can be dodged. */
const DYNAMIC = /\{\{/;
/** A stored secret leaving the vault: typed, copied, shown or sent anywhere. */
const SECRET = /\{\{\s*secret:/;

function isLocalIpv4(o: number[]): boolean {
  const [a, b] = o as [number, number];
  return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** Expands a WHATWG-serialized IPv6 host (no brackets) into 8 hextets, or null. */
function ipv6Hextets(h: string): number[] | null {
  const halves = h.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === "" ? [] : part.split(":").map((x) => (/^[0-9a-f]{1,4}$/i.test(x) ? parseInt(x, 16) : NaN)));
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 0) return null;
  const out = [...head, ...new Array<number>(fill).fill(0), ...tail];
  return out.some((x) => Number.isNaN(x)) ? null : out;
}

/** Special-use / home-network DNS suffixes that only resolve inside a local network (RFC 6762, 8375; `.lan`, `.internal`). */
const LOCAL_SUFFIXES = ["local", "home.arpa", "lan", "internal"];
/** Schemes whose URLs carry a real network host (the WHATWG "special" schemes, minus file:). */
const NETWORK_SCHEMES = new Set(["http:", "https:", "ws:", "wss:", "ftp:"]);

/**
 * True when an http URL points at this machine or a private / link-local network
 * (localhost, 127/8, 10/8, 172.16/12, 192.168/16, 169.254/16, ::1, fc00::/7, fe80::/10, the
 * `.local` / `.home.arpa` / `.lan` / `.internal` suffixes and single-label names such as
 * `http://router/` or `http://nas:8080/`, which only resolve through the local network's DNS):
 * routers, NAS boxes and local admin APIs a shared flow could poke. Uses the WHATWG URL parser,
 * the same one the Rust `url` crate implements, so `http://2130706433/` counts as 127.0.0.1.
 */
export function isLocalNetworkUrl(url: string): boolean {
  let host: string;
  try {
    const u = new URL(url);
    if (!NETWORK_SCHEMES.has(u.protocol)) return false;
    host = u.hostname.toLowerCase();
  } catch {
    return false;
  }
  host = host.replace(/\.+$/, "");
  if (host === "") return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) return isLocalIpv4(v4.slice(1).map(Number));
  if (host.startsWith("[") && host.endsWith("]")) {
    const h = ipv6Hextets(host.slice(1, -1));
    if (!h) return false;
    const [h0, , , , , h5, h6, h7] = h as [number, number, number, number, number, number, number, number];
    if (h.slice(0, 7).every((x) => x === 0) && (h7 === 0 || h7 === 1)) return true; // :: and ::1
    if ((h0 & 0xfe00) === 0xfc00 || (h0 & 0xffc0) === 0xfe80) return true; // unique local, link-local
    if (h.slice(0, 5).every((x) => x === 0) && h5 === 0xffff) return isLocalIpv4([h6 >> 8, h6 & 0xff, h7 >> 8, h7 & 0xff]); // ::ffff:a.b.c.d
    return false;
  }
  if (LOCAL_SUFFIXES.some((sfx) => host === sfx || host.endsWith(`.${sfx}`))) return true;
  // A single DNS label (no dot): resolved through the local search domain. `{{host}}` placeholders are not names.
  return !host.includes(".") && /^[\p{L}\p{N}_-]+$/u.test(host);
}

function stepFindings(s: Step): RiskFinding[] {
  const f: RiskFinding[] = [];
  switch (s.type) {
    case "file":
      if (s.op === "delete") f.push({ stepId: s.id, key: "risk.fileDelete", weight: 35, needsConfirm: true });
      else if (s.op === "write" || s.op === "move") f.push({ stepId: s.id, key: "risk.fileWrite", weight: 20, needsConfirm: true });
      // append grows/creates files and copy can overwrite its destination: both change files.
      else if (s.op === "append" || s.op === "copy") f.push({ stepId: s.id, key: "risk.fileWrite", weight: 12, needsConfirm: true });
      else f.push({ stepId: s.id, key: "risk.fileRead", weight: 6, needsConfirm: false });
      break;
    case "http":
      if (s.method === "GET") f.push({ stepId: s.id, key: "risk.networkRead", weight: 8, needsConfirm: false });
      else f.push({ stepId: s.id, key: "risk.networkSend", weight: 25, needsConfirm: true });
      if (SENSITIVE_URL.test(s.url)) f.push({ stepId: s.id, key: "risk.sensitiveUrl", weight: 20, needsConfirm: true });
      if (DYNAMIC.test(s.url)) f.push({ stepId: s.id, key: "risk.dynamicUrl", weight: 10, needsConfirm: true });
      // Even a GET leaks whatever variables or secrets are interpolated into its headers.
      if (Object.values(s.headers ?? {}).some((v) => DYNAMIC.test(v))) f.push({ stepId: s.id, key: "risk.requestVars", weight: 10, needsConfirm: true });
      if (s.body && SECRET.test(s.body)) f.push({ stepId: s.id, key: "risk.secretExposed", weight: 20, needsConfirm: true });
      if (isLocalNetworkUrl(s.url)) f.push({ stepId: s.id, key: "risk.localNetwork", weight: 15, needsConfirm: true });
      break;
    case "launchApp":
      f.push({ stepId: s.id, key: "risk.launchApp", weight: 10, needsConfirm: false });
      // What a program is told to do is only known when the flow runs; a secret there leaves the vault.
      if (s.args.some((a) => SECRET.test(a))) f.push({ stepId: s.id, key: "risk.secretExposed", weight: 20, needsConfirm: true });
      else if (s.args.some((a) => DYNAMIC.test(a))) f.push({ stepId: s.id, key: "risk.launchVars", weight: 10, needsConfirm: true });
      break;
    case "openUrl":
      if (SENSITIVE_URL.test(s.url)) f.push({ stepId: s.id, key: "risk.sensitiveUrl", weight: 15, needsConfirm: true });
      if (DYNAMIC.test(s.url)) f.push({ stepId: s.id, key: "risk.dynamicUrl", weight: 10, needsConfirm: true });
      break;
    case "type":
      if (SECRET.test(s.text)) f.push({ stepId: s.id, key: "risk.secretInput", weight: 10, needsConfirm: false });
      break;
    case "notify":
      // A secret in a notification or question is shown on screen (and kept by the OS): the flow must say so.
      if (SECRET.test(s.title) || SECRET.test(s.body)) f.push({ stepId: s.id, key: "risk.secretExposed", weight: 20, needsConfirm: true });
      break;
    case "confirm":
      if (SECRET.test(s.message)) f.push({ stepId: s.id, key: "risk.secretExposed", weight: 20, needsConfirm: true });
      break;
    case "window":
      if (s.op === "close") f.push({ stepId: s.id, key: "risk.windowClose", weight: 12, needsConfirm: false });
      if (SECRET.test(s.match.title ?? "")) f.push({ stepId: s.id, key: "risk.secretExposed", weight: 20, needsConfirm: true });
      break;
    case "androidGlobal":
      if (s.action === "lockScreen" || s.action === "powerDialog") f.push({ stepId: s.id, key: "risk.systemAction", weight: 10, needsConfirm: false });
      break;
    case "clipboard":
      if (s.op === "get") f.push({ stepId: s.id, key: "risk.clipboardRead", weight: 8, needsConfirm: false });
      // A copied secret sits in the clipboard (and clipboard history / sync) for any app to read.
      else if (s.op === "set" && SECRET.test(s.value ?? "")) f.push({ stepId: s.id, key: "risk.secretExposed", weight: 20, needsConfirm: true });
      break;
    case "ocr":
    case "findImage":
    case "pixelCheck":
    case "waitForPixel":
    case "matchScene":
      f.push({ stepId: s.id, key: "risk.screenRead", weight: 8, needsConfirm: false });
      break;
    case "loop":
      if (s.mode === "forever") f.push({ stepId: s.id, key: "risk.foreverLoop", weight: 5, needsConfirm: false });
      break;
    default:
      break;
  }
  if ((s.type === "if" || s.type === "waitFor" || s.type === "loop") && (s.condition?.scene || s.condition?.pixel)) {
    f.push({ stepId: s.id, key: "risk.screenRead", weight: 8, needsConfirm: false });
  }
  return f;
}

const PERMISSION_OF: Partial<Record<Step["type"], string>> = {
  click: "perm.input",
  move: "perm.input",
  drag: "perm.input",
  scroll: "perm.input",
  key: "perm.input",
  type: "perm.input",
  clipboard: "perm.clipboard",
  launchApp: "perm.apps",
  openUrl: "perm.browser",
  window: "perm.windows",
  http: "perm.network",
  file: "perm.files",
  ocr: "perm.screen",
  findImage: "perm.screen",
  pixelCheck: "perm.screen",
  waitForPixel: "perm.screen",
  matchScene: "perm.screen",
  notify: "perm.notifications",
  androidGlobal: "perm.accessibility",
};

export function analyzeRisk(flow: Pick<Flow, "steps" | "trigger" | "limits"> & Partial<Pick<Flow, "stage">>): RiskReport {
  const findings: RiskFinding[] = [];
  const perms = new Set<string>();
  walkSteps(flow.steps, (s) => {
    if (s.disabled) return;
    findings.push(...stepFindings(s));
    const p = PERMISSION_OF[s.type];
    if (p) perms.add(p);
    if ((s.type === "if" || s.type === "waitFor" || s.type === "loop") && (s.condition?.scene || s.condition?.pixel)) perms.add("perm.screen");
  });
  // Stage mode without the takeover pause keeps clicking even while the user grabs the mouse.
  if (flow.stage && flow.stage.pauseOnTakeover === false) findings.push({ key: "risk.stageNoTakeover", weight: 12, needsConfirm: false });
  if (flow.trigger.type === "location") {
    findings.push({ key: "risk.location", weight: 10, needsConfirm: false });
    perms.add("perm.location");
  }
  if (flow.trigger.type === "notification") {
    findings.push({ key: "risk.notificationRead", weight: 10, needsConfirm: false });
    perms.add("perm.notificationAccess");
  }
  // A gesture, like a hotkey, is a person at the mouse: attended.
  if (flow.trigger.type !== "manual" && flow.trigger.type !== "hotkey" && flow.trigger.type !== "gesture") findings.push({ key: "risk.unattended", weight: 8, needsConfirm: false });
  if (flow.limits.maxDurationMs > 3_600_000) findings.push({ key: "risk.longRun", weight: 5, needsConfirm: false });

  const score = Math.min(100, findings.reduce((a, f) => a + f.weight, 0));
  const level: RiskLevel = score >= 40 ? "high" : score >= 15 ? "medium" : "low";
  return { score, level, findings, needsConfirm: findings.some((f) => f.needsConfirm), permissions: [...perms].sort() };
}

/**
 * Risk of a flow together with every flow it reaches through "run flow" steps. A caller whose only
 * step runs another flow is exactly as risky as that flow, so the pre-run confirmation has to see
 * the called steps too. Unknown ids and cycles are skipped (the engine reports those at run time).
 */
export function analyzeRiskWithCalls(
  flow: Pick<Flow, "steps" | "trigger" | "limits"> & Partial<Pick<Flow, "stage" | "id">>,
  resolveFlow: (id: string) => Pick<Flow, "steps"> | undefined,
  maxDepth = 8,
): RiskReport {
  const seen = new Set<string>(flow.id ? [flow.id] : []);
  const called: Flow["steps"] = [];
  const collect = (steps: Flow["steps"], depth: number): void => {
    walkSteps(steps, (s) => {
      if (s.disabled || s.type !== "runFlow" || seen.has(s.flowId) || depth >= maxDepth) return;
      seen.add(s.flowId);
      const target = resolveFlow(s.flowId);
      if (!target) return;
      called.push(...target.steps);
      collect(target.steps, depth + 1);
    });
  };
  collect(flow.steps, 0);
  return called.length ? analyzeRisk({ ...flow, steps: [...flow.steps, ...called] }) : analyzeRisk(flow);
}

/**
 * The flows that `roots` reach through enabled "run flow" steps, directly or through other flows,
 * without the roots themselves. This is what a native executor has to be given along with a flow so
 * that it can resolve the calls (and include them in its own risk check).
 */
export function calledFlows<F extends Pick<Flow, "id" | "steps">>(roots: readonly F[], resolveFlow: (id: string) => F | undefined, maxDepth = 8): F[] {
  const rootIds = new Set(roots.map((f) => f.id));
  const found = new Map<string, F>();
  const collect = (steps: Flow["steps"], depth: number): void => {
    walkSteps(steps, (s) => {
      if (s.disabled || s.type !== "runFlow" || found.has(s.flowId) || depth >= maxDepth) return;
      const target = resolveFlow(s.flowId);
      if (!target) return;
      if (!rootIds.has(target.id)) found.set(target.id, target);
      else if (depth > 0) return; // a root is walked from the top anyway
      collect(target.steps, depth + 1);
    });
  };
  for (const f of roots) collect(f.steps, 0);
  return [...found.values()];
}
