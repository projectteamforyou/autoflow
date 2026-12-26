/**
 * Store ↔ IndexedDB contract (real store, fake-indexeddb): whatever `saveFlow` accepts must load
 * again in `init`, and a stored flow that `init` cannot load is reported — never dropped silently.
 */
import { beforeEach, describe, expect, test, vi } from "vitest";
import { applyEasy, createFlow, defaultEasyModel, type Flow, type Step } from "@autoflow/core";
import { db, kv } from "./db";
import { DEFAULT_SETTINGS, remapRunFlow, useStore, type RunRecord } from "./store";
import { copyStep, readCopiedStep } from "./stepClipboard";

const wait = (id: string): Step => ({ id, type: "wait", ms: 100, jitterMs: 0 });
const runFlow = (id: string, flowId: string): Step => ({ id, type: "runFlow", flowId }) as Step;
const flow = (id: string, steps: Step[] = [], name = id): Flow => ({ ...createFlow({ name, id }), steps });

beforeEach(async () => {
  await db.clearAll();
  useStore.setState({ flows: [], unreadable: [], profiles: [], runs: [], settings: DEFAULT_SETTINGS, toasts: [], ready: false });
});

describe("saveFlow validates like init", () => {
  test("a flow with a duplicate step id is refused and nothing is written", async () => {
    const st = useStore.getState();
    await st.saveFlow(flow("f_a", [wait("s1")]));
    const bad = flow("f_a", [wait("s1"), { id: "g", type: "group", name: "G", body: [wait("s1")] }]);
    await expect(st.saveFlow(bad)).rejects.toThrow(/duplicate step id "s1"/);
    // The stored copy is still the good one, and the next start loads it.
    expect(((await db.get<Flow>("flows", "f_a"))!.steps)).toHaveLength(1);
    await useStore.getState().init();
    expect(useStore.getState().flows.map((f) => f.id)).toEqual(["f_a"]);
    expect(useStore.getState().unreadable).toEqual([]);
  });

  test("schema errors and too deep nesting are refused with the first issue as the message", async () => {
    const st = useStore.getState();
    await expect(st.saveFlow({ ...flow("f_b"), color: "red" })).rejects.toThrow(/^color: /);
    let deep: Step = wait("leaf");
    for (let i = 0; i < 40; i++) deep = { id: `g${i}`, type: "group", name: "G", body: [deep] };
    await expect(st.saveFlow(flow("f_c", [deep]))).rejects.toThrow(/nested more than 32 levels/);
    expect(useStore.getState().flows).toEqual([]);
  });

  test("legitimate saves pass, bump the revision and snapshot only when the steps changed", async () => {
    const st = useStore.getState();
    const a = await st.saveFlow(flow("f_d", [wait("s1")]));
    expect(a.revision).toBe(0);
    const renamed = await st.saveFlow({ ...a, name: "renamed" });
    expect(renamed.revision).toBe(1);
    expect(await st.versions("f_d")).toHaveLength(0);
    await st.saveFlow({ ...renamed, steps: [wait("s1"), wait("s2")] });
    expect(await st.versions("f_d")).toHaveLength(1);
  });
});

describe("init never drops a stored flow silently", () => {
  test("unreadable flows are recorded, stay in IndexedDB and keep their paused trigger", async () => {
    const good = flow("f_ok", [wait("s1")]);
    const dup = { ...flow("f_dup", [wait("x"), wait("x")], "Broken one") };
    await db.put("flows", good);
    await db.put("flows", dup);
    await db.put("flows", { id: "f_junk", steps: "nope" });
    await kv.set("settings", { ...DEFAULT_SETTINGS, pausedTriggers: ["f_dup", "f_ok", "f_gone"] });
    await useStore.getState().init();
    const st = useStore.getState();
    expect(st.ready).toBe(true);
    expect(st.flows.map((f) => f.id)).toEqual(["f_ok"]);
    expect(st.unreadable.map((u) => u.id).sort()).toEqual(["f_dup", "f_junk"]);
    const u = st.unreadable.find((x) => x.id === "f_dup")!;
    expect(u.name).toBe("Broken one");
    expect(u.issue).toBe('steps: duplicate step id "x"');
    expect(u.raw).toEqual(dup);
    expect(st.unreadable.find((x) => x.id === "f_junk")!.name).toBeUndefined();
    // Nothing was deleted, and only the id of a flow that is really gone was pruned.
    expect((await db.all("flows")).length).toBe(3);
    expect(st.settings.pausedTriggers.sort()).toEqual(["f_dup", "f_ok"]);
  });
});

