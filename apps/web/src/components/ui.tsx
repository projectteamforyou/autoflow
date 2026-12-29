import { useEffect, useId, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { analyzeRisk, analyzeRiskWithCalls, hotkeyToString, type Flow, type Hotkey, type RiskLevel } from "@autoflow/core";
import { Icon } from "./Icon";
import { useT } from "../i18n";
import { confirmDialog } from "../lib/dialog";
import { isTopModal, popModal, pushModal } from "../lib/modalStack";
import { invoke, shell, platform } from "../platform";
import { useStore } from "../lib/store";
import { errorText } from "../lib/errorText";

/**
 * `dirty`: something long was entered that is gone when this closes. A click beside it is then ignored, and Esc and the ✕
 * ask first. Text typed or pasted into a text area counts without being told.
 */
export function Modal({ title, icon, onClose, children, footer, wide, dirty }: { title: ReactNode; icon?: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean; dirty?: boolean }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // Callers pass inline arrows for onClose, so the trap must not re-run (and re-focus) on every render.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  /** What the text areas held when the dialog opened (one that came later: nothing). */
  const texts = useRef(new Map<HTMLTextAreaElement, string>());
  const isDirty = () => dirtyRef.current ?? [...(ref.current?.querySelectorAll("textarea") ?? [])].some((x) => x.value !== (texts.current.get(x) ?? ""));
  const leave = () => {
    if (!isDirty()) return onCloseRef.current();
    void confirmDialog({ title: t("modal.discardTitle"), tone: "warning", confirmLabel: t("common.discard"), cancelLabel: t("modal.keepEditing") }).then((ok) => ok && onCloseRef.current());
  };
  const leaveRef = useRef(leave);
  leaveRef.current = leave;
  useEffect(() => {
    for (const x of ref.current?.querySelectorAll("textarea") ?? []) texts.current.set(x, x.value);
    const prev = document.activeElement as HTMLElement | null;
    const el = ref.current;
    // First a field to type in, then the main action, and only then any button (the header's Close comes first in the DOM).
    const pick = (sel: string) => el?.querySelector<HTMLElement>(sel);
    // A caller can name the safe default ([data-autofocus], e.g. Cancel on a risk warning): a stray Enter must not approve it.
    (pick("[data-autofocus]") ?? pick("input:not([type=hidden]):not([disabled]), textarea, select") ?? pick("button.primary") ?? pick("button"))?.focus();
    // Every open modal listens on window; only the top-most one reacts (lib/modalStack.ts).
    const id = pushModal();
    const onKey = (e: KeyboardEvent) => {
      if (!isTopModal(id)) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        leaveRef.current();
      }
      if (e.key === "Tab" && el) {
        const items = [...el.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex='-1'])")];
        if (!items.length) return;
        const first = items[0]!;
        const last = items[items.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      popModal(id);
      prev?.focus?.();
    };
  }, []);
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && !isDirty() && onClose()}>
      <div className={`modal${wide ? " wide" : ""}`} role="dialog" aria-modal="true" aria-labelledby={titleId} ref={ref}>
        <div className="modal-head">
          {icon && (
            <div className="tile-icon" style={{ background: "var(--af-gradient)" }}>
              <Icon name={icon} />
            </div>
          )}
          <h2 id={titleId} className="grow">{title}</h2>
          <button className="btn ghost icon sm" onClick={leave} aria-label={t("common.close")}>
            <Icon name="X" />
          </button>
        </div>
        {children}
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <label className="switch" title={label}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} aria-label={label} />
      <span />
    </label>
  );
}

export function Field({ label, hint, children, error }: { label: ReactNode; hint?: ReactNode; children: ReactNode; error?: string | null }) {
  // A click on the caption, hint or a gap goes to the first control inside. For a text box that is the point of a
  // label; for a button it pressed the first one ("Middle" → "Left") without the user having touched it.
  const onClick = (e: MouseEvent<HTMLLabelElement>) => {
    const hit = (e.target as Element).closest("a, button, input, select, textarea, label");
    if (hit === e.currentTarget && e.currentTarget.control instanceof HTMLButtonElement) e.preventDefault();
  };
  return (
    <label className="field" onClick={onClick}>
      <span>{label}</span>
      {children}
      {error ? <small className="hint" style={{ color: "var(--af-danger)" }}>{error}</small> : hint ? <small className="hint">{hint}</small> : null}
    </label>
  );
}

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
 * One of several options. Pressing the active one does nothing, so `onChange` may reset dependent values.
 * `reselect`: the shown value is only an approximation of the real one, and pressing it still has a meaning.
 */
