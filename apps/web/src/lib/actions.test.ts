/**
 * Restore / start-up actions with the real store, dialogs and IndexedDB (fake-indexeddb); only the
 * file download and the sandbox runner are stubbed.
 */
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createFlow, createProfile, type Flow, type Step } from "@autoflow/core";

const downloads: { name: string; data: string }[] = [];
vi.mock("../components/ui", () => ({ download: (name: string, data: string) => void downloads.push({ name, data }) }));
const runInCanvas = vi.fn(async () => ({}));
vi.mock("./runner", () => ({ runInCanvas: (...a: unknown[]) => runInCanvas(...(a as [])), runNative: vi.fn(), isFlowRunning: () => false }));

const { db } = await import("./db");
const { DEFAULT_SETTINGS, useStore } = await import("./store");
const { OTHER, useDialogs } = await import("./dialog");
const { buildBackup } = await import("./backup");
const { collectInputs, downloadBackup, exportToFile, importFileTooLarge, restoreBackupFile, shareLink, startFlow, toastRestored, warnUnreadableFlows } = await import("./actions");

const wait = (id: string): Step => ({ id, type: "wait", ms: 100, jitterMs: 0 });
const flow = (id: string, name = id): Flow => ({ ...createFlow({ name, id }), steps: [wait(`${id}_s`)] });
/** A File-like object: jsdom's File has no reliable text()/slice().text(). */
const file = (text: string, size = text.length) => ({ size, text: async () => text, slice: (a: number, b: number) => ({ text: async () => text.slice(a, b) }) }) as unknown as File;
const tick = () => new Promise((r) => setTimeout(r, 0));
async function waitForDialog() {
  for (let i = 0; i < 50 && !useDialogs.getState().stack.length; i++) await tick();
  const top = useDialogs.getState().stack.at(-1);
  if (!top) throw new Error("no dialog opened");
  return top;
}

beforeEach(async () => {
  await db.clearAll();
  downloads.length = 0;
  runInCanvas.mockClear();
  useDialogs.setState({ stack: [] });
  useStore.setState({ flows: [], unreadable: [], profiles: [], runs: [], settings: DEFAULT_SETTINGS, toasts: [], active: null, ready: true });
});

describe("restore: paused triggers", () => {
  test("are applied right after the flows are imported — before (and without) the settings confirm", async () => {
    const backup = buildBackup({ flows: [flow("f_a"), flow("f_b")], settings: { ...DEFAULT_SETTINGS, theme: "light", pausedTriggers: ["f_a", "f_zzz"] } });
    const done = restoreBackupFile(file(JSON.stringify(backup)));
    const dialog = await waitForDialog();
    // The "apply settings?" dialog is open: the flow is in the library and already paused.
    expect(useStore.getState().flows.map((f) => f.id).sort()).toEqual(["f_a", "f_b"]);
    expect(useStore.getState().settings.pausedTriggers).toEqual(["f_a"]);
    useDialogs.getState().close(dialog.id, { ok: false }); // skip settings
    const r = await done;
    expect(r).toMatchObject({ flows: 2, settings: false });
    expect(useStore.getState().settings.pausedTriggers).toEqual(["f_a"]);
    expect(useStore.getState().settings.theme).toBe(DEFAULT_SETTINGS.theme);
  });

  test("applying the settings keeps the merged list (local pauses are not overwritten)", async () => {
    await useStore.getState().saveFlow(flow("f_local"));
    await useStore.getState().updateSettings({ pausedTriggers: ["f_local"] });
    const backup = buildBackup({ flows: [flow("f_a")], settings: { ...DEFAULT_SETTINGS, theme: "light", pausedTriggers: ["f_a"] } });
    const done = restoreBackupFile(file(JSON.stringify(backup)));
    const dialog = await waitForDialog();
    useDialogs.getState().close(dialog.id, { ok: true });
    expect((await done)!.settings).toBe(true);
    expect(useStore.getState().settings.theme).toBe("light");
    expect(useStore.getState().settings.pausedTriggers.sort()).toEqual(["f_a", "f_local"]);
  });

  test('"Export selected" carries the pause of the exported flows only; restoring it asks nothing', async () => {
    await useStore.getState().saveFlow(flow("f_a"));
    await useStore.getState().saveFlow(flow("f_b"));
    await useStore.getState().updateSettings({ pausedTriggers: ["f_a", "f_b"] });
    downloadBackup([useStore.getState().flows.find((f) => f.id === "f_a")!]);
    const text = downloads[0]!.data;
    expect(text).not.toContain("\n"); // not pretty-printed
    expect(JSON.parse(text).settings).toEqual({ pausedTriggers: ["f_a"] });
    // Restore on a clean device.
    await db.clearAll();
    useStore.setState({ flows: [], settings: DEFAULT_SETTINGS });
    const r = await restoreBackupFile(file(text));
    expect(useDialogs.getState().stack).toHaveLength(0);
    expect(r).toMatchObject({ flows: 1, settings: false });
    expect(useStore.getState().settings.pausedTriggers).toEqual(["f_a"]);
  });

  test("keep both: the copy of a paused flow is paused under its new id", async () => {
    await useStore.getState().saveFlow(flow("f_a"));
    const done = restoreBackupFile(file(JSON.stringify(buildBackup({ flows: [flow("f_a", "older")], pausedTriggers: ["f_a"] }))));
    const conflict = await waitForDialog();
    useDialogs.getState().close(conflict.id, { ok: true, value: OTHER }); // keep both
    await done;
    const copy = useStore.getState().flows.find((f) => f.id !== "f_a")!;
    expect(useStore.getState().settings.pausedTriggers).toEqual([copy.id]);
  });
});

