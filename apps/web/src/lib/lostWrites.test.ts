import "fake-indexeddb/auto";
import { expect, test, vi } from "vitest";
import { db } from "./db";
import { reportLostWrites } from "./lostWrites";
import { useStore } from "./store";

const unhandled = (reason: unknown) => {
  const e = new Event("unhandledrejection") as Event & { reason: unknown };
  e.reason = reason;
  window.dispatchEvent(e);
};

test("a save nobody waited for is reported when the disk is full; other rejections are not", async () => {
  reportLostWrites();
  const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
  const err = await db.put("kv", 1, "x").catch((e: unknown) => e);
  put.mockRestore();
  unhandled(new Error("someone else's"));
  expect(useStore.getState().toasts).toHaveLength(0);
  unhandled(err);
  unhandled(err); // a burst (every flow of a bulk action) is one message
  expect(useStore.getState().toasts.map((x) => [x.kind, x.text])).toEqual([["error", expect.stringContaining("out of storage space")]]);
});
