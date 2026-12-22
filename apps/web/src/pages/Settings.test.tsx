/** Settings → Account: a server that cannot answer is not a signed-out user. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

let me: () => Promise<unknown> = async () => null;
vi.mock("../lib/api", async (orig) => {
  const mod = await orig<typeof import("../lib/api")>();
  return { ...mod, auth: { ...mod.auth, me: () => me() }, api: async () => ({}) };
});
vi.mock("../components/Shell", async (orig) => ({ ...(await orig<object>()), Shell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock("./Billing", () => ({ BillingSection: () => null, BillingPolicy: () => null, BusinessInfo: () => null }));

const { SettingsPage } = await import("./Settings");
const { ApiError } = await import("../lib/api");
const { useStore } = await import("../lib/store");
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

test("an ended session shows the sign-in form and drops the sync state", async () => {
  me = async () => null;
  await show();
  expect(host.querySelector("input[type=email]")).not.toBeNull();
  expect(useStore.getState().settings.sync).toEqual({ enabled: false });
});
