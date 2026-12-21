import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "./store";

/** A fresh module graph each time (the "started" guard), with the store state given; storage is shared. */
let state: { ready: boolean; onboarded: boolean } = { ready: true, onboarded: false };
let storeRef: typeof import("./store").useStore;
async function load() {
  vi.resetModules();
  const { useStore } = await import("./store");
  storeRef = useStore;
  useStore.setState({ flows: [], settings: { ...DEFAULT_SETTINGS, onboarded: state.onboarded }, ready: state.ready });
  return import("./stats");
}

const sent = () => fetchMock.mock.calls.filter((c) => String(c[0]).endsWith("/v1/stats/event")).map((c) => JSON.parse(String((c[1] as RequestInit).body)).event as string);
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchMock);
  state = { ready: true, onboarded: false };
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("anonymous funnel", () => {
  it("a new install sends first_open once; one-time steps never repeat", async () => {
    const s = await load();
    s.startPresence();
    s.track("first_flow");
    s.track("first_flow");
    s.track("flow_created");
    s.track("flow_created");
    s.track("first_run");
    s.track("first_run");
    expect(sent()).toEqual(["first_open", "first_flow", "flow_created", "flow_created", "first_run"]);
    // Opening again the same day: no second first_open, no return yet.
    const again = await load();
    again.startPresence();
    expect(sent().filter((e) => e === "first_open")).toHaveLength(1);
    expect(sent()).not.toContain("return_d1");
  });

  it("someone who used AutoFlow before the counters is never a first open, first flow or first run", async () => {
    state = { ready: true, onboarded: true };
    const s = await load();
    s.startPresence();
    s.track("first_flow");
    s.track("first_run");
    expect(sent()).toEqual([]);
  });

  it("counts returns on a later day and after a week, once each", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    (await load()).startPresence();
    vi.setSystemTime(new Date("2026-12-02T10:00:00Z"));
    (await load()).startPresence();
    (await load()).startPresence();
    vi.setSystemTime(new Date("2026-12-09T10:00:00Z"));
    (await load()).startPresence();
    expect(sent()).toEqual(["first_open", "return_d1", "return_d7"]);
  });

  it("never counts automated browsers (smoke tests, headless crawlers)", async () => {
    Object.defineProperty(navigator, "webdriver", { configurable: true, get: () => true });
    try {
      const s = await load();
      s.startPresence();
      s.track("flow_created");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      delete (navigator as { webdriver?: boolean }).webdriver;
    }
  });

  it("tells crawlers from phones whose model name ends in \"bot\"", async () => {
    const { isAutomated } = await load();
    const ua = (v: string) => Object.defineProperty(navigator, "userAgent", { configurable: true, get: () => v });
    try {
      ua("Mozilla/5.0 (Linux; Android 12; CUBOT P50 Build/SP1A.210812.016; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36");
      expect(isAutomated()).toBe(false);
      ua("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)");
      expect(isAutomated()).toBe(true);
    } finally {
      delete (navigator as { userAgent?: string }).userAgent;
    }
  });

  it("caps run results per device per day", async () => {
    const s = await load();
    for (let i = 0; i < 40; i++) s.track(i % 2 ? "run_ok" : "run_failed");
    expect(sent().filter((e) => e === "run_ok" || e === "run_failed")).toHaveLength(30);
  });

  it("waits for the library to load before deciding new install vs returning user", async () => {
    state = { ready: false, onboarded: false };
    const s = await load();
    s.startPresence();
    expect(sent()).toEqual([]);
    storeRef.setState({ ready: true, settings: { ...DEFAULT_SETTINGS, onboarded: true } });
    expect(sent()).toEqual([]); // an existing user, now known
  });
});
