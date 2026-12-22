/**
 * Buying a Business license: one click makes one order, and coming back never leaves dead buttons.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.mock("../i18n", async (orig) => {
  const mod = await orig<typeof import("../i18n")>();
  const t = (key: string) => key;
  return { ...mod, t, useT: () => t };
});

const calls: string[] = [];
const outcome = { value: { kind: "redirect" } as { kind: "redirect" } | { kind: "failed"; message: string; orderId: string } };
vi.mock("../lib/billing", async (orig) => {
  const mod = await orig<typeof import("../lib/billing")>();
  const status = { usageType: "business", status: "business_required", entitlement: null, checkoutEnabled: true, businessFreeUntil: "2026-10-20", orders: [] };
  const config = { checkoutEnabled: true, providers: { portone: { enabled: false }, paypal: { enabled: true } }, plans: { business: { periods: ["month", "year"], prices: undefined } } };
  return {
    ...mod,
    providerForLocale: () => "paypal",
    billingApi: { ...mod.billingApi, config: async () => config, status: async () => (calls.push("status"), status) },
    abandonOrder: async (id: string | null) => void calls.push(`cancel:${id}`),
    startCheckout: async (_p: string, period: string) => (calls.push(`checkout:${period}`), outcome.value),
  };
});

const { BillingSection } = await import("./Billing");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
const buyButtons = () => [...host.querySelectorAll<HTMLButtonElement>("button")].filter((b) => /billing\.buy(Month|Year)/.test(b.textContent ?? ""));

beforeEach(async () => {
  calls.length = 0;
  outcome.value = { kind: "redirect" };
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<MemoryRouter><BillingSection user={{ id: "u", email: "a@example.com", usageType: "business" } as never} onUser={() => undefined} purchase /></MemoryRouter>));
  await settle();
  act(() => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

test("a second click while the payment page opens does not create a second order", async () => {
  const [month, year] = buyButtons();
  act(() => month!.click());
  await settle();
  act(() => year!.click());
  await settle();
  expect(calls.filter((c) => c.startsWith("checkout"))).toEqual(["checkout:month"]);
  expect(buyButtons().every((b) => b.disabled)).toBe(true);
});

test("coming back with the browser's Back button turns the buttons on again and reloads the orders", async () => {
  act(() => buyButtons()[0]!.click());
  await settle();
  const before = calls.filter((c) => c === "status").length;
  act(() => void window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })));
  await settle();
  expect(buyButtons().some((b) => b.disabled)).toBe(false);
  expect(calls.filter((c) => c === "status").length).toBe(before + 1);
});

test("the buttons come back when the payment page never opens", async () => {
  vi.useFakeTimers();
  await act(async () => {
    buyButtons()[0]!.click();
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(buyButtons()[0]!.disabled).toBe(true);
  await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)));
  expect(buyButtons()[0]!.disabled).toBe(false);
});

test("a closed payment window cancels the order and leaves the buttons usable", async () => {
  outcome.value = { kind: "failed", message: "PAY_PROCESS_CANCELED", orderId: "o1" };
  act(() => buyButtons()[1]!.click());
  await settle();
  expect(calls).toContain("cancel:o1");
  expect(buyButtons()[1]!.disabled).toBe(false);
});