describe("Easy flows saved by 1.3.5 or older get run limits that fit them", () => {
  // "Repeat 10 000 times every 250 ms" (~42 min) as 1.3.5 stored it: the default 10-minute limit.
  const old = (id: string): Flow => {
    const base = flow(id);
    return { ...applyEasy(base, { ...defaultEasyModel("click"), repeat: { mode: "count", count: 10_000 } }), limits: base.limits, revision: 3 };
  };

  test("init raises them, stores the result and leaves revision / updatedAt alone", async () => {
    const stored = old("f_easy");
    const custom = { ...old("f_custom"), limits: { ...stored.limits, maxDurationMs: 5 * 60_000 } };
    await db.put("flows", stored);
    await db.put("flows", custom);
    await useStore.getState().init();
    const loaded = useStore.getState().flows.find((f) => f.id === "f_easy")!;
    expect(loaded.limits.maxDurationMs).toBeGreaterThan(10_000 * 250);
    expect(loaded.revision).toBe(3);
    expect(loaded.updatedAt).toBe(stored.updatedAt);
    expect((await db.get<Flow>("flows", "f_easy"))!.limits.maxDurationMs).toBe(loaded.limits.maxDurationMs);
    // A limit the user set themselves is kept.
    expect(useStore.getState().flows.find((f) => f.id === "f_custom")!.limits.maxDurationMs).toBe(5 * 60_000);
  });

  test("an imported one (shared link, file, backup) is raised when it is saved", async () => {
    const saved = await useStore.getState().saveFlow(old("f_shared"), { snapshot: false, created: true });
    expect(saved.limits.maxDurationMs).toBeGreaterThan(10_000 * 250);
    const r = await useStore.getState().importFlows([old("f_backup")]);
    expect(r.count).toBe(1);
    expect(useStore.getState().flows.find((f) => f.id === "f_backup")!.limits.maxDurationMs).toBeGreaterThan(10_000 * 250);
  });
});

describe("importFlows", () => {
  test("one flow that cannot be saved does not abort the rest", async () => {
    const st = useStore.getState();
    const r = await st.importFlows([flow("f_1", [wait("a")]), flow("f_2", [wait("d"), wait("d")], "Bad"), flow("f_3", [wait("b")])]);
    expect(r.count).toBe(2);
    expect(r.failed).toEqual([{ name: "Bad", issue: 'steps: duplicate step id "d"' }]);
    expect(useStore.getState().flows.map((f) => f.id).sort()).toEqual(["f_1", "f_3"]);
  });

  test("keep both: restored copies call the restored copies (runFlow.flowId follows the id map)", async () => {
    const st = useStore.getState();
    await st.saveFlow(flow("f_main", [runFlow("r", "f_sub")]));
    await st.saveFlow(flow("f_sub", [wait("w")]));
    const backup = [flow("f_main", [{ id: "g", type: "group", name: "G", body: [runFlow("r", "f_sub")] }, runFlow("r2", "f_other")]), flow("f_sub", [wait("w")])];
    const { idMap, count } = await st.importFlows(backup, "copy");
    expect(count).toBe(2);
    const mainCopy = useStore.getState().flows.find((f) => f.id === idMap.get("f_main"))!;
    const inner = (mainCopy.steps[0] as Extract<Step, { type: "group" }>).body[0] as Extract<Step, { type: "runFlow" }>;
    expect(inner.flowId).toBe(idMap.get("f_sub"));
    expect((mainCopy.steps[1] as Extract<Step, { type: "runFlow" }>).flowId).toBe("f_other");
    // The local originals are untouched.
    expect((useStore.getState().flows.find((f) => f.id === "f_main")!.steps[0] as Extract<Step, { type: "runFlow" }>).flowId).toBe("f_sub");
  });

  test("remapRunFlow keeps list identity when nothing matches", () => {
    const steps = [wait("a"), runFlow("r", "f_x")];
    expect(remapRunFlow(steps, new Map([["f_y", "f_z"]]))).toBe(steps);
    const out = remapRunFlow([{ id: "t", type: "try", body: [runFlow("r", "f_x")], catch: [runFlow("c", "f_x")] } as Step], new Map([["f_x", "f_n"]]));
    const t = out[0] as Extract<Step, { type: "try" }>;
    expect((t.body[0] as { flowId: string }).flowId).toBe("f_n");
    expect((t.catch[0] as { flowId: string }).flowId).toBe("f_n");
  });
});

describe("wipeLocalData", () => {
  test("also removes the copied step (localStorage, outside IndexedDB)", async () => {
    copyStep(wait("c"));
    expect(readCopiedStep()).not.toBeNull();
    await useStore.getState().wipeLocalData();
    expect(readCopiedStep()).toBeNull();
    expect(localStorage.getItem("af.editor.clip")).toBeNull();
  });
});