describe("import size limits", () => {
  const backupHead = '{"format":"autoflow.backup","version":1,"flows":[';
  test("2 MB for single flows, 50 MB for backups, decided from the first bytes", async () => {
    expect(await importFileTooLarge(file("{}", 1_999_999))).toBe(false);
    expect(await importFileTooLarge(file('{"format":"autoflow.flow"}', 2_000_001))).toBe(true);
    expect(await importFileTooLarge(file(backupHead, 30_000_000))).toBe(false);
    expect(await importFileTooLarge(file('{\n  "format": "autoflow.backup",', 30_000_000))).toBe(false); // older pretty-printed files
    expect(await importFileTooLarge(file(backupHead, 50_000_001))).toBe(true);
  });

  test("restoreBackupFile refuses an oversized non-backup before reading it", async () => {
    const big = { size: 3_000_000, slice: () => ({ text: async () => '{"name":"x"' }), text: vi.fn(async () => "{}") } as unknown as File;
    await expect(restoreBackupFile(big)).rejects.toThrow(/too large/);
    expect(big.text).not.toHaveBeenCalled();
  });
});

describe("start-up warning for unreadable flows", () => {
  test("one sticky toast whose action downloads the raw JSON", () => {
    warnUnreadableFlows();
    expect(useStore.getState().toasts).toHaveLength(0);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const raw = { id: "f_bad", name: "Broken", steps: [{ id: "x" }, { id: "x" }] };
    useStore.setState({ unreadable: [{ id: "f_bad", name: "Broken", issue: 'steps: duplicate step id "x"', raw }, { id: "", issue: "name: Required", raw: { nope: 1 } }] });
    warnUnreadableFlows();
    log.mockRestore();
    const toasts = useStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({ kind: "warning", text: "2 flows could not be loaded. They are still stored on this device — export them so nothing is lost." });
    toasts[0]!.action!.run();
    expect(downloads).toHaveLength(1);
    expect(downloads[0]!.name).toMatch(/^autoflow-unreadable-flows-\d{4}-\d\d-\d\d\.json$/);
    const body = JSON.parse(downloads[0]!.data);
    expect(body.flows).toHaveLength(2);
    expect(body.flows[0]).toEqual({ id: "f_bad", name: "Broken", issue: 'steps: duplicate step id "x"', raw });
  });

  test("a restore reports flows that could not be saved", () => {
    toastRestored({ flows: 2, profiles: 0, failed: 1, failedIssue: 'Bad: steps: duplicate step id "d"' });
    const kinds = useStore.getState().toasts.map((x) => x.kind);
    expect(kinds).toEqual(["success", "error"]);
    expect(useStore.getState().toasts[1]!.text).toContain("Bad: steps: duplicate");
  });
});

