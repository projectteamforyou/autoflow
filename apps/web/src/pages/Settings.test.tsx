/** Settings → Account: a server that cannot answer is not a signed-out user. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

let me: () => Promise<unknown> = async () => null;
let answer: (path: string) => unknown = () => ({});
vi.mock("../lib/api", async (orig) => {
  const mod = await orig<typeof import("../lib/api")>();
  return { ...mod, auth: { ...mod.auth, me: () => me() }, api: async (path: string) => answer(path) };
});
vi.mock("../components/Shell", async (orig) => ({ ...(await orig<object>()), Shell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock("./Billing", () => ({ BillingSection: () => null, BillingPolicy: () => null, BusinessInfo: () => null }));

const { SettingsPage } = await import("./Settings");
const { ApiError } = await import("../lib/api");
const { useStore } = await import("../lib/store");
const { useDialogs } = await import("../lib/dialog");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const show = async () => {
  act(() => root.render(<MemoryRouter><SettingsPage /></MemoryRouter>));
  await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
};
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  useStore.setState((s) => ({ settings: { ...s.settings, sync: { enabled: true, accountId: "u1", email: "me@example.com", keyCheck: "abcd" } } }));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

test.each([[0, "network"], [503, "service_unavailable"], [429, "rate_limited"]])("status %i keeps the known account on screen", async (status, code) => {
  me = async () => { throw new ApiError(status, code, "x"); };
  await show();
  expect(host.textContent).toContain("me@example.com");
  expect(host.querySelector("input[type=email]")).toBeNull();
});

test("an ended session shows the sign-in form", async () => {
  me = async () => null;
  await show();
  expect(host.querySelector("input[type=email]")).not.toBeNull();
});

test("deleting an account names the license and the templates that go with it", async () => {
  me = async () => ({ id: "u1", email: "me@example.com" });
  answer = (p) => (p.endsWith("/billing/status") ? { entitlement: { active: true, validUntil: "2027-06-01T00:00:00Z" } } : p.endsWith("/mine") ? { templates: [{}, {}] } : {});
  await show();
  const ask = async () => {
    await act(async () => {
      [...host.querySelectorAll("button")].find((b) => b.textContent!.trim() === "Delete account")!.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    const d = useDialogs.getState().stack.at(-1)!;
    useDialogs.getState().close(d.id, { ok: false });
    return String(d.body);
  };
  const body = await ask();
  expect(body).toContain("June 1, 2027");
  expect(body).toContain("Atlas are removed too: 2");
  // The server cannot be asked: said in general, and deleting stays possible.
  answer = () => { throw new ApiError(503, "service_unavailable", "x"); };
  expect(await ask()).toContain("lost with the account");
});
