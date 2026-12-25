/** Operator page: errors never look like "nothing there", and destructive buttons act on the account that is shown. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const calls: { path: string; json?: unknown }[] = [];
let answer: (path: string) => unknown = () => ({});
let me: () => Promise<unknown> = async () => ({ email: "op@example.com", isAdmin: true });
vi.mock("../lib/api", async (orig) => {
  const mod = await orig<typeof import("../lib/api")>();
  return { ...mod, auth: { ...mod.auth, me: () => me() }, api: async (path: string, o: { json?: unknown } = {}) => (calls.push({ path, json: o.json }), answer(path)) };
});
vi.mock("../components/Shell", () => ({ Shell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock("./AdminUsage", () => ({ UsageCard: () => null }));

const { AdminPage } = await import("./Admin");
const { ApiError } = await import("../lib/api");
const { useDialogs } = await import("../lib/dialog");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const show = async () => {
  act(() => root.render(<MemoryRouter><AdminPage /></MemoryRouter>));
  await settle();
};
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent!.trim() === text)!;
const type = (el: HTMLInputElement, v: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

beforeEach(() => {
  calls.length = 0;
  me = async () => ({ email: "op@example.com", isAdmin: true });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

test("a failed request shows the reason and a way to ask again, not an empty list", async () => {
  let down = true;
  answer = (p) => {
    if (down || p.includes("/settings")) throw new ApiError(503, "service_unavailable", "down");
    return { orders: [], keys: [], entries: [], queue: [] };
  };
  await show();
  expect(host.textContent).not.toContain("No orders");
  expect(host.querySelectorAll("[role=alert]")).toHaveLength(5);
  down = false;
  for (const b of [...host.querySelectorAll<HTMLButtonElement>("[role=alert] button")]) act(() => b.click());
  await settle();
  expect(host.querySelectorAll("[role=alert]")).toHaveLength(1);
});

test("a reported template is kept or taken down, and taking it down asks first", async () => {
  answer = (p) => (p.includes("/atlas/queue") ? { queue: [{ template: { id: "tpl1", name: "Odd one", description: "", author: { name: "A" }, status: "published", risk: { level: "high", score: 80 } }, pendingReports: 3, reasons: { spam: 2, broken: 1 } }] } : { orders: [], keys: [], entries: [] });
  await show();
  expect(host.textContent).toContain("Odd one");
  expect(host.textContent).toContain("spam ×2");
  act(() => button("Take down").click());
  await settle();
  expect(calls.some((c) => c.path.endsWith("/moderate"))).toBe(false);
  act(() => useDialogs.getState().close(useDialogs.getState().stack.at(-1)!.id, { ok: false }));
  await settle();
  expect(calls.some((c) => c.path.endsWith("/moderate"))).toBe(false);
  act(() => button("Keep it").click());
  await settle();
  expect(calls.find((c) => c.path.endsWith("/tpl1/moderate"))?.json).toEqual({ action: "approve" });
  expect(host.textContent).not.toContain("Odd one");
});

test("offline is not reported as 'not an operator'", async () => {
  me = async () => { throw new ApiError(0, "network", "offline"); };
  await show();
  expect(host.querySelector("input[type=password]")).toBeNull();
  expect(host.querySelector("[role=alert]")).not.toBeNull();
});

test("revoke asks first and acts on the account that was looked up", async () => {
  answer = (p) => {
    if (p.includes("/users?")) return { user: { email: "a@example.com", usageType: "business", emailVerified: true }, status: "active", entitlement: null };
    if (p.includes("/settings")) throw new ApiError(503, "service_unavailable", "down");
    return { orders: [], keys: [], entries: [] };
  };
  await show();
  const email = host.querySelector<HTMLInputElement>("input[type=email]")!;
  type(email, "a@example.com");
  act(() => email.form!.requestSubmit());
  await settle();
  type(email, "b@example.com");
  act(() => button("Revoke").click());
  const d = useDialogs.getState().stack.at(-1)!;
  expect(d.body).toBe("a@example.com");
  expect(calls.some((c) => c.path.endsWith("/entitlements"))).toBe(false);
  act(() => useDialogs.getState().close(d.id, { ok: true }));
  await settle();
  expect(calls.find((c) => c.path.endsWith("/entitlements"))!.json).toMatchObject({ email: "a@example.com", action: "revoke" });
});
