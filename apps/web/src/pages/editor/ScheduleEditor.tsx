/**
 * When a schedule starts its flow. Most people want "every day at 9": a time and weekdays, stored as a cron line that the
 * schedulers follow. An interval and the cron line itself are one tap away, and what comes out of it is shown as dates.
 */
import { useEffect, useRef, useState } from "react";
import { cronTime, describeTrigger, nextTimes, timeCron, type TimeOfDay, type Trigger } from "@autoflow/core";
import { DraftInput, parseNumberDraft } from "../../components/DraftInput";
import { Icon } from "../../components/Icon";
import { Field, Seg } from "../../components/ui";
import { tp, useLocale, useT, weekOrder, weekdayName } from "../../i18n";
import { isoToLocalInput, localInputToIso } from "../../lib/datetime";
import { tryInvoke } from "../../lib/native";
import { cronProblem } from "../../lib/triggers";
import { platform } from "../../platform";
import { PAIR } from "./fields";

type ScheduleTrigger = Extract<Trigger, { type: "schedule" }>;
type Mode = "time" | "every" | "cron";

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const PRESETS = { daily: EVERY_DAY, weekdays: [1, 2, 3, 4, 5], weekend: [0, 6] };
const UNITS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 };
type Unit = keyof typeof UNITS;
const unitOf = (ms: number): Unit => (ms % UNITS.days === 0 ? "days" : ms % UNITS.hours === 0 ? "hours" : "minutes");

/** Shorter apart, Android starts a schedule only with exact alarms (Scheduler.kt `MIN_PERIODIC_MS`). */
const SHORT_MS = 15 * 60_000;

/** Android 14+ keeps exact alarms off until they are allowed: "every day at 9" may then come hours late, without a word. */
function ExactTimes({ trigger }: { trigger: ScheduleTrigger }) {
  const t = useT();
  const [denied, setDenied] = useState(false);
  const refresh = async () => {
    const r = await tryInvoke("permissions_status", {});
    const detail = r.ok && Array.isArray(r.value) ? r.value.find((p) => p?.permission === "batteryOptimization")?.detail : undefined;
    setDenied(/exactAlarms=denied/.test(detail ?? ""));
  };
  useEffect(() => {
    if (platform !== "android") return;
    void refresh();
    const back = () => document.visibilityState === "visible" && void refresh();
    document.addEventListener("visibilitychange", back);
    return () => document.removeEventListener("visibilitychange", back);
  }, []);
  const short = !!trigger.everyMs && trigger.everyMs < SHORT_MS;
  if (!denied || !(trigger.cron || trigger.startAt || short)) return null;
  return (
    <div className="callout warn small stack-sm" role="status">
      <div><Icon name="TriangleAlert" size={16} /> {t(short ? "trigger.schedule.short" : "trigger.schedule.late")}</div>
      <div><button type="button" className="btn sm" onClick={() => void tryInvoke("permission_request", { permission: "exactAlarm" }).then(refresh)}>{t("trigger.schedule.allowExact")}</button></div>
    </div>
  );
}

