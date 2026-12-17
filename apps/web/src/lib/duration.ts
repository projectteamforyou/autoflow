/**
 * Durations are stored in milliseconds everywhere (flows, engines, sync). People can type them in
 * milliseconds or seconds: the field has a unit switch (remembered on this device), and either unit
 * also understands typed units — "1.5s", "2초", "1m 30s", "1분 30초", "250ms" — whatever the switch says.
 */
import { useSyncExternalStore } from "react";

export type DurationUnit = "ms" | "s";

const UNIT_KEY = "af.durationUnit";
const FACTORS: Record<string, number> = {
  ms: 1,
  msec: 1,
  밀리초: 1,
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  초: 1000,
  秒: 1000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  분: 60_000,
  分: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  시간: 3_600_000,
  時間: 3_600_000,
  小时: 3_600_000,
  小時: 3_600_000,
};
const NEXT_SMALLER: Record<number, number> = { 3_600_000: 60_000, 60_000: 1000, 1000: 1 };
const TOKEN = /(\d+(?:\.\d+)?|\.\d+)\s*([a-zA-Z밀리초분시간秒分時間小时]*)\s*/y;

/**
 * Text → milliseconds, or `undefined` while it is not a duration yet ("", "1.", "1분 ").
 * A bare number is in `unit`; "1,5" is read as 1.5 (comma decimals).
 */
export function parseDuration(text: string, unit: DurationUnit): number | undefined {
  let src = text.trim().toLowerCase();
  // "1,500" / "10 000" / "1.500" typed as milliseconds are thousands separators (the old number fields refused them;
  // read as decimals they would silently save 2 ms). In seconds, "1,5" stays a decimal comma.
  const grouped = /^(\d{1,3})((?:[,.\u00a0\u202f ]\d{3})+)(\s*ms)?$/.exec(src);
  if (grouped && (unit === "ms" || grouped[3])) src = ((grouped[1] ?? "") + (grouped[2] ?? "")).replace(/[,.\u00a0\u202f ]/g, "") + (grouped[3] ?? "");
  src = src.replace(/(\d),(\d)/g, "$1.$2");
  if (!src) return undefined;
  let total = 0;
  let pos = 0;
  let parts = 0;
  let lastFactor = 0;
  TOKEN.lastIndex = 0;
  while (pos < src.length) {
    TOKEN.lastIndex = pos;
    const m = TOKEN.exec(src);
    if (!m || m.index !== pos || m[0].length === 0) return undefined;
    const n = Number(m[1]);
    const suffix = m[2] ?? "";
    // A bare number after a unit ("1m 30", "1분 30") is the next smaller unit: seconds after minutes, etc.
    // Nothing is smaller than ms: "250ms 5" is not a duration.
    if (!suffix && lastFactor === 1) return undefined;
    const factor = suffix ? FACTORS[suffix] : lastFactor ? (NEXT_SMALLER[lastFactor] ?? 1) : unit === "s" ? 1000 : 1;
    if (factor === undefined || !Number.isFinite(n)) return undefined;
    total += n * factor;
    lastFactor = factor;
    pos = TOKEN.lastIndex;
    parts++;
  }
  if (parts === 0 || !Number.isFinite(total)) return undefined;
  return Math.round(total);
}

/** Milliseconds as the field shows them in `unit` ("1500" or "1.5"; at most 3 decimals for seconds). */
export function formatDuration(ms: number, unit: DurationUnit): string {
  if (unit === "ms") return String(Math.round(ms));
  return String(Math.round(ms) / 1000);
}

/** Readable form for the hint next to the field: { h, m, s } with s possibly fractional. */
export function splitDuration(ms: number): { h: number; m: number; s: number } {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor((total % 3_600_000) / 60_000);
  const s = (total % 60_000) / 1000;
  return { h, m, s };
}

// --- the remembered unit (one choice for every duration field on this device) ---

let current: DurationUnit = readUnit();
const listeners = new Set<() => void>();

function readUnit(): DurationUnit {
  try {
    return globalThis.localStorage?.getItem(UNIT_KEY) === "s" ? "s" : "ms";
  } catch {
    return "ms";
  }
}

export function setDurationUnit(unit: DurationUnit) {
  current = unit;
  try {
    globalThis.localStorage?.setItem(UNIT_KEY, unit);
  } catch {
    /* private mode: the choice lasts for this session */
  }
  for (const l of listeners) l();
}

export function useDurationUnit(): DurationUnit {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
    () => current,
  );
}
