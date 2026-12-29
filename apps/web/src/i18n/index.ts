/**
 * i18n: English is the typed source dictionary; other locales are JSON files with the same keys
 * (missing keys fall back to English). Explain/target/trigger phrases from @autoflow/core are
 * merged in so one dictionary covers the whole app.
 */
import { useSyncExternalStore } from "react";
import { EXPLAIN_EN, LOCALES, matchLocale, format, renderPhrase, type LocaleCode, type Phrase } from "@autoflow/core";
import { en } from "./en";

export type Dict = Record<string, string>;
export type MessageKey = keyof typeof en | (string & {});

const base: Dict = { ...EXPLAIN_EN, ...en };
const loaders = import.meta.glob<{ default: Dict }>("./locales/*.json");

let current: LocaleCode = "en";
let dict: Dict = base;
const subs = new Set<() => void>();

function stored(): LocaleCode | null {
  try {
    // "af-lang" is the language picked on the marketing site (same origin), used until the app has its own.
    const v = localStorage.getItem("af.locale") ?? localStorage.getItem("af-lang");
    return v && LOCALES.some((l) => l.code === v) ? (v as LocaleCode) : null;
  } catch {
    return null;
  }
}

/**
 * The language to start in. In the Android app a language set for the app in the system settings (or a new language of
 * the phone) wins over the one the app had: the system's own dialogs switch, and half of the app did not.
 */
export function initialLocale(followSystem = false): LocaleCode {
  const system = matchLocale(typeof navigator !== "undefined" ? navigator.languages ?? [navigator.language] : []);
  try {
    const last = localStorage.getItem("af.system");
    localStorage.setItem("af.system", system);
    if (followSystem && last && last !== system) {
      localStorage.removeItem("af.locale");
      return system;
    }
  } catch {
    /* private mode */
  }
  return stored() ?? system;
}

/**
 * Switches the UI language. The language file is loaded on demand; when that fails (offline, or an
 * old page asking for a file name a newer deploy replaced) it is tried once more, and otherwise the
 * current language stays and the promise resolves `false` instead of rejecting into nowhere.
 */
export async function setLocale(code: LocaleCode, remember = true): Promise<boolean> {
  let next: Dict = base;
  if (code !== "en") {
    const load = loaders[`./locales/${code}.json`];
    if (load) {
      let loaded: Dict | null = null;
      for (let attempt = 0; attempt < 2 && !loaded; attempt++) {
        try {
          loaded = (await load()).default;
        } catch (e) {
          if (attempt === 1) {
            console.warn(`language ${code} could not be loaded`, e);
            return false;
          }
          await new Promise((r) => setTimeout(r, 800));
        }
      }
      next = { ...base, ...loaded! };
    }
  }
  current = code;
  dict = next;
  try {
    // Only a choice: a language found out at the first start would look like one for ever.
    if (remember) localStorage.setItem("af.locale", code);
  } catch {
    /* private mode */
  }
  if (typeof document !== "undefined") {
    document.documentElement.lang = code;
    document.documentElement.dir = LOCALES.find((l) => l.code === code)?.dir ?? "ltr";
  }
  subs.forEach((s) => s());
  return true;
}

export function getLocale(): LocaleCode {
  return current;
}

let rules: { locale: string; r: Intl.PluralRules } | null = null;
/** "1 action" next to "{n} actions": the entry `<key>#one` (or another CLDR form), where the dictionary has it. */
function pluralForm(key: string, n: number): string | undefined {
  if (rules?.locale !== current) rules = { locale: current, r: new Intl.PluralRules(current) };
  // Languages without plural forms (ko, ja, zh, vi, id) only ever ask for "other", so English's "#one" stays out of them.
  return dict[`${key}#${rules.r.select(n)}`];
}

export function t(key: MessageKey, params?: Record<string, string | number>): string {
  const template = (typeof params?.n === "number" ? pluralForm(key, params.n) : undefined) ?? dict[key] ?? base[key] ?? String(key);
  return params ? format(template, params) : template;
}

/** Short names of weekdays (0 = Sunday) in the current language. */
export function weekdayName(day: number, style: "short" | "long" | "narrow" = "short"): string {
  // 4 January 1970 was a Sunday.
  return new Intl.DateTimeFormat(current, { weekday: style, timeZone: "UTC" }).format(new Date(Date.UTC(1970, 0, 4 + day)));
}

/** The days of a week as calendars here show them. */
export function weekOrder(): number[] {
  return ["en", "ko", "ja", "zh-TW", "pt-BR"].includes(current) ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5, 6, 0];
}