export function ScheduleEditor({ trigger: tr, onChange }: { trigger: ScheduleTrigger; onChange: (t: Trigger) => void }) {
  const t = useT();
  const loc = useLocale();
  const at = cronTime(tr.cron);
  const natural: Mode = tr.everyMs ? "every" : at ? "time" : "cron";
  // Only what the trigger does not say itself: somebody looks at the cron line of a plain time.
  const [cronOpen, setCronOpen] = useState(false);
  const mode: Mode = natural === "time" && cronOpen ? "cron" : natural;
  const [chosenUnit, setUnit] = useState<Unit>(() => unitOf(tr.everyMs ?? UNITS.hours));
  // After an undo the interval may be one the chosen unit cannot say ("0.08 days").
  const unit = tr.everyMs && !Number.isInteger((tr.everyMs / UNITS[chosenUnit]) * 100) ? unitOf(tr.everyMs) : chosenUnit;
  const time: TimeOfDay = at ?? { hour: 9, minute: 0, weekdays: EVERY_DAY };
  const window = { startAt: tr.startAt, endAt: tr.endAt };
  const setTime = (patch: Partial<TimeOfDay>) => onChange({ type: "schedule", cron: timeCron({ ...time, ...patch }), ...window });
  // A look at another way of saying it does not cost the time and the days that were chosen.
  const kept = useRef<{ cron?: string; everyMs?: number }>({});
  useEffect(() => {
    if (tr.cron) kept.current.cron = tr.cron;
    if (tr.everyMs) kept.current.everyMs = tr.everyMs;
  }, [tr.cron, tr.everyMs]);
  const choose = (m: Mode) => {
    setCronOpen(m === "cron");
    if (m === "every") {
      const everyMs = kept.current.everyMs ?? UNITS.hours;
      setUnit(unitOf(everyMs));
      onChange({ type: "schedule", everyMs, ...window });
    } else if (m === "cron" && !tr.cron && kept.current.cron) onChange({ type: "schedule", cron: kept.current.cron, ...window });
    else if (m === "time" || !tr.cron) {
      const before = cronTime(tr.cron) ?? cronTime(kept.current.cron);
      onChange({ type: "schedule", cron: timeCron(before ?? { hour: 9, minute: 0, weekdays: EVERY_DAY }), ...window });
    }
  };
  const toggle = (day: number) => {
    const weekdays = time.weekdays.includes(day) ? time.weekdays.filter((d) => d !== day) : [...time.weekdays, day];
    // No day at all would be a schedule that never comes.
    if (weekdays.length) setTime({ weekdays });
  };
  const cronIssue = tr.cron ? cronProblem(tr.cron) : null;
  // An end at or before the start: the schedule can never fire, and nothing else says so.
  const windowEmpty = !!tr.startAt && !!tr.endAt && Date.parse(tr.endAt) <= Date.parse(tr.startAt);
  const next = cronIssue || windowEmpty ? [] : nextTimes(tr, new Date(), 3);
  const when = new Intl.DateTimeFormat(loc, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const same = (days: number[]) => days.join() === [...time.weekdays].sort((a, b) => a - b).join();

  return (
    <>
      <Seg<Mode> value={mode} onChange={choose} label={t("trigger.schedule.how")} options={[{ value: "time", label: t("trigger.schedule.time") }, { value: "every", label: t("trigger.schedule.every") }, { value: "cron", label: "cron" }]} />
      {mode === "time" && (
        <>
          <Field label={t("trigger.schedule.at")}>
            <input className="input" type="time" required style={{ width: "auto", minWidth: 130 }} value={`${String(time.hour).padStart(2, "0")}:${String(time.minute).padStart(2, "0")}`} onChange={(e) => {
              const m = /^(\d\d):(\d\d)/.exec(e.target.value);
              if (m) setTime({ hour: Number(m[1]), minute: Number(m[2]) });
            }} />
          </Field>
          <div className="stack-sm" role="group" aria-label={t("trigger.schedule.days")}>
            <div className="weekdays">
              {weekOrder().map((d) => (
                <button key={d} type="button" aria-pressed={time.weekdays.includes(d)} aria-label={weekdayName(d, "long")} onClick={() => toggle(d)}>{weekdayName(d)}</button>
              ))}
            </div>
            <div className="row wrap">
              {(Object.keys(PRESETS) as (keyof typeof PRESETS)[]).map((k) => (
                <button key={k} type="button" className="btn sm ghost" aria-pressed={same(PRESETS[k])} onClick={() => setTime({ weekdays: PRESETS[k] })}>{t(`trigger.schedule.${k}`)}</button>
              ))}
            </div>
          </div>
        </>
      )}
      {mode === "every" && (
        <Field label={t("editor.every")} hint={t("trigger.schedule.everyHint")}>
          <div className="input-group">
            <DraftInput<number | null>
              className="input"
              type="number"
              min={1}
              value={tr.everyMs ? Math.round((tr.everyMs / UNITS[unit]) * 100) / 100 : null}
              show={(v) => (v === null ? "" : String(v))}
              // Seven days at most, as before.
              parse={(text) => (text.trim() === "" ? null : parseNumberDraft(text, 1, (7 * UNITS.days) / UNITS[unit], true))}
              onChange={(v) => v !== null && onChange({ ...tr, everyMs: v * UNITS[unit], cron: undefined })}
            />
            <select className="select" style={{ width: "auto" }} value={unit} aria-label={t("trigger.schedule.unit")} onChange={(e) => {
              const u = e.target.value as Unit;
              const n = Math.min(Math.max(1, Math.round((tr.everyMs ?? UNITS.hours) / UNITS[unit])), (7 * UNITS.days) / UNITS[u]);
              setUnit(u);
              onChange({ ...tr, everyMs: n * UNITS[u], cron: undefined });
            }}>
              {(Object.keys(UNITS) as Unit[]).map((u) => <option key={u} value={u}>{t(`trigger.schedule.unit.${u}`)}</option>)}
            </select>
          </div>
        </Field>
      )}
      {mode === "cron" && (
        <Field label="cron" hint={t("editor.cronHint")} error={cronIssue && t("editor.cronInvalid", { issue: cronIssue })}>
          <input className="input mono" aria-invalid={cronIssue ? true : undefined} value={tr.cron ?? ""} maxLength={120} spellCheck={false} placeholder="0 9 * * 1-5" onChange={(e) => {
            setCronOpen(true);
            onChange({ ...tr, cron: e.target.value || undefined, everyMs: undefined });
          }} />
        </Field>
      )}
      {next.length === 0 && !windowEmpty && !cronIssue && tr.cron && <div className="callout warn small" role="status"><Icon name="TriangleAlert" size={16} /> {t("trigger.schedule.never")}</div>}
      {(next.length > 0 || mode === "every") && !windowEmpty && (
        <div className="callout info small" role="status">
          <Icon name="Timer" size={16} />
          <div>
            <b>{tp(describeTrigger(tr))}</b>
            {next.length > 0 && <div className="muted">{t("trigger.schedule.next")} {next.map((d) => when.format(d)).join(" · ")}</div>}
          </div>
        </div>
      )}
      <ExactTimes trigger={tr} />
      {/* Optional active window. The picker works in local time; the flow stores UTC instants. */}
      <div className="grid" style={PAIR}>
        <Field label={t("editor.startAt")}>
          <input className="input" type="datetime-local" value={isoToLocalInput(tr.startAt)} max={isoToLocalInput(tr.endAt) || undefined} onChange={(e) => onChange({ ...tr, startAt: localInputToIso(e.target.value) })} />
        </Field>
        <Field label={t("editor.endAt")}>
          <input className="input" type="datetime-local" value={isoToLocalInput(tr.endAt)} min={isoToLocalInput(tr.startAt) || undefined} onChange={(e) => onChange({ ...tr, endAt: localInputToIso(e.target.value) })} />
        </Field>
      </div>
      {windowEmpty && <div className="callout err small" role="alert"><Icon name="TriangleAlert" size={16} /> {t("editor.scheduleWindowEmpty")}</div>}
      <p className="hint">{t("editor.scheduleWindowHint")}</p>
    </>
  );
}
