/**
 * Small form fields shared by the editor's forms. A value the flow schema refuses must never reach the
 * flow: one bad field stops the whole flow from saving. So each of these keeps the typed text as a
 * draft, says what is wrong with it, and hands up only what the schema accepts.
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { parseHeaderLines } from "../../components/DraftInput";
import { Field } from "../../components/ui";
import { useT } from "../../i18n";

/** Two fields side by side only where both fit: a duration with its ms / s switch leaves 60 px to type in half a panel. */
export const PAIR: CSSProperties = { gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))" };
/** x / y / w / h: two in a row on a phone as well. */
export const COORDS: CSSProperties = { gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))" };

/**
 * A captioned group of buttons or switches. Not a <label>: a click on a label's caption, hint or gap
 * presses the first button inside it, which silently changed the value (Middle → Left, POST → GET).
 */
export function Group({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="field" role="group" aria-label={typeof label === "string" ? label : undefined}>
      <span>{label}</span>
      {children}
      {hint ? <small className="hint">{hint}</small> : null}
    </div>
  );
}

/**
 * Typed text that is only handed up while `ok`. Follows outside changes (undo, a restored version)
 * unless the field is focused; text that is not valid yet stays visible, with its error, after leaving.
 */
export function useValidDraft(value: string, ok: (text: string) => boolean, onChange: (v: string) => void) {
  const [draft, setDraft] = useState(value);
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setDraft(value);
  }, [value]);
  const valid = ok(draft);
  return {
    draft,
    valid,
    props: {
      value: draft,
      "aria-invalid": valid ? undefined : true,
      onFocus: () => { focused.current = true; },
      onBlur: () => {
        focused.current = false;
        if (valid) setDraft(value);
      },
      onChange: (e: { target: { value: string } }) => {
        setDraft(e.target.value);
        if (ok(e.target.value)) onChange(e.target.value);
      },
    } as const,
  };
}

const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,47}$/;
/** Spaces and dashes become "_" while typing: "my price" is what people write first. */
const asVarName = (text: string) => text.replace(/[\s-]/g, "_");

/** A bare variable-name input (Flow settings); `invalid` text is kept but not stored. */
export function VarNameInput({ value, onChange, required, label, onValid }: { value: string | undefined; onChange: (v: string | undefined) => void; required?: boolean; label?: string; onValid?: (ok: boolean) => void }) {
  const d = useValidDraft(value ?? "", (v) => VAR_NAME.test(v) || (!required && v === ""), (v) => onChange(v || undefined));
  useEffect(() => onValid?.(d.valid), [d.valid]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <input
      className={`input mono${d.valid ? "" : " invalid"}`}
      maxLength={48}
      spellCheck={false}
      autoCapitalize="off"
      autoComplete="off"
      aria-label={label}
      {...d.props}
      onChange={(e) => d.props.onChange({ target: { value: asVarName(e.target.value) } })}
    />
  );
}

export function VarField({ label, hint, ...rest }: { label: ReactNode; hint?: ReactNode; value: string | undefined; onChange: (v: string | undefined) => void; required?: boolean }) {
  const t = useT();
  const [ok, setOk] = useState(true);
  return (
    <Field label={label} hint={hint} error={ok ? null : t("editor.badVarName")}>
      <VarNameInput {...rest} onValid={setOk} />
    </Field>
  );
}

/** `schemes`: what the step may open or call; anything else would be refused when saving. */
function isUrl(text: string, schemes: RegExp): boolean {
  if (text.length > 2048 || !schemes.test(text)) return false;
  try {
    new URL(text);
    return true;
  } catch {
    return false;
  }
}

export function UrlField({ value, onChange, mailto }: { value: string; onChange: (v: string) => void; mailto?: boolean }) {
  const t = useT();
  const d = useValidDraft(value, (v) => isUrl(v, mailto ? /^(https?|mailto):/i : /^https?:/i), onChange);
  return (
    <Field label="URL" error={d.valid ? null : t("editor.badUrl")}>
      <input className={`input mono${d.valid ? "" : " invalid"}`} spellCheck={false} inputMode="url" autoCapitalize="off" {...d.props} />
    </Field>
  );
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/;
const showHeaders = (h: Record<string, string>) => Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\n");

/** The header map the schema accepts, and the first line it would refuse. */
export function checkHeaders(text: string): { headers: Record<string, string>; bad: string | null } {
  const headers: Record<string, string> = {};
  let bad: string | null = null;
  for (const [k, v] of Object.entries(parseHeaderLines(text))) {
    if (HEADER_NAME.test(k) && v.length <= 2000 && Object.keys(headers).length < 50) headers[k] = v;
    else bad ??= k;
  }
  return { headers, bad };
}

export function HeadersField({ value, onChange }: { value: Record<string, string>; onChange: (h: Record<string, string>) => void }) {
  const t = useT();
  const [draft, setDraft] = useState(() => showHeaders(value));
  const key = JSON.stringify(value);
  useEffect(() => {
    setDraft((d) => (JSON.stringify(checkHeaders(d).headers) === key ? d : showHeaders(value)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const { bad } = checkHeaders(draft);
  return (
    <Field label={t("editor.headers")} hint={t("editor.headersHint")} error={bad === null ? null : t("editor.badHeader", { name: bad.slice(0, 40) })}>
      <textarea
        className={`textarea mono${bad === null ? "" : " invalid"}`}
        rows={3}
        spellCheck={false}
        value={draft}
        aria-invalid={bad === null ? undefined : true}
        onChange={(e) => {
          setDraft(e.target.value);
          onChange(checkHeaders(e.target.value).headers);
        }}
        // A refused line stays, with its error; otherwise the field shows exactly what is stored.
        onBlur={() => bad === null && setDraft(showHeaders(value))}
      />
    </Field>
  );
}

const HEX = /^#?[0-9a-fA-F]{6}$/;

export function HexInput({ value, onChange, label }: { value: string; onChange: (c: string) => void; label?: string }) {
  const d = useValidDraft(value, (v) => HEX.test(v), (v) => onChange(v.startsWith("#") ? v : `#${v}`));
  return <input className={`input mono${d.valid ? "" : " invalid"}`} maxLength={7} spellCheck={false} autoComplete="off" aria-label={label} {...d.props} />;
}
