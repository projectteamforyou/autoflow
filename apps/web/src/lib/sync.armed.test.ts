/** A flow that starts by itself on another device arrives switched off, whatever way it became one. */
import { beforeEach, expect, test, vi } from "vitest";
import { createFlow, flowContentHash, type Flow } from "@autoflow/core";

let items: unknown[] = [];
vi.mock("../platform", async (orig) => ({ ...(await orig<object>()), platform: "android" }));
vi.mock("./api", async (orig) => {
  const mod = await orig<typeof import("./api")>();
  return {
    ...mod,
    api: vi.fn(async (path: string, init: { method?: string } = {}) => {
      if (path.startsWith("/v1/sync?")) return { items, cursor: "1", hasMore: false };
      if (!init.method) throw new mod.ApiError(404, "not_found", "gone");
      return { item: { revision: 9 } };
    }),
  };
});
const { seal } = await import("./crypto");
const { useStore } = await import("./store");
const { setSyncKey, syncNow } = await import("./sync");
const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
let rev = 0;
async function arrives(f: Flow) {
  const sealed = await seal(JSON.stringify(f), key);
  items = [{ kind: "flow", id: f.id, revision: ++rev, deleted: false, contentHash: await flowContentHash(f), ciphertext: sealed.data, iv: sealed.iv }];
  await syncNow();
}
const paused = () => useStore.getState().settings.pausedTriggers;
const said = () => useStore.getState().toasts.filter((t) => /switched off here/.test(t.text)).length;
const daily = { trigger: { type: "schedule", everyMs: 86_400_000 } } as never;

beforeEach(async () => {
  await useStore.getState().wipeLocalData();
  await useStore.getState().init();
  useStore.setState({ toasts: [] });
  setSyncKey(key);
});

test("a schedule from another device is off here until it is switched on, and stays on after an edit there", async () => {
  const f = createFlow({ id: "f_1", name: "Daily", ...(daily as object) });
  await arrives(f);
  expect(paused()).toEqual(["f_1"]);
  expect(said()).toBe(1);
  await useStore.getState().setTriggerPaused(["f_1"], false);
  await arrives({ ...f, name: "Daily 2" });
  expect(paused()).toEqual([]);
  expect(said()).toBe(1);
});

test("a flow that got its schedule later is one, too; one for the PC only is none", async () => {
  const f = createFlow({ id: "f_2", name: "By hand" });
  await arrives(f);
  expect(paused()).toEqual([]);
  await arrives({ ...f, ...(daily as object) });
  expect(paused()).toEqual(["f_2"]);
  await arrives(createFlow({ id: "f_3", name: "PC", targets: ["windows"], ...(daily as object) }));
  expect(paused()).toEqual(["f_2"]);
  expect(said()).toBe(1);
});
