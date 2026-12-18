/**
 * An edit inside the editor's save debounce is parked in localStorage when the page closes (Chromium drops
 * IndexedDB writes during unload) and saved by the next `init` — unless the stored flow is newer or gone.
 */
import { beforeEach, describe, expect, test } from "vitest";
import { createFlow, type Flow } from "@autoflow/core";
import { db } from "./db";
import { DEFAULT_SETTINGS, useStore } from "./store";
import { clearPendingEdit, parkPendingEdit, takePendingEdit } from "./pendingEdit";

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
