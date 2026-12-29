/**
 * Schedules that did not start because the computer slept or was off, or the phone was. The schedulers make up for a time
 * missed by up to half an hour; a later one was skipped without a word, and whoever counted on "every day at 9" learned
 * it from the work that was not done. Found by comparing the times that were due with the runs that are in the history.
 */
import { newId, nextTimes, type Flow } from "@autoflow/core";
import { getLocale, t } from "../i18n";
import { platform } from "../platform";
import { awayWindow } from "./awayFailures";
import { liveRuns } from "./runner";
import { readSeen, writeSeen, type SchedulesSeen } from "./schedulesSeen";
import { useStore } from "./store";
import { armedFlows } from "./triggers";
import { wasSuspended } from "./suspended";

const MINUTE = 60_000;
/** Until then a run may still be made up for (half an hour) and has to get into the history. */
const SETTLED_AFTER = 45 * MINUTE;
/** A run belongs to a time when it began this close to it (a clock change moves some by an hour). */
const BEFORE = 5 * MINUTE;
const AFTER = 65 * MINUTE;
/** Schedules more frequent than this are not looked at: a missed one is followed by the next at once. */
const RARE = 55 * MINUTE;

const cronOf = (f: Flow): string | null => (f.trigger.type === "schedule" && f.trigger.cron ? JSON.stringify(f.trigger) : null);

/** The times of `f` in (from, to] that no run of it belongs to. */
export function missedTimes(f: Flow, from: number, to: number, runs: readonly { flowId: string; startedAt: number; endedAt?: number; durationMs: number }[], on: string = platform): number[] {
  if (f.trigger.type !== "schedule" || !f.trigger.cron || to <= from) return [];
  // 400 times are 16 days of an hourly one; after a longer absence the latest count.
  const times = nextTimes(f.trigger, new Date(Math.max(from, to - 16 * 24 * 60 * MINUTE)), 400).map((d) => d.getTime());
  if (times.some((x, i) => i > 0 && x - times[i - 1]! < RARE)) return [];
  const mine = runs.filter((r) => r.flowId === f.id);
  // Its last run was still going at that time: skipped on purpose (one run of a flow at a time).
  // So is one that its own rest period ("not again within…") held back.
  // Android without the permission for exact alarms may start hours late: late is not missed.
  const covered = (x: number, next: number) =>
    mine.some(
      (r) =>
        (r.startedAt >= x - BEFORE && r.startedAt <= (on === "android" ? Math.max(next - BEFORE, x + AFTER) : x + AFTER)) ||
        (r.startedAt <= x && Math.max(r.endedAt ?? r.startedAt + r.durationMs, r.startedAt + f.limits.cooldownMs) >= x),
    );
  return times.filter((x, i) => x <= to && !covered(x, times[i + 1] ?? Infinity));
}

/** Call when the history is complete, and every minute while the app is open. */
export async function checkSchedules(now = Date.now()): Promise<void> {
  const st = useStore.getState();
  if (!st.runsLoaded) return;
  const seen = readSeen();
  const to = now - SETTLED_AFTER;
  const since: SchedulesSeen["since"] = {};
  // Also those under way: a paused one keeps its schedule from starting, and a notification has said so.
  const runs = [...st.runs.filter((r) => r.reason !== "missed"), ...liveRuns().map((r) => ({ ...r, endedAt: now, durationMs: 0 }))];
  const missed: { flow: Flow; times: number[] }[] = [];
  for (const f of armedFlows(st.flows, st.settings.pausedTriggers, platform)) {
    const cron = cronOf(f);
    // It could not be registered: its badge says why.
    if (!cron || st.triggerFailures[f.id]) continue;
    const known = seen?.since[f.id];
    since[f.id] = known?.cron === cron ? known : { at: now, cron };
    if (!seen || known?.cron !== cron) continue;
    const times = missedTimes(f, Math.max(seen.to, known.at), to, runs).filter((x) => !wasSuspended(x));
    if (times.length) missed.push({ flow: f, times });
  }
  // The clock set back: start over from now instead of finding everything a second time.
  // Without a note of what was looked at, the same times would be found again and again.
  if (!writeSeen({ to: Math.max(Math.min(seen?.to ?? to, now), to), since })) return;
  const at = new Intl.DateTimeFormat(getLocale(), { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  for (const { flow, times } of missed) {
    const last = times[times.length - 1]!;
    const message = times.length === 1 ? t("run.missed", { time: at.format(last) }) : t("run.missedMany", { count: times.length, time: at.format(last) });
    const away = awayWindow();
    const id = newId("r");
    await st
      .recordRun({ id, flowId: flow.id, flowName: flow.name, platform, where: "native", status: "failed", reason: "missed", error: { stepId: "", path: "", message, category: "environment" }, actions: 0, iterations: 0, steps: 0, durationMs: 0, startedAt: last, endedAt: away?.to ?? now, events: [] })
      .catch((e) => console.warn("missed schedule not saved", e));
    // Home says it to somebody who was away; at an open window it would only be a line in the history.
    if (!away) st.toast("warning", `${flow.name}: ${message}`, { label: t("run.details"), run: () => void (location.hash = `#/ledger/${encodeURIComponent(id)}`) });
  }
  if (missed.length) useStore.setState((s) => ({ runs: [...s.runs].sort((a, b) => b.startedAt - a.startedAt) }));
}

let timer: ReturnType<typeof setInterval> | undefined;
export function watchSchedules(): void {
  clearInterval(timer);
  void checkSchedules();
  timer = setInterval(() => void checkSchedules(), MINUTE);
}
