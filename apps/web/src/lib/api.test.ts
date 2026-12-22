/** The request time limit is about silence: a large answer on a slow connection still arrives. */
import { afterEach, expect, test, vi } from "vitest";
import { api } from "./api";

afterEach(() => vi.unstubAllGlobals());

/** An answer in `parts`, one every `gapMs`; it never ends when `stall` is set. */
function slowServer(parts: string[], gapMs: number, stall = false) {
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      async start(c) {
        init.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
        for (const p of parts) {
          await new Promise((r) => setTimeout(r, gapMs));
          if (init.signal?.aborted) return;
          c.enqueue(new TextEncoder().encode(p));
        }
        if (!stall) c.close();
      },
    });
    return new Response(body, { status: 200 });
  });
}

test("a body that keeps arriving may take longer than the time limit", async () => {
  slowServer(['{"cursor":', '"5","na', 'me":"한', '글"}'], 60);
  expect(await api("/v1/sync?since=0", { auth: false, timeoutMs: 150 })).toEqual({ cursor: "5", name: "한글" });
});

test("a body that stops arriving ends with a time-out", async () => {
  slowServer(['{"cursor":'], 10, true);
  await expect(api("/v1/sync?since=0", { auth: false, timeoutMs: 100 })).rejects.toMatchObject({ status: 0, message: "request timed out" });
});