/** Core writes times as "30m 5s": in the user's own units. */
function localTimes(p: Phrase): Phrase {
  const units: Record<string, string> = { h: "duration.h", m: "duration.m", s: "duration.s" };
  const params = p.params && Object.fromEntries(Object.entries(p.params).map(([k, v]) => [k, (k === "s" || k === "j" || k === "every") && /^\d+(\.\d+)?(ms|[hms])( \d+[ms])*$/.test(String(v)) ? String(v).replace(/([\d.]+)(ms|[hms])/g, (_, n: string, u: string) => (u === "ms" ? formatDuration(Number(n)) : t(units[u]!, { n }))) : v]));
  const nested = p.nested && Object.fromEntries(Object.entries(p.nested).map(([k, v]) => [k, localTimes(v)]));
  // "Press Enter ×1" says no more than "Press Enter".
  if (p.key === "explain.key.press" && Number(p.params?.n) === 1) p = { ...p, key: "explain.key.pressOnce" };
  return { ...p, ...(params && { params }), ...(nested && { nested }) };
}

export function tp(p: Phrase): string {
  p = localTimes(p);
  if (p.key === "trigger.daysAt" && p.params?.d) p = { ...p, params: { ...p.params, days: weekOrder().filter((d) => String(p.params!.d).split(",").includes(String(d))).map((d) => weekdayName(d)).join(", ") } };
  return renderPhrase(p, (k) => dict[k] ?? base[k]);
}

function subscribe(cb: () => void) {
  subs.add(cb);
  return () => subs.delete(cb);
}

/** Calls `cb` after every language change; returns the unsubscribe function. */
export function onLocaleChange(cb: () => void): () => void {
  subscribe(cb);
  return () => void subs.delete(cb);
}

/** Re-renders the component when the language changes. */
export function useLocale(): LocaleCode {
  return useSyncExternalStore(subscribe, () => current, () => current);
}

export function useT(): typeof t {
  useLocale();
  return t;
}

export function formatNumber(n: number): string {
  return new Intl.NumberFormat(current).format(n);
}

// Unit formatters for formatDuration in the current language (English keeps its compact "3 min 20 s").
let unitCache: { locale: string; f: Record<"millisecond" | "second" | "minute" | "hour", Intl.NumberFormat> } | null = null;
function unitFormat(): Record<"millisecond" | "second" | "minute" | "hour", Intl.NumberFormat> | null {
  if (current === "en") return null;
  if (unitCache?.locale !== current) {
    try {
      const mk = (unit: string) => new Intl.NumberFormat(current, { style: "unit", unit, unitDisplay: "short", maximumFractionDigits: 1 });
      unitCache = { locale: current, f: { millisecond: mk("millisecond"), second: mk("second"), minute: mk("minute"), hour: mk("hour") } };
    } catch {
      return null;
    }
  }
  return unitCache.f;
}

/** "250 ms", "2.5 s", "3 min 20 s", "2 h 5 min" — with the units of the current language (a Korean summary read "3 min 20 s"). */
export function formatDuration(ms: number): string {
  const u = unitFormat();
  // Vietnamese has no short form of its own ("100 mili giây").
  if (ms < 1000) return u && current !== "vi" ? u.millisecond.format(ms) : `${ms} ms`;
  const s = ms / 1000;
  if (s < 60) {
    const v = s < 10 ? Number(s.toFixed(1)) : Math.round(s);
    return u ? u.second.format(v) : `${s < 10 ? s.toFixed(1) : v} s`;
  }
  // Rounded once, so 119.6 s is "2 min", never "1 min 60 s".
  const total = Math.round(s);
  const m = Math.floor(total / 60);
  // "10 min", not "10 min 0 s".
  const two = (a: string, b: string, rest: number) => (rest ? `${a} ${b}` : a);
  if (m < 60) return two(u ? u.minute.format(m) : `${m} min`, u ? u.second.format(total % 60) : `${total % 60} s`, total % 60);
  return two(u ? u.hour.format(Math.floor(m / 60)) : `${Math.floor(m / 60)} h`, u ? u.minute.format(m % 60) : `${m % 60} min`, m % 60);
}

// Creating an Intl formatter costs far more than using one: a Library of 500 cards built one per card per render.
let rtfCache: { locale: string; rtf: Intl.RelativeTimeFormat } | null = null;
function relativeFormat(): Intl.RelativeTimeFormat {
  if (rtfCache?.locale !== current) rtfCache = { locale: current, rtf: new Intl.RelativeTimeFormat(current, { numeric: "auto" }) };
  return rtfCache.rtf;
}

export function formatRelative(ts: number): string {
  const diff = ts - Date.now();
  const abs = Math.abs(diff);
  const rtf = relativeFormat();
  if (abs < 60_000) return rtf.format(Math.round(diff / 1000), "second");
  if (abs < 3_600_000) return rtf.format(Math.round(diff / 60_000), "minute");
  if (abs < 86_400_000) return rtf.format(Math.round(diff / 3_600_000), "hour");
  return rtf.format(Math.round(diff / 86_400_000), "day");
}
