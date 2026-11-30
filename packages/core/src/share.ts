/**
 * Content hashing, export/import and share-link encoding.
 * Shared flows are sanitized (no local folders, favorites, image refs) and re-validated,
 * risk-scored and linted on import so a link can never smuggle unsafe content past the user.
 */
import { parseFlow, walkSteps, type Flow, type ValidationIssue } from "./schema.js";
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
  // Scene previews are crops of the author's own screen: they are not needed to match a scene (the
  // hash is) and 32 of them alone exceed the share and Atlas size limits.
  for (const sc of copy.scenes ?? []) delete sc.thumb;
  walkSteps(copy.steps, (s) => {
    s.breakpoint = undefined;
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

export async function importFlow(text: string): Promise<ImportResult> {
  if (text.length > MAX_IMPORT_BYTES) return { ok: false, issues: [{ path: "", message: "file too large" }] };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, issues: [{ path: "", message: "not valid JSON" }] };
  }
  const env = data as Partial<ExportEnvelope>;
  const raw = env && env.format === "autoflow.flow" ? env.flow : data;
  const parsed = parseFlow(raw);
  if (!parsed.ok) return { ok: false, issues: parsed.issues };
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
