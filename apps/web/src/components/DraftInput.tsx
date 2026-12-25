/**
 * Text inputs whose stored value is parsed from what is typed (a list, a map, a number).
 * Rendering the parsed value straight back into the field eats keystrokes: "work," becomes "work",
 * "Accept" (no colon yet) becomes "", "-" becomes 0. These keep the typed text as a local draft, hand
 * the parsed value up on every change, and only replace the draft when the value changes from outside.
 */
import { useEffect, useRef, useState } from "react";
import { formatNumber, useT } from "../i18n";

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** `parse` returns `undefined` for text that is not a value yet (the stored value is left alone). */
export function useDraft<T>(value: T, show: (v: T) => string, parse: (text: string) => T | undefined): { draft: string; type: (text: string) => T | undefined; settle: () => void } {
  const [draft, setDraft] = useState(() => show(value));
  const fns = useRef({ show, parse });
  fns.current = { show, parse };
  const key = JSON.stringify(value);
  useEffect(() => {
    setDraft((d) => (sameJson(fns.current.parse(d), value) ? d : fns.current.show(value)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return {
    draft,
    type: (text) => {
      setDraft(text);
      return fns.current.parse(text);
    },
    settle: () => setDraft(fns.current.show(value)),
  };
}

export function DraftInput<T>({ value, show, parse, onChange, ...rest }: { value: T; show: (v: T) => string; parse: (text: string) => T | undefined; onChange: (v: T) => void } & Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange">) {
  const d = useDraft(value, show, parse);
  return (
    <input
      {...rest}
      value={d.draft}
      onChange={(e) => {
        const v = d.type(e.target.value);
        if (v !== undefined) onChange(v);
      }}
      onBlur={(e) => {
        d.settle();
        rest.onBlur?.(e);
      }}
    />
  );
}

export function DraftTextarea<T>({ value, show, parse, onChange, ...rest }: { value: T; show: (v: T) => string; parse: (text: string) => T | undefined; onChange: (v: T) => void } & Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange">) {
  const d = useDraft(value, show, parse);
  return (
    <textarea
      {...rest}
      value={d.draft}
      onChange={(e) => {
        const v = d.type(e.target.value);
        if (v !== undefined) onChange(v);
      }}
      onBlur={(e) => {
        d.settle();
        rest.onBlur?.(e);
      }}
    />
  );
}

/** Whether the field holds something it cannot take. The word about it stays a moment after the field is left. */
export function useRefused(refused: (text: string) => boolean) {
  const [on, setOn] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    on,
    props: (onBlur?: React.FocusEventHandler<HTMLInputElement>) => ({
      "aria-invalid": on || undefined,
      onInput: (e: React.FormEvent<HTMLInputElement>) => {
        clearTimeout(timer.current);
        setOn(e.currentTarget.value.trim() !== "" && refused(e.currentTarget.value));
      },
      onBlur: (e: React.FocusEvent<HTMLInputElement>) => {
        onBlur?.(e);
        if (on) timer.current = setTimeout(() => setOn(false), 5000);
      },
    }),
  };
}

/** A number that may be mid-typing ("-", "1.", ""): `undefined` until it is a finite number, then clamped (and rounded for whole-number fields). */
export function parseNumberDraft(text: string, min: number, max: number, whole: boolean): number | undefined {
  const n = Number(text);
  if (text.trim() === "" || !Number.isFinite(n)) return undefined;
  const c = Math.max(min, Math.min(max, n));
  return whole ? Math.round(c) : c;
}

/** "Name: value" lines → header map. Lines without a colon are still being typed and are skipped. */
export function parseHeaderLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf(":");
    const name = i > 0 ? line.slice(0, i).trim() : "";
    if (name) out[name] = line.slice(i + 1).trim();
  }
  return out;
}

/**
 * A number field that lets people type freely: the stored value only changes once the text is a
 * number inside [min, max] (so "0.5", "50" or clearing the field to retype it are not clamped on
 * every keystroke), and leaving the field shows the stored value again.
 */
export function NumberInput({ value, min, max, integer, onChange, ...rest }: { value: number; min?: number; max?: number; integer?: boolean; onChange: (v: number) => void } & Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "min" | "max" | "type">) {
  const parse = (text: string): number | undefined => {
    if (!text.trim()) return undefined;
    const n = Number(text);
    if (!Number.isFinite(n)) return undefined;
    if (integer && !Number.isInteger(n)) return undefined;
    if ((min !== undefined && n < min) || (max !== undefined && n > max)) return undefined;
    return n;
  };
  const t = useT();
  const note = useRefused((text) => parse(text) === undefined);
  const says = min !== undefined && max !== undefined ? t("field.range", { min: formatNumber(min), max: formatNumber(max) }) : min !== undefined ? t("field.min", { min: formatNumber(min) }) : t("field.number");
  // Outside its range the stored value stays; without a word it looked as if the field had ignored the person.
  return (
    <>
      <DraftInput {...rest} type="number" inputMode={integer ? "numeric" : "decimal"} min={min} max={max} value={value} show={(v) => String(v)} parse={parse} onChange={onChange} {...note.props((e) => {
        // Typing "400" passes 4 and 40, which were stored on the way: what counts is the limit nearest to what was typed.
        const n = Number(e.currentTarget.value);
        if (e.currentTarget.value !== String(value) && e.currentTarget.value.trim() && Number.isFinite(n) && parse(e.currentTarget.value) === undefined) {
          const c = Math.max(min ?? -Infinity, Math.min(max ?? Infinity, integer ? Math.round(n) : n));
          if (c !== value) onChange(c);
        }
        rest.onBlur?.(e);
      })} />
      {note.on && <span className="field-error small" role="alert">{says}</span>}
    </>
  );
}