describe("partial runs in the browser", () => {
  const navigate = vi.fn();
  test("do not start while another run is active", async () => {
    useStore.setState({ active: { runId: "r1", flowId: "f_x", flowName: "X", where: "canvas", state: "running", startedAt: 0, actions: 0 } });
    await startFlow(flow("f_a"), navigate, { transient: true });
    expect(runInCanvas).not.toHaveBeenCalled();
    expect(useStore.getState().toasts.at(-1)).toMatchObject({ kind: "warning", text: "Another run is still active. Stop it or wait until it has finished." });
  });

  test("otherwise run in the sandbox and are marked as partial", async () => {
    await startFlow(flow("f_a"), navigate, { transient: true });
    expect(runInCanvas).toHaveBeenCalledTimes(1);
    expect((runInCanvas.mock.calls[0] as unknown[])[1]).toMatchObject({ partial: true });
  });
});

describe("import / restore messages", () => {
  test("a cut-off backup is reported as a damaged backup, not as a single flow from a sender", async () => {
    const text = JSON.stringify(buildBackup({ flows: [flow("f_a"), flow("f_b")] }));
    await expect(restoreBackupFile(file(text.slice(0, Math.floor(text.length * 0.6))))).rejects.toThrow(/backup file is cut off or damaged/);
    // A backup header with no flow list is just as unreadable.
    await expect(restoreBackupFile(file('{"format":"autoflow.backup","version":1}'))).rejects.toThrow(/backup file is cut off or damaged/);
    expect(useStore.getState().flows).toHaveLength(0);
  });

  test("anything that is not a backup resolves null (the caller tries a single-flow import)", async () => {
    for (const text of ["", "null", "42", "[]", '{"name":"x"}', JSON.stringify(flow("f_x"))]) expect(await restoreBackupFile(file(text))).toBeNull();
  });

  test("each whole-file problem has its own sentence and advice", async () => {
    const { importFlow } = await import("@autoflow/core");
    const { importProblem, importProblemText } = await import("./importProblems");
    const msg = async (text: string) => importProblemText((await importFlow(text)).issues);
    expect(await msg("")).toMatch(/file is empty/);
    expect(await msg("null")).toMatch(/doesn't contain an AutoFlow flow/);
    expect(await msg("[1]")).toMatch(/doesn't contain an AutoFlow flow/);
    expect(await msg("7")).toMatch(/doesn't contain an AutoFlow flow/);
    expect(await msg('{"name": "x", "steps": [')).toMatch(/cut off or damaged/);
    expect(await msg("plain text")).toMatch(/can't be read as JSON/);
    expect(await msg(JSON.stringify(buildBackup({ flows: [flow("f_a")] })))).toMatch(/backup with several flows.*Settings → Your data → Restore backup/);
    expect(await msg(JSON.stringify({ ...flow("f_n"), steps: [{ id: "s1", type: "teleport" }] }))).toMatch(/newer version of AutoFlow/);
    // Never the raw validation text for a top-level problem.
    for (const text of ["null", "[]", "1"]) expect(await msg(text)).not.toMatch(/Expected|received/);
    expect(importProblem("made with a newer version")?.damaged).toBe(false);
    expect(importProblem("incomplete JSON")?.damaged).toBe(true);
    // A field-level problem names its path.
    expect(await msg(JSON.stringify({ ...flow("f_w"), steps: [{ id: "s1", type: "wait", ms: -1 }] }))).toMatch(/steps\.0\.ms/);
  });
});

describe("run inputs", () => {
  const ask = (type: "string" | "number" | "boolean" | "list", initial?: unknown): Flow =>
    ({ ...flow("f_in"), variables: [{ name: "v", type, prompt: "Value?", ...(initial === undefined ? {} : { initial }) }] }) as unknown as Flow;
  const answer = async (f: Flow, ...typed: string[]) => {
    const result = collectInputs(f);
    for (const value of typed) {
      const d = await waitForDialog();
      useDialogs.getState().close(d.id, { ok: true, value });
      await tick();
    }
    return result;
  };

  test("arrive in the variable's own type", async () => {
    expect(await answer(ask("list"), "a, b，c")).toEqual({ v: ["a", "b", "c"] });
    expect(await answer(ask("number"), " 2.5 ")).toEqual({ v: 2.5 });
    expect(await answer(ask("boolean"), "Yes")).toEqual({ v: true });
    expect(await answer(ask("boolean"), "0")).toEqual({ v: false });
    expect(await answer(ask("string"), " kept as typed ")).toEqual({ v: " kept as typed " });
  });

  test("a value of the wrong kind is asked again before the run, and cancel stops it", async () => {
    expect(await answer(ask("number"), "ten", "10")).toEqual({ v: 10 });
    const result = collectInputs(ask("boolean"));
    const first = await waitForDialog();
    useDialogs.getState().close(first.id, { ok: true, value: "maybe" });
    await tick();
    const second = await waitForDialog();
    expect(second.input?.value).toBe("maybe");
    expect(second.body).toBeTruthy();
    useDialogs.getState().close(second.id, { ok: false });
    expect(await result).toBeNull();
  });

  test("the question shows the default as it would be typed", async () => {
    const result = collectInputs(ask("list", ["x", "y"]));
    const d = await waitForDialog();
    expect(d.input?.value).toBe("x, y");
    useDialogs.getState().close(d.id, { ok: false });
    await result;
  });
});

describe("sharing a flow that starts at a place", () => {
  test("asks first, and No shares nothing", async () => {
    const f = { ...flow("f_home"), trigger: { type: "location", lat: 37.5, lng: 127, radiusM: 100, on: "enter" } } as unknown as Flow;
    const shared = shareLink(f);
    const d = await waitForDialog();
    expect(d.title).toBeTruthy();
    useDialogs.getState().close(d.id, { ok: false });
    expect(await shared).toBeNull();
  });
});

test("exporting a flow with a table: with its rows, without them, or not at all", async () => {
  const f = { ...flow("f_t"), variables: [{ name: "rows", type: "list", initial: ["Kim\t010-1"] }] } as unknown as Flow;
  const answer = async (result: { ok: boolean; value?: string }) => {
    downloads.length = 0;
    const done = exportToFile(f);
    useDialogs.getState().close((await waitForDialog()).id, result);
    await done;
    return downloads.map((d) => d.data.includes("010-1"));
  };
  expect(await answer({ ok: true })).toEqual([true]);
  expect(await answer({ ok: true, value: OTHER })).toEqual([false]);
  // Esc, the ✕ and Back.
  expect(await answer({ ok: false })).toEqual([]);
});

describe("restore: what is here already", () => {
  const scheduled = (id: string): Flow => ({ ...flow(id, "Daily"), trigger: { type: "schedule", cron: "0 9 * * *" } });

  test("keeping both never overwrites an edited Keyforge profile, and the copy stays off", async () => {
    const st = useStore.getState();
    const old = createProfile("Work", "p_1");
    const same = createProfile("Same", "p_2");
    await st.saveProfile({ ...old, name: "Work, edited for weeks" });
    await st.saveProfile(same);
    const backup = buildBackup({ flows: [], profiles: [old, same] });
    const done = restoreBackupFile(file(JSON.stringify(backup)));
    const dialog = await waitForDialog();
    useDialogs.getState().close(dialog.id, { ok: true, value: OTHER });
    await done;
    const now = useStore.getState().profiles;
    expect(now.find((p) => p.id === "p_1")?.name).toBe("Work, edited for weeks");
    expect(now.filter((p) => p.name === "Work")).toMatchObject([{ enabled: false }]);
    expect(now).toHaveLength(3);
  });

  test("a scheduled flow kept twice does not run twice", async () => {
    await useStore.getState().saveFlow(scheduled("f_d"));
    const done = restoreBackupFile(file(JSON.stringify(buildBackup({ flows: [{ ...scheduled("f_d"), color: "#000000" }, flow("f_plain")] }))));
    useDialogs.getState().close((await waitForDialog()).id, { ok: true, value: OTHER });
    const r = await done;
    const { flows, settings } = useStore.getState();
    const copy = flows.find((f) => f.name === "Daily" && f.id !== "f_d")!;
    expect(settings.pausedTriggers).toEqual([copy.id]);
    expect(r?.paused).toBe(1);
  });
});
