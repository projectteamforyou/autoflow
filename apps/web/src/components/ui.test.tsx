/** Modal stacking: only the top-most open modal reacts to Esc (lib/modalStack.ts). */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { Field, Group, HotkeyInput, Modal, Seg, keyFromEvent } from "./ui";
import type { Hotkey } from "@autoflow/core";
import { isTopModal, openModalCount, popModal, pushModal } from "../lib/modalStack";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const esc = () => act(() => void document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("modal stack", () => {
  test("push / pop keep the last opened modal on top, in any closing order", () => {
    const a = pushModal();
    const b = pushModal();
    const c = pushModal();
    expect([isTopModal(a), isTopModal(b), isTopModal(c)]).toEqual([false, false, true]);
    popModal(b); // a modal in the middle closes first
    expect(isTopModal(c)).toBe(true);
    popModal(c);
    expect(isTopModal(a)).toBe(true);
    popModal(a);
    popModal(a); // closing twice is harmless
    expect(openModalCount()).toBe(0);
    expect(isTopModal(a)).toBe(false);
  });

  test("Esc closes one stacked modal at a time, top first", () => {
    const closed: string[] = [];
    const open = { lower: true, upper: true };
    const render = () =>
      act(() =>
        root.render(
          <>
            {open.lower && <Modal title="lower" onClose={() => { closed.push("lower"); open.lower = false; render(); }}>a</Modal>}
            {open.upper && <Modal title="upper" onClose={() => { closed.push("upper"); open.upper = false; render(); }}>b</Modal>}
          </>,
        ),
      );
    render();
    expect(openModalCount()).toBe(2);
    esc();
    expect(closed).toEqual(["upper"]);
    expect(host.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    esc();
    expect(closed).toEqual(["upper", "lower"]);
    expect(openModalCount()).toBe(0);
    esc();
    expect(closed).toHaveLength(2);
  });

  test("a modal opened later is on top even when it is rendered first in the tree", () => {
    const closed: string[] = [];
    const show = (first: boolean) =>
      act(() =>
        root.render(
          <>
            {first && <Modal key="late" title="late" onClose={() => closed.push("late")}>b</Modal>}
            <Modal key="early" title="early" onClose={() => closed.push("early")}>a</Modal>
          </>,
        ),
      );
    show(false);
    show(true);
    esc();
    expect(closed).toEqual(["late"]);
  });
});

describe("HotkeyInput", () => {
  const key = (k: string, code: string, init: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent("keydown", { key: k, code, bubbles: true, cancelable: true, ...init });
    act(() => void document.body.dispatchEvent(e));
    return e;
  };
  test("leaving the field stops listening; Tab moves on instead of becoming the hotkey", () => {
    const got: (Hotkey | undefined)[] = [];
    act(() => root.render(<HotkeyInput onChange={(h) => got.push(h)} />));
    const btn = host.querySelector("button")!;
    act(() => btn.focus());
    act(() => btn.click());
    expect(btn.className).toContain("listening");
    // The user clicks into another field and types: nothing is captured or swallowed.
    act(() => btn.blur());
    expect(btn.className).not.toContain("listening");
    expect(key("m", "KeyM").defaultPrevented).toBe(false);
    expect(got).toEqual([]);
    // Keyboard only: Enter starts listening, Tab leaves (the browser moves focus), a real combo is taken.
    act(() => btn.click());
    expect(key("Tab", "Tab").defaultPrevented).toBe(false);
    expect(got).toEqual([]);
    expect(btn.className).not.toContain("listening");
    act(() => btn.click());
    key("k", "KeyK", { ctrlKey: true, altKey: true });
    expect(got).toEqual([{ key: "K", modifiers: ["ctrl", "alt"] }]);
  });
  test("a click on the shown combination starts listening inside a <label> field", () => {
    act(() => root.render(<Field label="Stop"><HotkeyInput value={{ key: "F9", modifiers: [] }} onChange={() => {}} /></Field>));
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    act(() => void host.querySelector("kbd")!.dispatchEvent(click));
    expect(host.querySelector("button")!.className).toContain("listening");
    // The <kbd> is gone from the page by now, so the browser would let the label click the button a second time.
    expect(click.defaultPrevented).toBe(true);
  });
});

describe("Field, Group and Seg", () => {
  const seg = (onChange: (v: string) => void, reselect?: boolean) => <Seg reselect={reselect} value="b" onChange={onChange} options={[{ value: "a", label: "A" }, { value: "b", label: "B" }]} />;
  test("a click on a caption never presses a button, but still focuses a text box", () => {
    const got: string[] = [];
    act(() => root.render(<Field label="Size" hint="hint">{seg((v) => got.push(v))}</Field>));
    act(() => host.querySelector<HTMLElement>(".field > span")!.click());
    act(() => host.querySelector<HTMLElement>("small")!.click());
    expect(got).toEqual([]);
    act(() => host.querySelector("button")!.click());
    expect(got).toEqual(["a"]);
    let presses = 0;
    act(() => root.render(<Field label="Name"><input onClick={() => presses++} /></Field>));
    act(() => host.querySelector<HTMLElement>(".field > span")!.click());
    expect(presses).toBe(1);
  });
  test("a Group is not a label and names the whole group", () => {
    const got: string[] = [];
    act(() => root.render(<Group label="Size">{seg((v) => got.push(v))}</Group>));
    expect(host.querySelector("label")).toBeNull();
    expect(host.querySelector('[role="group"][aria-label="Size"]')).not.toBeNull();
  });
  test("pressing the active option changes nothing, unless the caller asks for it", () => {
    const got: string[] = [];
    act(() => root.render(seg((v) => got.push(v))));
    act(() => host.querySelectorAll("button")[1]!.click());
    expect(got).toEqual([]);
    act(() => root.render(seg((v) => got.push(v), true)));
    act(() => host.querySelectorAll("button")[1]!.click());
    expect(got).toEqual(["b"]);
  });
});

test("a dialog whose title is not plain text still has a name", () => {
  act(() => root.render(<Modal title={<span>My flow</span>} onClose={() => {}}>x</Modal>));
  const d = document.querySelector("[role=dialog]")!;
  expect(document.getElementById(d.getAttribute("aria-labelledby")!)!.textContent).toBe("My flow");
});

test("a pressed key is stored as the engines know it, on every keyboard", () => {
  const press = (key: string, code: string, held: { ctrl?: boolean; alt?: boolean; shift?: boolean; altGr?: boolean } = {}) => {
    const e = new KeyboardEvent("keydown", { key, code, ctrlKey: held.ctrl, altKey: held.alt, shiftKey: held.shift, modifierAltGraph: held.altGr });
    const h = keyFromEvent(e);
    return h && [...h.modifiers, h.key].join("+");
  };
  expect(press("c", "KeyC", { ctrl: true })).toBe("ctrl+C");
  expect(press("K", "KeyK", { ctrl: true, shift: true })).toBe("ctrl+shift+K");
  // The number pad is not the row of digits.
  expect(press("0", "Numpad0", { ctrl: true })).toBe("ctrl+Numpad0");
  expect(press("+", "NumpadAdd", { ctrl: true })).toBe("ctrl+NumpadAdd");
  expect(press("Enter", "NumpadEnter")).toBe("Enter");
  expect(press("ArrowUp", "Numpad8")).toBe("ArrowUp"); // NumLock off
  // French and German: the letter printed on the key.
  expect(press("a", "KeyQ", { ctrl: true })).toBe("ctrl+A");
  expect(press("z", "KeyY", { ctrl: true })).toBe("ctrl+Z");
  expect(press("&", "Digit1")).toBe("1");
  const french = new KeyboardEvent("keydown", { key: ",", code: "KeyM", ctrlKey: true, keyCode: 188 });
  expect(keyFromEvent(french)).toEqual({ key: ",", modifiers: ["ctrl"] });
  // Another script and a composing input method: the key's Latin letter.
  expect(press("ф", "KeyA", { ctrl: true })).toBe("ctrl+A");
  expect(press("ㅁ", "KeyA")).toBe("A");
  expect(press("Process", "KeyA")).toBe("A");
  // AltGr writes a character; alone it is a modifier.
  expect(press("AltGraph", "AltRight", { altGr: true })).toBeNull();
  expect(press("@", "KeyQ", { altGr: true, ctrl: true, alt: true })).toBe("@");
  // No key at all, or one with another name.
  expect(press("Dead", "Equal")).toBeNull();
  expect(press("Process", "Space")).toBeNull();
  expect(press("ß", "Minus")).toBe("ß");
  expect(press("Cancel", "Pause", { ctrl: true })).toBe("ctrl+Pause");
  expect(press("HangulMode", "Lang1")).toBe("HangulMode");
});
