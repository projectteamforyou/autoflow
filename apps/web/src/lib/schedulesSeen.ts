/** What `missedRuns.ts` has looked at. Apart from it, for the store: a run deleted by hand is no missed one. */
const KEY = "af.schedules";

export interface SchedulesSeen {
  /** Everything due before this has been looked at. */
  to: number;
  /** When each schedule was first seen armed as it is now: earlier times were not its business. */
  since: Record<string, { at: number; cron: string }>;
}

export function readSeen(): SchedulesSeen | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as SchedulesSeen | null;
    return v && typeof v.to === "number" && v.since && typeof v.since === "object" ? v : null;
  } catch {
    return null;
  }
}

export function writeSeen(v: SchedulesSeen): boolean {
  try {
    localStorage.setItem(KEY, JSON.stringify(v));
    return true;
  } catch {
    return false;
  }
}

/** The history no longer tells which schedules ran: start over from now. */
export function historyIncomplete(now = Date.now()): void {
  const seen = readSeen();
  if (seen) writeSeen({ ...seen, to: Math.max(seen.to, now) });
}
