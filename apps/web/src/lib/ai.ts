/**
 * Copilot & Studio: bring-your-own AI. AutoFlow ships no AI key and no model of its own.
 * Keys live encrypted on the device; requests go straight to the provider the user picked
 * (or through the allow-listed AutoFlow relay when the user prefers). AI output is only a
 * draft: flows are validated, linted and risk-scored before the user can save them.
 */
import { AI_PROVIDERS, chatPath, findProvider, imagesPath, type AiProviderPreset, FUNCTION_NAMES, SCHEMA_VERSION, lintFlow, newId, parseFlow, analyzeRisk, type Flow, type LintIssue, type RiskReport, type ValidationIssue } from "@autoflow/core";
import { vault } from "./crypto";
import { db } from "./db";
import { api } from "./api";
import { useStore, type AiSettings } from "./store";
import { t } from "../i18n";

export const AI_KEY = (provider: string) => `ai:${provider}`;

export const PROVIDER_PRESETS = AI_PROVIDERS;

/** The catalog entry behind the current settings (only when its base URL is unchanged, so the relay path is exact). */
export function currentPreset(ai: AiSettings): AiProviderPreset | undefined {
  const url = ai.baseUrl.trim().replace(/\/+$/, "");
  const p = findProvider(ai.presetId);
  // Changed and typed back: it is that provider again.
  return p?.baseUrl === url ? p : AI_PROVIDERS.find((x) => x.baseUrl === url && x.api === ai.provider && !x.local);
}

/**
 * Vault name of the API key: one per provider of the list, and one per server for any other address. A key saved for
 * OpenAI was sent along to whatever address was typed in after it.
 */
export function keyName(ai: AiSettings): string {
  const preset = currentPreset(ai);
  if (preset) return AI_KEY(preset.id);
  let host = "";
  try {
    host = new URL(ai.baseUrl).host.toLowerCase();
  } catch {
    /* not an address yet: no key belongs to it */
  }
  return AI_KEY(`custom:${host}`);
}

let moved: Promise<void> | undefined;
/**
 * Until 1.5.4 the key of a custom server was stored under the name of the OpenAI or Anthropic one. It goes along to the
 * server it was used with, once; left behind, it would be sent to OpenAI as soon as somebody picks that.
 */
function moveCustomKey(): Promise<void> {
  return (moved ??= (async () => {
    if (await db.get<boolean>("kv", "ai:perServer")) return;
    const { ai } = useStore.getState().settings;
    if (ai.provider !== "none" && !currentPreset(ai)) {
      const from = AI_KEY(ai.presetId && ai.presetId !== "custom" ? ai.presetId : ai.provider);
      const key = await vault.get(from);
      if (key && !(await vault.get(keyName(ai)))) {
        await vault.set(keyName(ai), key);
        await vault.delete(from);
      }
    }
    await db.put("kv", true, "ai:perServer");
  })().catch((e) => {
    moved = undefined;
    throw e;
  }));
}

/** The stored key for the server in the settings. */
export async function storedKey(ai: AiSettings): Promise<string> {
  await moveCustomKey();
  return (await vault.get(keyName(ai))) ?? "";
}

export function isLocalUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
  } catch {
    return false;
  }
}

/**
 * API keys travel in request headers, so a custom provider must use HTTPS unless it runs on this
 * machine (Ollama, LM Studio…). Credentials in the URL are refused too (they would end up in logs).
 */
export function assertSafeBaseUrl(url: string): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new AiError(t("ai.err.badUrl"));
  }
  if (u.username || u.password) throw new AiError(t("ai.err.urlCredentials"));
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLocalUrl(url))) {
    throw new AiError(t("ai.err.https"));
  }
}

export class AiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiError";
  }
}

/** A 200 answer without what was asked for: some providers put their error there. */
function unusable(data: unknown): AiError {
  const said = (data as { error?: { message?: unknown } | string } | null)?.error;
  const text = typeof said === "string" ? said : said?.message;
  return new AiError(typeof text === "string" && text ? text.slice(0, 300) : t("ai.err.badAnswer"));
}

export interface OutgoingPreview {
  provider: string;
  host: string;
  model: string;
  bytes: number;
  includes: string[];
  viaRelay: boolean;
}

