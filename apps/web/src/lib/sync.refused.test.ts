/**
 * A flow the server refuses (larger than the 2 MB item limit, or storage full) used to abort the whole
 * sync: every flow after it was never uploaded, deletes were never sent and the cursor was not saved.
 */
import { beforeEach, expect, test, vi } from "vitest";
import { createFlow, type Flow } from "@autoflow/core";
const puts: string[] = [];
vi.mock("./api", async (orig) => {
  const mod = await orig<any>();
  return { ...mod, api: vi.fn(async (path: string, init: any = {}) => {
    if (!init.method && path.includes("/items/")) throw new mod.ApiError(404, "not_found", "gone");
    if (path.startsWith("/v1/sync?")) return { items: [], cursor: "7", hasMore: false };
    if (init.method === "PUT") {
      if (path.includes("f_big")) throw new mod.ApiError(413, "payload_too_large", "Item exceeds 2097152 bytes");
      puts.push(path);
      return { item: { revision: 1 } };
    }
    if (init.method === "DELETE") return { item: { revision: 5 } };
    throw new Error("unexpected");
  }) };
});
const { kv } = await import("./db");
const { useStore } = await import("./store");
const { setSyncKey, syncNow } = await import("./sync");
const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
beforeEach(async () => { setSyncKey(key); await useStore.getState().init(); });

test("a refused item is reported, the others still go up and the sync is recorded", async () => {
  const st = useStore.getState();
  const step = { id: "s1", type: "wait" as const, ms: 10, jitterMs: 0 };
  // Newest first in the library: the refused flow comes before the other one.
  await st.saveFlow({ ...createFlow({ name: "small", id: "f_small" }), steps: [step] } as Flow, { snapshot: false });
  await st.saveFlow({ ...createFlow({ name: "big", id: "f_big" }), steps: [step] } as Flow, { snapshot: false });
  expect(useStore.getState().flows[0]!.id).toBe("f_big");
  await kv.set("sync:state", { "flow:f_gone": { rev: 4, hash: "h" } });
  expect((await syncNow()).refused).toMatchObject([{ name: "big", error: { code: "payload_too_large" } }]);
  expect(puts.some((p) => p.includes("f_small"))).toBe(true);
  const state = await kv.get<Record<string, { rev: number; hash: string | null }>>("sync:state");
  expect(state?.["flow:f_small"]?.rev).toBe(1);
  expect(state?.["flow:f_gone"]).toEqual({ rev: 5, hash: null }); // the pending delete was sent
  expect(state?.["flow:f_big"]).toBeUndefined(); // tried again next time
  expect(useStore.getState().settings.sync.cursor).toBe("7");
});