describe("bulk saves and deletes (Library tag / move / delete / undo, backup restore)", () => {
  test("saveFlows stores every valid flow, reports the invalid one, and updates the library in batches", async () => {
    const st = useStore.getState();
    const many = Array.from({ length: 120 }, (_, i) => flow(`f_${i}`, [wait(`s${i}`)]));
    const bad = flow("f_bad", [wait("x"), wait("x")]);
    let updates = 0;
    const off = useStore.subscribe((s, prev) => { if (s.flows !== prev.flows) updates++; });
    const r = await st.saveFlows([...many.slice(0, 60), bad, ...many.slice(60)], { snapshot: false });
    off();
    expect(r.saved).toHaveLength(120);
    expect(r.failed.map((f) => f.name)).toEqual(["f_bad"]);
    expect(updates).toBeLessThanOrEqual(3);
    expect(useStore.getState().flows).toHaveLength(120);
    await useStore.getState().init();
    expect(useStore.getState().flows).toHaveLength(120);
  });

  test("a second save of the same flow in one batch bumps its revision and keeps a version", async () => {
    const st = useStore.getState();
    await st.saveFlow(flow("f_v", [wait("a")]));
    const r = await st.saveFlows([flow("f_v", [wait("b")]), flow("f_v", [wait("c")])]);
    expect(r.saved.map((f) => f.revision)).toEqual([1, 2]);
    expect((await st.versions("f_v")).map((v) => v.revision).sort()).toEqual([0, 1]);
  });

  test("deleteFlows removes them and their versions with one library update", async () => {
    const st = useStore.getState();
    await st.saveFlows([flow("f_1"), flow("f_2"), flow("f_3")]);
    await st.saveFlow(flow("f_1", [wait("w")]));
    let updates = 0;
    const off = useStore.subscribe((s, prev) => { if (s.flows !== prev.flows) updates++; });
    await useStore.getState().deleteFlows(["f_1", "f_2"]);
    off();
    expect(updates).toBe(1);
    expect(useStore.getState().flows.map((f) => f.id)).toEqual(["f_3"]);
    expect(await st.versions("f_1")).toEqual([]);
  });
});

describe("the Ledger's stored runs stay bounded", () => {
  const run = (i: number, startedAt = Date.now() - i * 1000): RunRecord => ({ id: `r_${i}`, flowId: "f", flowName: "F", platform: "windows", where: "native", status: "completed", actions: 0, iterations: 1, durationMs: 1, startedAt, events: [] });

  const event = { type: "log", level: "info", message: "m", at: 1 } as const;

  test("a run that is no longer among the newest 300 keeps its line and loses its events; the 5,001st goes", async () => {
    const old = { ...run(300), events: [event, event], dropped: 3 };
    await db.put("runs", old);
    await db.put("runs", run(4999.5));
    useStore.setState({ runs: Array.from({ length: 5000 }, (_, i) => (i === 299 ? { ...old, events: [], stored: true as const } : run(i === 4999 ? 4999.5 : i + 1))) });
    await useStore.getState().recordRun({ ...run(0), events: [event] });
    const { runs } = useStore.getState();
    expect(runs).toHaveLength(5000);
    expect(await db.get("runs", "r_300")).toMatchObject({ events: [], dropped: 5 });
    expect(runs[300]).toMatchObject({ id: "r_300", events: [], dropped: 5 });
    expect(runs[300]!.stored).toBeUndefined();
    expect(await db.get("runs", "r_4999.5")).toBeUndefined();
    expect((await db.get<RunRecord>("runs", "r_0"))!.events).toHaveLength(1);
  });

  test("a start loads all runs, slims the older ones an earlier version left whole, and drops the expired ones", async () => {
    for (let i = 0; i < 340; i++) await db.put("runs", { ...run(i), events: [event] });
    await db.put("runs", run(900, Date.now() - 31 * 86_400_000));
    for (const again of [false, true]) {
      await useStore.getState().init();
      await vi.waitFor(() => expect(useStore.getState().runsLoaded).toBe(true));
      const { runs } = useStore.getState();
      expect(runs.map((r) => r.id)).toEqual(Array.from({ length: 340 }, (_, i) => `r_${i}`));
      expect(runs.filter((r) => r.stored)).toHaveLength(300);
      expect(runs[320]).toMatchObject({ events: [], dropped: 1 });
      await vi.waitFor(async () => expect(await db.all("runs")).toHaveLength(340));
      expect((await db.all<RunRecord>("runs")).filter((r) => r.events.length), String(again)).toHaveLength(300);
    }
  });
});

describe("two tabs", () => {
  test("a change made in another tab is read again: flows, deletes and settings", async () => {
    await useStore.getState().init();
    const st = useStore.getState();
    await st.saveFlow(flow("f_here", [wait("s1")]));
    await st.saveFlow(flow("f_gone", [wait("s1")]));
    // What the other tab does: it writes to IndexedDB and announces it on its own channel.
    const other = new BroadcastChannel("autoflow");
    await db.put("flows", flow("f_there", [wait("s1")], "From the other tab"));
    await db.delete("flows", "f_gone");
    await db.put("kv", { ...useStore.getState().settings, haltHotkey: { key: "F9", modifiers: [] } }, "settings");
    for (const [store, key] of [["flows", "f_there"], ["flows", "f_gone"], ["kv", "settings"]]) other.postMessage({ store, key });
    await vi.waitFor(() => expect(useStore.getState().flows.map((f) => f.id).sort()).toEqual(["f_here", "f_there"]));
    // This tab's next setting keeps the other tab's.
    await useStore.getState().updateSettings({ countdownMs: 0 });
    expect(await kv.get("settings")).toMatchObject({ countdownMs: 0, haltHotkey: { key: "F9" } });
    other.close();
  });
});
