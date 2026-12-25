/**
 * Content hashing, export/import and share-link encoding.
 * Shared flows are sanitized (no local folders, favorites, image refs) and re-validated,
 * risk-scored and linted on import so a link can never smuggle unsafe content past the user.
 */
import { parseFlow, walkSteps, type Flow, type StepType, type Trigger, type ValidationIssue } from "./schema.js";
import { analyzeRisk, type RiskReport } from "./risk.js";
import { lintFlow, type LintIssue } from "./lint.js";

/** JSON with sorted keys — identical content always hashes identically. */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(",")}}`;
}

export async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const buf = await globalThis.crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Hash of the behaviour-relevant content (ignores timestamps, revision, favorite, folder). */
export async function flowContentHash(flow: Flow): Promise<string> {
  const { createdAt: _c, updatedAt: _u, revision: _r, favorite: _f, folder: _d, ...rest } = flow;
  return sha256Hex(stableStringify(rest));
}

/** Header names whose values are credentials. */
const CREDENTIAL_HEADER = /^(authorization|proxy-authorization|cookie|x-api-key|api-key|x-auth-token|x-access-token)$|token|secret|apikey|api-key|password|session/i;
/**
 * A value that only references secrets (or is empty/whitespace) carries nothing sensitive. An auth
 * scheme word is allowed only in front of at least one placeholder ("Bearer {{secret:x}}"); a bare
 * word such as `sk-ABCdef ` is a literal credential and must not pass as "secret-only".
 */
const SECRET_ONLY = /^\s*(?:(?:(?:Bearer|Basic|Token|Digest)\s+)?(?:\{\{\s*secret:[^}]+\}\}\s*)+)?$/i;

/** Secret name used in place of a literal credential header when sharing. */
export function headerSecretName(header: string): string {
  return `http_${header.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")}`.slice(0, 64);
}

export function sanitizeForSharing(flow: Flow): Flow {
  const copy: Flow = JSON.parse(JSON.stringify(flow));
  copy.favorite = false;
  delete copy.folder;
  delete copy.copyOf;
  // Scene previews are crops of the author's own screen: they are not needed to match a scene (the
  // hash is) and 32 of them alone exceed the share and Atlas size limits.
  for (const sc of copy.scenes ?? []) delete sc.thumb;
  walkSteps(copy.steps, (s) => {
    s.breakpoint = undefined;
    // A picture of the author's own screen; the click still has its place.
    if (s.type === "click") delete s.look;
    // Never publish literal credentials typed into http headers: turn them into secret references
    // the recipient fills in from their own keystore.
    if (s.type === "http") {
      for (const [k, v] of Object.entries(s.headers)) {
        if (CREDENTIAL_HEADER.test(k) && !SECRET_ONLY.test(v)) {
          const scheme = /^(Bearer|Basic|Token|Digest)\s+/i.exec(v)?.[0] ?? "";
          s.headers[k] = `${scheme}{{secret:${headerSecretName(k)}}}`;
        }
      }
    }
    if (s.type === "findImage") s.target.ref = "";
    if ("target" in s && s.target && (s.target as { kind: string }).kind === "image") (s.target as { ref: string }).ref = "";
    if (s.type === "drag") for (const t of [s.from, s.to]) if (t.kind === "image") t.ref = "";
  });
  return copy;
}

export interface ExportEnvelope {
  format: "autoflow.flow";
  version: 1;
  exportedAt: string;
  hash: string;
  flow: Flow;
}

export async function exportFlow(flow: Flow): Promise<string> {
  const clean = sanitizeForSharing(flow);
  const env: ExportEnvelope = { format: "autoflow.flow", version: 1, exportedAt: new Date().toISOString(), hash: await flowContentHash(clean), flow: clean };
  return JSON.stringify(env, null, 2);
}

export interface ImportResult {
  ok: boolean;
  flow?: Flow;
  issues: ValidationIssue[];
  risk?: RiskReport;
  lint?: LintIssue[];
  hashMatches?: boolean;
}

const MAX_IMPORT_BYTES = 2_000_000;

/**
 * Whole-file problems, reported as one issue with `path: ""` and one of these stable English
 * messages (the apps translate them; anything else is a field-level validation message).
 */
export const IMPORT_PROBLEMS = {
  tooLarge: "file too large",
  empty: "empty file",
  notJson: "not valid JSON",
  /** Starts like JSON but stops early: a cut-off download or an incomplete copy. */
  truncated: "incomplete JSON",
  /** Valid JSON, but not an object (null, a number, a list, a string). */
  notFlow: "not a flow",
  /** An "autoflow.backup" file given to the single-flow import. */
  backup: "backup file",
  /** Uses a step or trigger type this version does not know (made with a newer app). */
  newer: "made with a newer version",
} as const;