export function previewRequest(ai: AiSettings, prompt: string, includes: string[]): OutgoingPreview {
  let host = "";
  try {
    host = new URL(ai.baseUrl).host;
  } catch {
    host = ai.baseUrl;
  }
  return { provider: currentPreset(ai)?.label ?? ai.provider, host, model: ai.model, bytes: new TextEncoder().encode(prompt).length, includes, viaRelay: ai.useRelay && !isLocalUrl(ai.baseUrl) && !!currentPreset(ai) };
}

interface AnthropicAnswer {
  content: { type: string; text?: string }[];
  stop_reason?: string;
}
interface ChatAnswer {
  choices: { message: { content: string }; finish_reason?: string }[];
}

async function chat(system: string, user: string, json: boolean): Promise<string> {
  const ai = useStore.getState().settings.ai;
  if (ai.provider === "none") throw new AiError(t("ai.err.off"));
  if (ai.localOnly && !isLocalUrl(ai.baseUrl)) throw new AiError(t("ai.err.localOnly"));
  assertSafeBaseUrl(ai.baseUrl);
  const key = await storedKey(ai);
  if (!key && !isLocalUrl(ai.baseUrl)) throw new AiError(t("ai.err.noKey"));
  const preset = currentPreset(ai);
  const relay = ai.useRelay && !isLocalUrl(ai.baseUrl) && preset && !preset.local ? preset : undefined;

  if (ai.provider === "anthropic") {
    const body = { model: ai.model, max_tokens: 8192, system, messages: [{ role: "user", content: user }] };
    const data = relay
      ? await viaRelay<AnthropicAnswer>(relay.id, chatPath(relay), body, key)
      : await providerFetch<AnthropicAnswer>(`${ai.baseUrl.replace(/\/+$/, "")}/messages`, body, { "x-api-key": key, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" });
    if (!Array.isArray(data?.content)) throw unusable(data);
    if (json && data.stop_reason === "max_tokens") throw new AiError(t("ai.err.cutOff"));
    return data.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
  }

  const body: Record<string, unknown> = { model: ai.model, messages: [{ role: "system", content: system }, { role: "user", content: user }] };
  // The reasoning models refuse every temperature but their own.
  if (!/(^|\/)(gpt-[5-9]|o\d)/i.test(ai.model)) body.temperature = 0.2;
  if (json) body.response_format = { type: "json_object" };
  const data =
    relay
      ? await viaRelay<ChatAnswer>(relay.id, chatPath(relay), body, key)
      : await providerFetch<ChatAnswer>(`${ai.baseUrl.replace(/\/+$/, "")}/chat/completions`, body, key ? { Authorization: `Bearer ${key}` } : {});
  const answer = data?.choices?.[0]?.message?.content;
  if (typeof answer !== "string") throw unusable(data);
  if (json && data.choices[0]!.finish_reason === "length") throw new AiError(t("ai.err.cutOff"));
  return answer;
}

/** A long flow takes a model a minute or more; the relay itself gives up at 120 s. */
const RELAY_TIMEOUT_MS = 125_000;

/** Calls the allow-listed AutoFlow relay; it answers 200 with the provider's status and body. */
async function viaRelay<T>(provider: string, path: string, body: unknown, key: string): Promise<T> {
  const r = await api<{ upstream: { status: number; body: unknown } }>("/v1/ai/relay", { method: "POST", json: { provider, path, body }, headers: { "X-Provider-Key": key }, timeoutMs: RELAY_TIMEOUT_MS });
  if (r.upstream.status >= 400) {
    const b = r.upstream.body as { error?: { message?: string } } | string;
    throw new AiError(`${r.upstream.status}: ${typeof b === "string" ? b.slice(0, 300) : (b?.error?.message ?? "provider error")}`);
  }
  return r.upstream.body as T;
}

async function providerFetch<T>(url: string, body: unknown, headers: Record<string, string>): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90_000);
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: ctrl.signal });
    const text = await res.text();
    if (!res.ok) {
      let msg = text.slice(0, 300);
      try {
        msg = JSON.parse(text)?.error?.message ?? msg;
      } catch {
        /* keep text */
      }
      throw new AiError(`${res.status}: ${msg}`);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw unusable(null); // a login page or a proxy's error page instead of the API
    }
  } catch (e) {
    if ((e as Error).name === "AbortError") throw new AiError(t("ai.err.timeout"));
    if (e instanceof TypeError) throw new AiError(isLocalUrl(url) ? t("ai.err.localUnreachable") : t("ai.err.unreachable", { relay: t("copilot.relay") }));
    throw e instanceof AiError ? e : new AiError((e as Error).message);
  } finally {
    clearTimeout(timer);
  }
}

