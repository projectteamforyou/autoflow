import { useT } from "../i18n";
import { DraftInput, useRefused } from "./DraftInput";
import { formatDuration, parseDuration, setDurationUnit, splitDuration, useDurationUnit, type DurationUnit } from "../lib/duration";

/**
 * A duration field: the value is milliseconds (as stored), typed in ms or seconds. The unit button switches
 * every duration field on this device; typed units ("1.5s", "2초", "1m 30s") work in either unit, and a hint
 * shows the other unit so "1500" never has to be worked out by hand.
 */
type Rest = Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "min" | "max" | "step" | "type">;
interface CommonProps {
  min?: number;
  max?: number;
  /** Arrow-key step in ms (in seconds mode at least 0.1 s). */
  step?: number;
  className?: string;
  hint?: boolean;
}

export function DurationInput({ value, onChange, ...props }: { value: number; onChange: (ms: number) => void } & CommonProps & Rest) {
  return <DurationCore {...props} value={value} onChange={(v) => v !== null && onChange(v)} />;
}

/** Same field for an optional duration: empty (or 0) means "not set". */
export function OptionalDurationInput({ value, onChange, ...props }: { value: number | undefined; onChange: (ms: number | undefined) => void } & CommonProps & Rest) {
  return <DurationCore {...props} optional value={value ?? null} onChange={(v) => onChange(v === null || v <= 0 ? undefined : v)} />;
}

function DurationCore({
  value,
  onChange,
  optional = false,
  min = 0,
  max = 86_400_000,
  step,
  className = "input",
  hint = true,
  ...rest
}: { value: number | null; onChange: (ms: number | null) => void; optional?: boolean } & CommonProps & Rest) {
  const t = useT();
  const unit = useDurationUnit();
  const parse = (text: string): number | null | undefined => {
    if (optional && !text.trim()) return null;
    const ms = parseDuration(text, unit);
    if (ms === undefined) return undefined;
    if (optional && ms <= 0) return null;
    if (ms < min || ms > max) return undefined;
    return ms;
  };
  const note = useRefused((text) => parse(text) === undefined);
  const bump = (dir: 1 | -1) => {
    const by = unit === "s" ? Math.max(100, step ?? 100) : (step ?? 1);
    const next = Math.max(min, Math.min(max, Math.round((value ?? 0) + dir * by)));
    if (next !== value) onChange(next);
  };
  const other: DurationUnit = unit === "ms" ? "s" : "ms";
  return (
    <span className="duration-input">
      <span className="input-group">
        <DraftInput<number | null>
          key={unit}
          placeholder={optional ? "—" : undefined}
          {...rest}
          className={className}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={value}
          show={(v) => (v === null ? "" : formatDuration(v, unit))}
          parse={parse}
          onChange={onChange}
          {...note.props((e) => {
            const ms = parseDuration(e.currentTarget.value, unit);
            // Only what was typed: a value from elsewhere (24 hours made in Pro) stays when somebody just passes through.
            if (ms !== undefined && ms !== value && e.currentTarget.value !== (value === null ? "" : formatDuration(value, unit)) && parse(e.currentTarget.value) === undefined) {
              const c = Math.max(min, Math.min(max, ms));
              if (c !== value) onChange(c);
            }
            rest.onBlur?.(e);
          })}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              bump(e.key === "ArrowUp" ? 1 : -1);
            }
            rest.onKeyDown?.(e);
          }}
        />
        <span className="unit-seg" role="group" aria-label={t("duration.unitGroup")}>
          {(["ms", "s"] as const).map((u) => (
            <button key={u} type="button" aria-pressed={unit === u} title={u === unit ? undefined : t("duration.switch", { unit: t(`duration.unit.${u}`) })} onClick={() => u !== unit && setDurationUnit(u)}>
              {t(`duration.unit.${u}`)}
            </button>
          ))}
        </span>
      </span>
      {note.on && <span className="field-error small" role="alert">{t("field.time", { min: durationText(min, min < 1000 ? "ms" : "s", t), max: durationText(max, "s", t) })}</span>}
      {hint && !note.on && value !== null && (unit === "s" ? value > 0 : value >= 1000) && <span className="duration-hint small muted">= {durationText(value, other, t)}</span>}
    </span>
  );
}

/** "1.5초", "1분 30초", "1500 ms" — the readable form used by the hint. */
export function durationText(ms: number, unit: DurationUnit, t: ReturnType<typeof useT>): string {
  if (unit === "ms") return `${Math.round(ms)} ${t("duration.unit.ms")}`;
  const { h, m, s } = splitDuration(ms);
  const parts: string[] = [];
  if (h) parts.push(t("duration.h", { n: h }));
  if (m) parts.push(t("duration.m", { n: m }));
  if (s || parts.length === 0) parts.push(t("duration.s", { n: s }));
  return parts.join(" ");
}
