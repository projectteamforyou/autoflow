/** The Android app shows no price, no way to pay and no link to one (Google Play's payments policy). */
import { expect, test, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../platform", async (original) => ({ ...(await original<object>()), shell: "capacitor", platform: "android", hasNativeBridge: true }));
const user = { id: "u", email: "a@example.com", usageType: "business" };
vi.mock("./api", async (original) => ({ ...(await original<object>()), auth: { me: async () => user } }));
vi.mock("./billing", async (original) => {
  const real = await original<typeof import("./billing")>();
  const prices = { month: { KRW: 9900, USD: 900 }, year: { KRW: 99000, USD: 9000 } };
  return { ...real, billingApi: { config: async () => ({ checkoutEnabled: true, providers: { portone: { enabled: true }, paypal: { enabled: true } }, plans: { business: { prices } } }), status: async () => ({ status: "business_required", orders: [], licenseKeys: [] }) } };
});

test("nothing is sold in the Android app", async () => {
  const { BusinessPage } = await import("../pages/Business");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter><BusinessPage /></MemoryRouter>));
  await vi.waitFor(() => expect(host.textContent).toContain("can’t be bought in this app"));
  const text = host.textContent!;
  expect(text).not.toMatch(/[$₩€]|\d[\d,.]*원/);
  expect([...host.querySelectorAll("a")].map((a) => a.getAttribute("href") ?? "").filter((h) => /business|pricing|download/.test(h))).toEqual([]);
  act(() => root.unmount());
});
