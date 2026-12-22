import { afterEach, beforeEach, expect, test, vi } from "vitest";

const calls: string[] = [];
vi.mock("./api", async (orig) => {
  const mod = await orig<typeof import("./api")>();
  return {
    ...mod,
    api: async (path: string) => {
      calls.push(path);
      if (path.endsWith("/cancel")) throw new mod.ApiError(409, "order_not_pending", "already closed");
      return { order: { id: `o${calls.length}` } , portone: { storeId: "s", channelKey: "c", paymentId: "p1", customer: { email: "" } } };
    },
  };
});
const { startCheckout } = await import("./billing");

beforeEach(() => {
  calls.length = 0;
  sessionStorage.clear();
  window.PortOne = { requestPayment: async () => ({ code: "PAY_PROCESS_CANCELED", message: "x" }) };
});
afterEach(() => delete window.PortOne);

test("a new checkout closes the one this tab left unfinished, and a refused cancel does not stop it", async () => {
  const first = await startCheckout("portone", "month");
  expect(calls).toEqual(["/v1/billing/checkout"]);
  const id = first.kind === "failed" ? first.orderId : "";
  const second = await startCheckout("portone", "year");
  expect(calls.slice(1)).toEqual([`/v1/billing/orders/${id}/cancel`, "/v1/billing/checkout"]);
  expect(second.kind).toBe("failed");
});