const FLOW_SYSTEM = `You convert a user's description into an AutoFlow automation JSON document.
Return ONLY one JSON object: {"name": string, "description": string, "targets": ["windows"|"android"|"web"...], "mode": "easy"|"pro", "trigger": {...}, "variables": [...], "steps": [...], "limits": {...}}.
Rules:
- Step ids: short unique strings like "s1", "s2". Every step needs "id" and "type".
- Step types: click{target,button,clicks,holdMs,modifiers}, move{target,durationMs}, drag{from,to,durationMs}, scroll{dx,dy}, key{key,modifiers,action:"press"|"down"|"up",repeat}, type{text}, wait{ms}, waitFor{condition:{expr},timeoutMs}, setVar{name,value(expr)}, log{message}, notify{title,body}, confirm{message,resultVar?}, clipboard{op:"set"|"get",value?,var?}, launchApp{app}, openUrl{url}, window{op,match:{title?,app?}}, androidGlobal{action:"back"|"home"|"recents"|"notifications"}, http{method,url,headers:{}}, if{condition:{expr},then:[],else:[]}, loop{mode:"count"|"while"|"forever",count?,condition?,body:[]}, forEach{list(expr),itemVar,body:[]}, try{body:[],catch:[],errorVar?}, stop{}.
- Targets: {"kind":"point","x":0..1,"y":0..1,"space":"normalized"} (preferred) or {"kind":"current"}. After a findImage step with "resultVar":"found", {"kind":"calc","x":"found[0] + 40","y":"found[1]","space":"screen"} is 40 px to the right of what was found.
- Keys use KeyboardEvent.key names ("Enter","Tab","a","F5","ArrowDown"); modifiers from ["ctrl","alt","shift","meta"].
- Expressions are NOT JavaScript: operators + - * / % == != < <= > >= && || ! ?: and functions ${FUNCTION_NAMES.join(", ")}. Text fields may use {{expr}}. Never put passwords in text: use {{secret:name}}.
- Triggers: {"type":"manual"} | {"type":"hotkey","hotkey":{"key","modifiers"}} | {"type":"schedule","everyMs"} | {"type":"appEvent","event":"launched","app"} | {"type":"deviceEvent","event":"charging"} | {"type":"gesture","button":"right","modifiers":[],"directions":["down","right"],"diagonals":false,"scope":"global"} (Windows mouse gesture: strokes drawn while the button is held; directions up/down/left/right, diagonals upLeft/upRight/downLeft/downRight only with "diagonals":true, no stroke repeated twice in a row).
- Always add waits inside loops. Prefer bounded loops. Set limits.maxDurationMs sensibly.
- Never create automations that bypass CAPTCHAs, anti-cheat, security prompts, payments, or send spam. If asked, return {"refused": "<short reason>"}.`;

export interface DraftResult {
  flow?: Flow;
  issues: ValidationIssue[];
  lint: LintIssue[];
  risk?: RiskReport;
  refused?: string;
  raw: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Every `{…}` of a text that closes again, outermost first (braces inside strings do not count). */
function* objectsIn(text: string): Generator<string> {
  let budget = 5_000_000; // characters looked at: an answer full of open braces must not hang the page
  for (let from = text.indexOf("{"); from >= 0 && budget > 0; from = text.indexOf("{", from + 1)) {
    let depth = 0;
    let quoted = false;
    for (let i = from; i < text.length; i++, budget--) {
      const c = text[i];
      if (quoted) {
        if (c === "\\") i++;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        yield text.slice(from, i + 1);
        break;
      }
    }
  }
}

/**
 * The flow in an answer: bare, in a code fence, after the model's thoughts, or among sentences that have braces of
 * their own ("types {{date()}}").
 */
export function answerJson(raw: string): Record<string, unknown> {
  const text = raw.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, "").trim().slice(0, 400_000);
  const read = (s: string): unknown => {
    try {
      return JSON.parse(s);
    } catch {
      return undefined;
    }
  };
  const whole = read(text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
  if (isObject(whole)) return whole;
  let tries = 0;
  for (const part of objectsIn(text)) {
    const o = read(part);
    if (isObject(o) && (Array.isArray(o.steps) || typeof o.refused === "string")) return o;
    if (++tries > 200) break;
  }
  throw new Error("no flow in the answer");
}

/** `"trigger": null` for "none": models say it, the schema does not know it. */
function withoutNulls(v: unknown): unknown {
  if (Array.isArray(v)) return v.filter((x) => x !== null).map(withoutNulls);
  if (!isObject(v)) return v;
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, withoutNulls(x)]));
}

