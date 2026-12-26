/** The forms around an account: the passphrase that must not be a typo, and one sign-in form with everything on it. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { SignInForm } from "./SignInForm";
import { SyncPassphrase } from "./SyncPassphrase";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const type = (el: HTMLInputElement, v: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const fields = (kind: string) => [...document.querySelectorAll<HTMLInputElement>(`input[type=${kind}]`)];
const send = () => act(() => document.querySelector("form")!.requestSubmit());
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent!.trim() === text);
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

test("a first passphrase is typed twice, can be looked at, and is remembered only when asked", () => {
  const done = vi.fn();
  act(() => root.render(<SyncPassphrase first remembered={false} onDone={done} onClose={() => undefined} />));
  type(fields("password")[0]!, "short");
  send();
  expect(document.body.textContent).toContain("Use at least 10 characters.");
  type(fields("password")[0]!, "passphrase one");
  type(fields("password")[1]!, "passphrase onw");
  send();
  expect(document.body.textContent).toContain("not the same");
  expect(done).not.toHaveBeenCalled();
  const [show, remember] = fields("checkbox");
  expect(remember!.checked).toBe(false);
  act(() => show!.click());
  expect(fields("password")).toHaveLength(0);
  type(fields("text")[1]!, "passphrase one");
  act(() => remember!.click());
  send();
  expect(done).toHaveBeenCalledWith("passphrase one", true);
});

test("unlocking asks once", () => {
  const done = vi.fn();
  act(() => root.render(<SyncPassphrase first={false} remembered={false} onDone={done} onClose={() => undefined} />));
  expect(fields("password")).toHaveLength(1);
  type(fields("password")[0]!, "passphrase one");
  send();
  expect(done).toHaveBeenCalledWith("passphrase one", false);
});

test("every sign-in form has the reset link and, for a new account, the terms", () => {
  act(() => root.render(<SignInForm onSignedIn={() => undefined} />));
  expect(button("Forgot password?")).toBeDefined();
  act(() => button("Create account")!.click());
  expect(host.textContent).toContain("you agree to the Terms");
  expect([...host.querySelectorAll("a")].map((a) => new URL(a.href).pathname)).toEqual(["/en/terms/", "/en/privacy/"]);
});
