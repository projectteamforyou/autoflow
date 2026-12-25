/**
 * The form a flow fills in on the Practice Canvas. A flow made from a table types a cell, presses Tab, and Enter after the
 * last one: shown as a line of text with "[Tab]" in it, nobody could tell whether it works.
 */
import { childLists } from "./steps";
import type { Flow, InputAction, Step } from "@autoflow/core";

export interface PracticeForm {
  labels: string[];
  values: string[];
  /** The field the cursor is in. */
  at: number;
  /** The latest rows that were sent with Enter, newest first, and how many there were. */
  sent: string[][];
  total: number;
}

const KEPT = 20;

/** Alt+Tab goes to another window, not to the next field. */
const plain = (modifiers: readonly string[]): boolean => modifiers.every((m) => m === "shift");

/** The captions of the fields, when the flow types into several fields one after the other; null otherwise. */
export function formLabels(flow: Pick<Flow, "steps">): string[] | null {
  const look = (list: Step[]): string[] | null => {
    const steps = list.filter((s) => !s.disabled);
    const labels: string[] = [];
    let at = 0;
    for (const s of steps) {
      if (s.type === "type") labels[at] ??= s.label?.trim() || /^\{\{\s*([\p{L}\p{N}_]+)\s*\}\}$/u.exec(s.text)?.[1] || String(at + 1);
      else if (s.type === "key" && s.key === "Tab" && plain(s.modifiers)) at += s.modifiers.includes("shift") ? (at ? -1 : 0) : s.repeat;
      else if (s.type === "key" && s.key === "Enter" && plain(s.modifiers)) break;
    }
    if (at > 0 && at < 40 && labels.filter(Boolean).length > 1) return Array.from({ length: Math.max(at + 1, labels.length) }, (_, i) => labels[i] ?? String(i + 1));
    for (const s of steps) for (const inner of childLists(s)) {
      const found = look(inner);
      if (found) return found;
    }
    return null;
  };
  return look(flow.steps);
}

export const emptyForm = (labels: string[]): PracticeForm => ({ labels, values: labels.map(() => ""), at: 0, sent: [], total: 0 });

export function fillForm(f: PracticeForm, a: InputAction): PracticeForm {
  if (a.type === "type") return { ...f, values: f.values.map((v, i) => (i === f.at ? (v + a.text).slice(0, 2000) : v)) };
  if (a.type !== "key" || a.action === "up" || !plain(a.modifiers)) return f;
  if (a.key === "Tab") return { ...f, at: (f.at + (a.modifiers.includes("shift") ? f.labels.length - 1 : 1)) % f.labels.length };
  if (a.key === "Enter") return { ...f, sent: [f.values, ...f.sent].slice(0, KEPT), total: f.total + 1, values: f.labels.map(() => ""), at: 0 };
  if (a.key === "Backspace") return { ...f, values: f.values.map((v, i) => (i === f.at ? Array.from(v).slice(0, -1).join("") : v)) };
  if (a.key === "Space") return fillForm(f, { type: "type", text: " ", perCharDelayMs: 0 });
  if (a.key.length === 1 && a.modifiers.every((m) => m === "shift")) return fillForm(f, { type: "type", text: a.modifiers.length ? a.key.toUpperCase() : a.key.toLowerCase(), perCharDelayMs: 0 });
  return f;
}