/**
 * Gives steps without an id (or with one already used, or one like "step 1") a new one; error jumps follow. Models often
 * leave ids out, and a draft was thrown away for "steps.0.id: Required" although nothing in it depended on the id.
 */
function fillStepIds(steps: unknown): void {
  const seen = new Set<string>();
  const renamed = new Map<string, string>();
  const jumps: Record<string, unknown>[] = [];
  const walk = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const s of list as Record<string, unknown>[]) {
      if (!isObject(s)) continue;
      const was = s.id;
      if (typeof was !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(was) || seen.has(was)) {
        s.id = newId();
        if (typeof was === "string" && !seen.has(was) && !renamed.has(was)) renamed.set(was, s.id as string);
      }
      seen.add(s.id as string);
      if (isObject(s.onError)) jumps.push(s.onError);
      for (const k of ["body", "then", "else", "catch"]) walk(s[k]);
    }
  };
  walk(steps);
  for (const j of jumps) if (typeof j.gotoStepId === "string") j.gotoStepId = renamed.get(j.gotoStepId) ?? j.gotoStepId;
}

/** Natural language → validated draft flow (never saved automatically). */
export async function draftFlow(description: string, language: string): Promise<DraftResult> {
  const raw = await chat(FLOW_SYSTEM, `Language of names/messages: ${language}.\nRequest:\n${description}`, true);
  let data: Record<string, unknown>;
  try {
    data = withoutNulls(answerJson(raw)) as Record<string, unknown>;
  } catch {
    return { issues: [{ path: "", message: t("ai.err.badAnswer") }], lint: [], raw };
  }
  if (typeof data.refused === "string") return { refused: data.refused, issues: [], lint: [], raw };
  const now = new Date().toISOString();
  fillStepIds(data.steps);
  const candidate = { ...data, schemaVersion: SCHEMA_VERSION, id: newId("f"), createdAt: now, updatedAt: now, revision: 0, tags: ["copilot"] };
  const parsed = parseFlow(candidate);
  if (!parsed.ok) return { issues: parsed.issues, lint: [], raw };
  return { flow: parsed.flow, issues: [], lint: lintFlow(parsed.flow), risk: analyzeRisk(parsed.flow), raw };
}

/** Free-form helper used by Studio (site/app planning) and "suggest improvements". */
export async function askText(system: string, prompt: string): Promise<string> {
  return chat(system, prompt, false);
}

export interface ImageRequest {
  prompt: string;
  size: "1024x1024" | "1536x1024" | "1024x1536";
  background: "auto" | "transparent" | "opaque";
  format: "png" | "webp" | "jpeg";
  quality: "low" | "medium" | "high";
}

/** Image generation through the user's OpenAI-compatible key. Returns a Blob the user can save. */
export async function generateImage(req: ImageRequest): Promise<Blob> {
  const ai = useStore.getState().settings.ai;
  const preset = currentPreset(ai);
  if (ai.provider !== "openai" || (preset && !preset.images && !preset.local)) throw new AiError(t("ai.err.noImages"));
  if (ai.localOnly && !isLocalUrl(ai.baseUrl)) throw new AiError(t("ai.err.localOnly"));
  assertSafeBaseUrl(ai.baseUrl);
  const key = await storedKey(ai);
  const body = { model: ai.imageModel, prompt: req.prompt, size: req.size, background: req.background, output_format: req.format, quality: req.quality, n: 1 };
  const data =
    ai.useRelay && !isLocalUrl(ai.baseUrl) && preset
      ? await viaRelay<{ data: { b64_json: string }[] }>(preset!.id, imagesPath(preset!), body, key)
      : await providerFetch<{ data: { b64_json: string }[] }>(`${ai.baseUrl.replace(/\/+$/, "")}/images/generations`, body, { Authorization: `Bearer ${key}` });
  const b64 = data?.data?.[0]?.b64_json;
  if (!b64) throw unusable(data);
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new Blob([bytes], { type: `image/${req.format}` });
}

export async function testConnection(): Promise<string> {
  const out = await chat("Reply with the single word: ready", "ping", false);
  return out.trim().slice(0, 80);
}
