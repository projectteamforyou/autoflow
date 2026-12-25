/**
 * What a schedule trigger means in days and times: the editor picks a time and weekdays, the flow stores a cron line,
 * which the schedulers of Windows (crates/engine schedule.rs) and Android (Cron.kt) follow.
 */
import type { Trigger } from "./schema.js";

type ScheduleTrigger = Extract<Trigger, { type: "schedule" }>;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MACROS: Record<string, string> = { "@hourly": "0 * * * *", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@weekly": "0 0 * * 0", "@monthly": "0 0 1 * *", "@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *" };

export interface CronFields {
  minutes: number[];
  hours: number[];
  days: number[];
  /** 1–12. */
  months: number[];
  /** 0 (Sunday) – 6. */
  weekdays: number[];
  daysAny: boolean;
  weekdaysAny: boolean;
}

/**
 * Same grammar as both native schedulers: 5 fields, `*` or `?`, lists, ranges, steps, JAN–DEC / SUN–SAT, weekday 0–7,
 * and `@daily`-style shortcuts. Throws with the reason.
 */
export function parseCron(expr: string): CronFields {
  const trimmed = expr.trim();
  const fields = (MACROS[trimmed.toLowerCase()] ?? trimmed).split(/\s+/).filter(Boolean);
  if (fields.length !== 5) throw new Error(`5 fields needed, got ${fields.length}`);
  const spec: Array<[number, number, string[], number]> = [[0, 59, [], 0], [0, 23, [], 0], [1, 31, [], 0], [1, 12, MONTHS, 1], [0, 7, DAYS, 0]];
  const sets = spec.map(([min, max, names, base], i) => {
    const field = fields[i]!;
    const value = (v: string): number | null => (/^\+?\d+$/.test(v) ? Number(v) : names.indexOf(v.toLowerCase()) >= 0 ? names.indexOf(v.toLowerCase()) + base : null);
    const out = new Set<number>();
    for (const part of field.split(",")) {
      if (!part) throw new Error(`empty item in "${field}"`);
      const [range, step, extra] = part.split("/");
      if (extra !== undefined || (step !== undefined && (!/^\+?\d+$/.test(step) || Number(step) === 0 || Number(step) > 0xffffffff))) throw new Error(`invalid step in "${part}"`);
      let lo: number | null, hi: number | null;
      if (range === "*" || range === "?") [lo, hi] = [min, max];
      else if (range!.includes("-")) {
        const [a, b, more] = range!.split("-");
        if (more !== undefined) throw new Error(`invalid range "${part}"`);
        [lo, hi] = [value(a!), value(b!)];
      } else {
        lo = value(range!);
        hi = lo === null ? null : step !== undefined ? max : lo;
      }
      if (lo === null || hi === null) throw new Error(`invalid value in "${part}"`);
      if (lo < min || hi > max || lo > hi) throw new Error(`"${part}" is outside ${min}-${max}`);
      for (let v = lo; v <= hi; v += step === undefined ? 1 : Number(step)) out.add(v);
    }
    return out;
  });
  const sorted = (s: Set<number>) => [...s].sort((a, b) => a - b);
  const any = (f: string) => f === "*" || f === "?";
  return {
    minutes: sorted(sets[0]!), hours: sorted(sets[1]!), days: sorted(sets[2]!), months: sorted(sets[3]!),
    weekdays: sorted(new Set([...sets[4]!].map((d) => d % 7))),
    daysAny: any(fields[2]!), weekdaysAny: any(fields[4]!),
  };
}

/** One time of day on some weekdays (0 = Sunday), as the editor's picker shows it. */
export interface TimeOfDay {
  hour: number;
  minute: number;
  weekdays: number[];
}

/** The picker's view of a cron line, or null when the line says more than a time and weekdays. */
export function cronTime(cron: string | undefined): TimeOfDay | null {
  if (!cron) return null;
  let c: CronFields;
  try {
    c = parseCron(cron);
  } catch {
    return null;
  }
  if (c.minutes.length !== 1 || c.hours.length !== 1 || !c.daysAny || c.months.length !== 12) return null;
  return { hour: c.hours[0]!, minute: c.minutes[0]!, weekdays: c.weekdays };
}

export function timeCron({ hour, minute, weekdays }: TimeOfDay): string {
  const days = [...new Set(weekdays)].sort((a, b) => a - b);
  const field = !days.length || days.length === 7 ? "*" : days.join() === "1,2,3,4,5" ? "1-5" : days.join(",");
  return `${minute} ${hour} * * ${field}`;
}

/**
 * The next `count` times this schedule starts its flow, in the device's time zone. Empty when that cannot be known here
 * (an interval without a start date counts from when the trigger was switched on) or there is none.
 */
export function nextTimes(t: ScheduleTrigger, from: Date, count: number): Date[] {
  const start = t.startAt ? Date.parse(t.startAt) : undefined;
  const end = t.endAt ? Date.parse(t.endAt) : Infinity;
  const now = from.getTime();
  const out: Date[] = [];
  if (t.cron) {
    let c: CronFields;
    try {
      c = parseCron(t.cron);
    } catch {
      return [];
    }
    const after = Math.max(now, (start ?? 0) - 1);
    const day = new Date(after);
    day.setHours(0, 0, 0, 0);
    // Four years and a bit: 29 February comes round.
    for (let i = 0; i < 1500 && out.length < count; i++, day.setDate(day.getDate() + 1)) {
      if (!c.months.includes(day.getMonth() + 1)) continue;
      const date = c.days.includes(day.getDate()), weekday = c.weekdays.includes(day.getDay());
      // Both day fields given: either may match (as in every cron).
      if (!(c.daysAny ? weekday : c.weekdaysAny ? date : date || weekday)) continue;
      for (const h of c.hours) for (const m of c.minutes) {
        const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
        if (at.getTime() > end) return out;
        if (at.getTime() > after && out.length < count && at.getTime() !== out[out.length - 1]?.getTime()) out.push(at);
      }
    }
    return out;
  }
  if (!t.everyMs || start === undefined || Number.isNaN(start)) return [];
  let at = start > now ? start : start + (Math.floor((now - start) / t.everyMs) + 1) * t.everyMs;
  for (; out.length < count && at <= end; at += t.everyMs) out.push(new Date(at));
  return out;
}
