/**
 * An edit inside the editor's save debounce is parked in localStorage when the page closes (Chromium drops
 * IndexedDB writes during unload) and saved by the next `init` — unless the stored flow is newer or gone.
 */
import { beforeEach, describe, expect, test } from "vitest";
import { createFlow, createProfile, type Flow, type InputProfile } from "@autoflow/core";
import { db } from "./db";
import { DEFAULT_SETTINGS, useStore } from "./store";
import { clearPendingEdit, clearPendingProfile, parkPendingEdit, parkPendingProfile, takePendingEdit } from "./pendingEdit";

const flow = (id: string, name = id): Flow => createFlow({ name, id });

beforeEach(async () => {
  localStorage.clear();
  await db.clearAll();
  useStore.setState({ flows: [], unreadable: [], profiles: [], runs: [], settings: DEFAULT_SETTINGS, toasts: [], ready: false });
});

describe("parked editor edits", () => {
  test("init saves a parked edit that is newer than the stored flow, before the app is ready", async () => {
    const saved = await useStore.getState().saveFlow(flow("f_a", "old"));
    parkPendingEdit({ ...saved, name: "typed just before closing" }, Date.parse(saved.updatedAt) + 1);
    await useStore.getState().init();
    expect(useStore.getState().flows.find((f) => f.id === "f_a")?.name).toBe("typed just before closing");
    expect((await db.get<Flow>("flows", "f_a"))?.name).toBe("typed just before closing");
    expect(localStorage.getItem("af.pendingEdit")).toBeNull();
  });

  test("a stored flow saved after parking wins; a deleted flow is not brought back", async () => {
    const saved = await useStore.getState().saveFlow(flow("f_b", "newer"));
    parkPendingEdit({ ...saved, name: "stale" }, Date.parse(saved.updatedAt) - 1);
    await useStore.getState().init();
    expect(useStore.getState().flows.find((f) => f.id === "f_b")?.name).toBe("newer");
    parkPendingEdit(flow("f_gone", "x"));
    await useStore.getState().init();
    expect(useStore.getState().flows.some((f) => f.id === "f_gone")).toBe(false);
    expect(localStorage.getItem("af.pendingEdit")).toBeNull();
  });

  test("clear only removes the parked edit of that flow; broken or blocked storage never throws", () => {
    parkPendingEdit(flow("f_c"));
    clearPendingEdit("f_other");
    expect(localStorage.getItem("af.pendingEdit")).not.toBeNull();
    clearPendingEdit("f_c");
    expect(localStorage.getItem("af.pendingEdit")).toBeNull();
    localStorage.setItem("af.pendingEdit", "{not json");
    expect(takePendingEdit(() => flow("f_c"))).toBeNull();
    const blocked = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => { throw new Error("blocked"); } };
    expect(() => parkPendingEdit(flow("f_d"), 1, blocked)).not.toThrow();
    expect(() => clearPendingEdit("f_d", blocked)).not.toThrow();
    expect(takePendingEdit(() => flow("f_d"), blocked)).toBeNull();
  });
});

describe("parked profile edits (Keyforge)", () => {
  test("init saves a newer parked profile edit; a flow and a profile edit are parked side by side", async () => {
    await useStore.getState().saveProfile(createProfile("old", "p_a"));
    const saved = useStore.getState().profiles.find((p) => p.id === "p_a")!;
    const savedFlow = await useStore.getState().saveFlow(flow("f_x", "flow old"));
    parkPendingProfile({ ...saved, name: "renamed before closing" }, Date.parse(saved.updatedAt) + 1);
    parkPendingEdit({ ...savedFlow, name: "flow new" }, Date.parse(savedFlow.updatedAt) + 1);
    await useStore.getState().init();
    expect(useStore.getState().profiles.find((p) => p.id === "p_a")?.name).toBe("renamed before closing");
    expect((await db.get<InputProfile>("profiles", "p_a"))?.name).toBe("renamed before closing");
    expect(useStore.getState().flows.find((f) => f.id === "f_x")?.name).toBe("flow new");
    expect(localStorage.getItem("af.pendingProfile")).toBeNull();
  });

  test("an older or deleted profile edit is dropped; an invalid one never reaches the store", async () => {
    await useStore.getState().saveProfile(createProfile("newer", "p_b"));
    const saved = useStore.getState().profiles.find((p) => p.id === "p_b")!;
    parkPendingProfile({ ...saved, name: "stale" }, Date.parse(saved.updatedAt) - 1);
    await useStore.getState().init();
    expect(useStore.getState().profiles.find((p) => p.id === "p_b")?.name).toBe("newer");
    parkPendingProfile(createProfile("gone", "p_gone"));
    await useStore.getState().init();
    expect(useStore.getState().profiles.some((p) => p.id === "p_gone")).toBe(false);
    parkPendingProfile({ ...saved, layers: [] } as InputProfile, Date.parse(saved.updatedAt) + 1);
    await useStore.getState().init();
    expect(useStore.getState().profiles.find((p) => p.id === "p_b")?.layers.length).toBe(1);
    expect(localStorage.getItem("af.pendingProfile")).toBeNull();
  });

  test("clearing a profile leaves the parked flow edit alone; the old `{ flow, at }` format still loads", async () => {
    parkPendingProfile(createProfile("x", "p_c"));
    parkPendingEdit(flow("f_c"));
    clearPendingProfile("p_c");
    expect(localStorage.getItem("af.pendingProfile")).toBeNull();
    expect(localStorage.getItem("af.pendingEdit")).not.toBeNull();
    const saved = await useStore.getState().saveFlow(flow("f_old", "before"));
    localStorage.setItem("af.pendingEdit", JSON.stringify({ flow: { ...saved, name: "after" }, at: Date.parse(saved.updatedAt) + 1 }));
    expect(takePendingEdit((id) => (id === "f_old" ? saved : undefined))?.name).toBe("after");
  });
});