export function Seg<T extends string>({ value, options, onChange, label, reselect }: { value: T; options: { value: T; label: ReactNode; icon?: string; name?: string }[]; onChange: (v: T) => void; label?: string; reselect?: boolean }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={value === o.value} aria-label={o.name} title={o.name} onClick={() => (reselect || o.value !== value) && onChange(o.value)}>
          {o.icon && <Icon name={o.icon} size={15} />}
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * `library`: the flows "run flow" steps can reach. A flow that only calls a risky one is as risky as
 * that flow (the pre-run approval says so), so a library flow's badge must not read "low".
 */
// Flows are immutable in the store, so a report stays valid for the same flow object and library array.
// Without this every Library card re-walked its steps (and the flows they call) on each search keystroke.
const riskCache = new WeakMap<object, { library: readonly Flow[] | undefined; r: { level: RiskLevel; score: number | undefined } }>();
function riskOf(flow: Pick<Flow, "steps" | "trigger" | "limits"> & Partial<Pick<Flow, "id">>, library?: readonly Flow[]): { level: RiskLevel; score: number | undefined } {
  const hit = riskCache.get(flow);
  if (hit && hit.library === library) return hit.r;
  const rep = library ? analyzeRiskWithCalls(flow, (id) => library.find((f) => f.id === id)) : analyzeRisk(flow);
  const r = { level: rep.level, score: rep.score as number | undefined };
  riskCache.set(flow, { library, r });
  return r;
}

export function SafetyBadge({ flow, level, library }: { flow?: Pick<Flow, "steps" | "trigger" | "limits"> & Partial<Pick<Flow, "id">>; level?: RiskLevel; library?: readonly Flow[] }) {
  const t = useT();
  const r = level ? { level, score: undefined as number | undefined } : riskOf(flow!, library);
  return (
    <span className={`badge ${r.level}`} title={t("safety.tooltip")}>
      <Icon name={r.level === "low" ? "ShieldCheck" : "ShieldAlert"} size={13} />
      <span className="lbl">
        {t(`safety.${r.level}`)}
        {r.score !== undefined && r.score > 0 ? ` · ${r.score}` : ""}
      </span>
    </span>
  );
}

export function FlowIcon({ flow, size = 40 }: { flow: Pick<Flow, "icon" | "color">; size?: number }) {
  return (
    <div className="tile-icon" style={{ width: size, height: size, background: `linear-gradient(135deg, ${flow.color}, ${flow.color}99)` }}>
      <Icon name={flow.icon} size={Math.round(size * 0.48)} />
    </div>
  );
}

export function Empty({ icon, title, body, action }: { icon: string; title: string; body?: string; action?: ReactNode }) {
  return (
    <div className="empty">
      <div className="tile-icon">
        <Icon name={icon} size={26} />
      </div>
      <h2 className="h3">{title}</h2>
      {body && <p className="small">{body}</p>}
      {action}
    </div>
  );
}

const MOD_KEYS = new Set(["Control", "Alt", "Shift", "Meta", "OS", "AltGraph"]);

/** Keys of the number pad that have a name of their own: Ctrl+Numpad0 is not Ctrl+0 for Windows. */
const NUMPAD = /^Numpad([0-9]|Add|Subtract|Multiply|Divide|Decimal)$/;
/** What browsers report for a key that has no name or has not made its letter yet; nothing could be pressed or listened for. */
const NO_KEY = new Set(["Dead", "Process", "Unidentified", "Compose", "ZenkakuHankaku", "Alphanumeric", ""]);

/** The key as the engines know it; null while there is none (a modifier alone, a key that cannot be used). */
export function keyFromEvent(e: KeyboardEvent | React.KeyboardEvent): Hotkey | null {
  // The browser's own form filling sends "keydown" events without a key.
  if (typeof e.key !== "string" || typeof e.code !== "string" || MOD_KEYS.has(e.key)) return null;
  // @ on a German keyboard is AltGr+Q: the character, whose keys the engine finds by itself. AltGr counts as Ctrl+Alt.
  if (e.getModifierState?.("AltGraph") && [...e.key].length === 1) return { key: e.key, modifiers: e.metaKey ? ["meta"] : [] };
  const modifiers: Hotkey["modifiers"] = [];
  if (e.ctrlKey) modifiers.push("ctrl");
  if (e.altKey) modifiers.push("alt");
  // Shift counts for named keys, for letters and digits (Ctrl+Shift+K is not Ctrl+K), and whenever
  // another modifier is held. A bare shifted symbol ("?", "!") is just that character.
  const plain = e.code.startsWith("Key") || e.code.startsWith("Digit") || /^[a-z]$/i.test(e.key);
  if (e.shiftKey && (e.key.length !== 1 || plain || e.ctrlKey || e.altKey || e.metaKey)) modifiers.push("shift");
  if (e.metaKey) modifiers.push("meta");
  const key = keyName(e);
  return key === null ? null : { key, modifiers };
}

/** The character of a number pad key ("Numpad0"), which hotkeys saved before 1.5.1 have; other keys as they are. */
export const withoutNumpad = (h: Hotkey): Hotkey => {
  const c = NUMPAD.exec(h.key)?.[1];
  return c ? { ...h, key: { Add: "+", Subtract: "-", Multiply: "*", Divide: "/", Decimal: "." }[c] ?? c } : h;
};

function keyName(e: KeyboardEvent | React.KeyboardEvent): string | null {
  if (NUMPAD.test(e.code) && e.key.length === 1) return e.code;
  // A Latin letter is what the keyboard's layout says: "A" of a French keyboard is where "Q" is on others.
  if (/^[a-z]$/i.test(e.key)) return e.key.toUpperCase();
  // Another script, or an input method that is still composing: the letter Windows knows the key by.
  // keyCode is Windows' own number for the key: a letter for "ф", but not for the "," a French keyboard has at KeyM.
  if (e.code.startsWith("Key") && (e.keyCode === 0 || e.keyCode === 229 || (e.keyCode >= 65 && e.keyCode <= 90))) return e.keyCode >= 65 && e.keyCode <= 90 ? String.fromCharCode(e.keyCode) : e.code.slice(3);
  if (e.code.startsWith("Digit")) return e.code.slice(5);
  if (NO_KEY.has(e.key)) return null;
  if (e.key === " ") return "Space";
  if (e.key === "Cancel") return "Pause"; // Ctrl+Pause
  if (e.key.length !== 1) return e.key;
  const upper = e.key.toUpperCase();
  return upper.length === 1 ? upper : e.key; // ß has no capital of one letter
}

/** Click, then press a key combination. Esc cancels; Backspace clears (when allowed). */
export function HotkeyInput({ value, onChange, allowClear, label, empty, listen }: { value?: Hotkey; onChange: (h: Hotkey | undefined) => void; allowClear?: boolean; label?: string; /** Shown while there is no key, instead of "Not set". */ empty?: string; /** Listens as soon as it appears: the key to press is the next thing to do. */ listen?: boolean }) {
  const t = useT();
  const [listening, setListening] = useState(!!listen);
  const btn = useRef<HTMLButtonElement>(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!listen) return;
    btn.current?.scrollIntoView?.({ block: "center" });
    btn.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (!listening) return;
    const onKey = (e: KeyboardEvent) => {
      // Plain Tab / Shift+Tab is never a usable global hotkey: it leaves the field (keyboard-only use) instead of
      // becoming one that the flow then refuses.
      if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) return setListening(false);
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape" && !e.ctrlKey && !e.altKey) return setListening(false);
      if (e.key === "Backspace" && allowClear && !e.ctrlKey && !e.altKey) {
        onChange(undefined);
        return setListening(false);
      }
      const h = keyFromEvent(e);
      if (h) {
        onChange(h);
        setListening(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [listening, allowClear, onChange]);
  return (
    // Leaving the field stops listening: clicking into another field and typing used to turn the first letter into
    // this hotkey (and swallow it).
    // preventDefault: inside a <label> field, a click on the <kbd> (removed by the re-render) made the label click the
    // button again, so listening stopped at once and the hotkey could not be changed with the mouse.
    <button ref={btn} type="button" className={`btn sm capture${listening ? " listening" : ""}`} onClick={(e) => { e.preventDefault(); setListening((v) => !v); }} onBlur={() => setListening(false)} aria-label={label}>
      <Icon name="Keyboard" size={14} />
      {listening ? t("hotkey.listening") : value ? <kbd>{hotkeyToString(value)}</kbd> : empty ?? t("hotkey.none")}
    </button>
  );
}

/**
 * A slider. A finger that scrolls the page over it first moves it to where it landed: when the browser takes the
 * gesture for scrolling, the value it had comes back.
 */
export function Range({ value, onChange, ...p }: { value: number; onChange: (v: number) => void } & Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type">) {
  const before = useRef(value);
  return <input {...p} type="range" value={value} onPointerDown={() => void (before.current = value)} onPointerCancel={() => onChange(before.current)} onChange={(e) => onChange(Number(e.target.value))} />;
}

/** Keys that can be chosen from a list: a phone has no keyboard to press them on. */
export const NAMED_KEYS = ["Enter", "Tab", "Escape", "Space", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12", "MediaPlayPause", "MediaTrackNext", "AudioVolumeUp", "AudioVolumeDown"];
export const CHARACTER_KEYS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"];
/** Those this device can press: Android has no way to send Delete, Home, End or function keys to another app. */
export const pressableKeys = (): string[] => [...(platform === "android" ? NAMED_KEYS.filter((k) => !/^(F\d+|Delete|Home|End)$/.test(k)) : NAMED_KEYS), ...CHARACTER_KEYS];

export function Kbd({ hotkey }: { hotkey: Hotkey }) {
  return <kbd>{hotkeyToString(hotkey)}</kbd>;
}

export function download(name: string, data: BlobPart, type = "application/json") {
  const blob = new Blob([data], { type });
  // Android: the WebView ignores <a download>; the native shell saves through the share sheet instead.
  if (shell === "capacitor") {
    void saveOnAndroid(name, blob).then((saved) => { if (!saved) anchorDownload(name, blob); });
    return;
  }
  anchorDownload(name, blob);
}

async function saveOnAndroid(name: string, blob: Blob): Promise<boolean> {
  try {
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
      reader.onerror = () => reject(reader.error ?? new Error("read failed"));
      reader.readAsDataURL(blob);
    });
    await invoke("file_save", { name, mime: blob.type || "application/octet-stream", base64 });
    return true;
  } catch (e) {
    // Shells before 1.2.5 have no file_save. Anything else (full storage) is said: the user counts on this file.
    if ((e as { code?: unknown } | null)?.code === "UNIMPLEMENTED" || /not implemented/i.test(e instanceof Error ? e.message : String(e))) return false;
    useStore.getState().toast("error", errorText(e));
    return true;
  }
}

function anchorDownload(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.click();
  });
}

/** The same for any number of files. */
export function pickFiles(accept: string): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = accept;
    input.onchange = () => resolve([...(input.files ?? [])]);
    input.click();
  });
}

/**
 * A router link for long lists (Library cards). react-router's `<Link>` under HashRouter runs
 * `document.querySelector("base")` on every render, a walk of the whole page: 500 cards re-rendered on
 * each search keystroke made that quadratic (seconds per key). Same behaviour: a real href (open in a
 * new tab / copy link), a plain click navigates in-app with history state.
 */
export function HashLink({ to, className, style, children }: { to: string; className?: string; style?: CSSProperties; children: ReactNode }) {
  const navigate = useNavigate();
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.altKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    navigate(to);
  };
  return <a href={`#${to}`} className={className} style={style} onClick={onClick}>{children}</a>;
}

