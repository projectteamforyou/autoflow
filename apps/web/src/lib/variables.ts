/**
 * Flow variable editing (Flow settings). The executors only convert a declared initial value for
 * number and boolean variables; anything else is used as stored. So the editor has to store what the
 * type means: a list as an array (a typed "a, b" used to stay one string and `forEach` ran once), and a
 * type change must not keep a value the new type cannot hold (text kept under "number" showed 0 in the
 * field but failed the run with "is not a number").
 */
import type { VariableDef } from "@autoflow/core";

type Initial = VariableDef["initial"];

/** "a, b, 3" → ["a", "b", "3"]; empty items are dropped. The full-width comma is what a Chinese or Japanese keyboard types. */
export function parseListInitial(text: string): string[] {
  return text.split(/[,，]/).map((x) => x.trim()).filter(Boolean).slice(0, 10_000);
}

export function showListInitial(v: Initial): string {
  return Array.isArray(v) ? v.join(", ") : v === undefined ? "" : String(v);
}

/** The variable with a new type and the initial value carried over where it still means the same thing. */
export function retypeVariable(v: VariableDef, type: VariableDef["type"]): VariableDef {
  const { initial: old, ...rest } = v;
  let initial: Initial;
  if (old !== undefined) {
    if (type === "string") initial = Array.isArray(old) ? old.join(", ") : String(old);
    else if (type === "number") {
      const n = typeof old === "number" ? old : typeof old === "string" && old.trim() !== "" ? Number(old) : NaN;
      initial = Number.isFinite(n) ? n : undefined;
    } else if (type === "boolean") initial = old === true || old === "true" ? true : old === false || old === "false" ? false : undefined;
    else initial = Array.isArray(old) ? old : typeof old === "string" ? parseListInitial(old) : [old as number];
  }
  return initial === undefined ? { ...rest, type } : { ...rest, type, initial };
}

/** "var1", "var2"… — the first one not used yet: counting the list gave a second "var2" after a removal. */
export function nextVariableName(vars: readonly Pick<VariableDef, "name">[]): string {
  const used = new Set(vars.map((v) => v.name));
  let n = vars.length + 1;
  while (used.has(`var${n}`)) n++;
  return `var${n}`;
}