const STEP_TYPES: Record<StepType, true> = {
  click: true, move: true, drag: true, scroll: true, key: true, type: true, wait: true, waitFor: true, setVar: true, log: true, notify: true,
  confirm: true, clipboard: true, launchApp: true, openUrl: true, window: true, androidGlobal: true, http: true, file: true, ocr: true,
  findImage: true, pixelCheck: true, waitForPixel: true, matchScene: true, runFlow: true, switchProfile: true, stop: true, break: true,
  continue: true, if: true, loop: true, forEach: true, try: true, group: true,
};
const TRIGGER_TYPES: Record<Trigger["type"], true> = {
  manual: true, hotkey: true, schedule: true, appEvent: true, deviceEvent: true, location: true, notification: true, gesture: true,
};

/** True when a raw (unvalidated) flow names a step or trigger type this version does not know. */
function usesUnknownTypes(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as { steps?: unknown; trigger?: unknown };
  const stack: unknown[] = [r.steps];
  let seen = 0;
  while (stack.length && seen < 50_000) {
    const list = stack.pop();
    if (!Array.isArray(list)) continue;
    for (const s of list) {
      seen++;
      if (!s || typeof s !== "object") continue;
      const st = s as Record<string, unknown>;
      if (typeof st.type === "string" && !Object.hasOwn(STEP_TYPES, st.type)) return true;
      stack.push(st.then, st.else, st.body, st.catch);
    }
  }
  const tt = r.trigger && typeof r.trigger === "object" ? (r.trigger as { type?: unknown }).type : undefined;
  return typeof tt === "string" && !Object.hasOwn(TRIGGER_TYPES, tt);
}

const problem = (message: string): ImportResult => ({ ok: false, issues: [{ path: "", message }] });

export async function importFlow(text: string): Promise<ImportResult> {
  if (text.length > MAX_IMPORT_BYTES) return problem(IMPORT_PROBLEMS.tooLarge);
  // A UTF-8 byte order mark (some editors add one) is not part of the JSON.
  const body = text.replace(/^\uFEFF/, "").trim();
  if (!body) return problem(IMPORT_PROBLEMS.empty);
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return problem(/^[{[]/.test(body) ? IMPORT_PROBLEMS.truncated : IMPORT_PROBLEMS.notJson);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return problem(IMPORT_PROBLEMS.notFlow);
  const env = data as Omit<Partial<ExportEnvelope>, "format"> & { format?: unknown };
  if (env.format === "autoflow.backup") return problem(IMPORT_PROBLEMS.backup);
  const raw = env.format === "autoflow.flow" ? env.flow : data;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return problem(IMPORT_PROBLEMS.notFlow);
  // Written by hand, a file has no dates; that is no reason to refuse it.
  const now = new Date().toISOString();
  const parsed = parseFlow({ createdAt: now, updatedAt: now, ...raw });
  if (!parsed.ok) return usesUnknownTypes(raw) ? problem(IMPORT_PROBLEMS.newer) : { ok: false, issues: parsed.issues };
  const flow = sanitizeForSharing(parsed.flow);
  const hashMatches = env.hash ? (await flowContentHash(flow)) === env.hash : undefined;
  return { ok: true, flow, issues: [], risk: analyzeRisk(flow), lint: lintFlow(flow), hashMatches };
}

/* ----------------------------------------------------- base64url share codes */

function toB64Url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64Url(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

class TooLarge extends Error {}

/** Runs bytes through a (de)compression stream, aborting as soon as the output exceeds `maxBytes`. */
async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream, maxBytes = Infinity): Promise<Uint8Array> {
  const reader = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(stream).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new TooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** Compact, URL-safe share code (deflate-raw + base64url). */
export async function encodeShareCode(flow: Flow): Promise<string> {
  const json = new TextEncoder().encode(stableStringify(sanitizeForSharing(flow)));
  return toB64Url(await pipe(json, new CompressionStream("deflate-raw")));
}

export async function decodeShareCode(code: string): Promise<ImportResult> {
  if (code.length > 200_000) return { ok: false, issues: [{ path: "", message: "share code too large" }] };
  let bytes: Uint8Array;
  try {
    // Streamed with a cap: a small deflate "bomb" must not inflate into hundreds of MB first.
    bytes = await pipe(fromB64Url(code), new DecompressionStream("deflate-raw"), MAX_IMPORT_BYTES);
  } catch (e) {
    return { ok: false, issues: [{ path: "", message: e instanceof TooLarge ? "share code too large" : "invalid share code" }] };
  }
  return importFlow(new TextDecoder().decode(bytes));
}
