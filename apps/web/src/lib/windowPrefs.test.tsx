import { act } from "react";
import { createRoot } from "react-dom/client";
import type { WindowPrefs } from "@autoflow/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const calls: { cmd: string; args: unknown }[] = [];
let listener: ((e: unknown) => void) | null = null;
let stored = { closeAction: "tray", minimizeToTray: false, alwaysOnTop: false };

vi.mock("../platform", () => ({
  platform: "windows",
  hasNativeBridge: true,
  invoke: vi.fn(async (cmd: string, args: { prefs?: Record<string, unknown> }) => {
    calls.push({ cmd, args });
    if (cmd === "window_prefs_set") {
      const { labels: _labels, ...rest } = args.prefs ?? {};
      stored = { ...stored, ...rest };
    }
    return stored;
  }),
  onBridgeEvent: (l: (e: unknown) => void) => {
    listener = l;
    return () => undefined;
  },
}));

const mod = await import("./windowPrefs");
const { setLocale } = await import("../i18n");

describe("window preferences (Windows app)", () => {
  beforeEach(() => {
    calls.length = 0;
    stored = { closeAction: "tray", minimizeToTray: false, alwaysOnTop: false };
    mod.resetWindowPrefsForTests();
  });

  it("loads the stored preferences and sends the tray texts once per language", async () => {
    await setLocale("en");
    mod.startWindowPrefs();
    mod.startWindowPrefs();
    await Promise.resolve();
    expect(calls.filter((c) => c.cmd === "window_prefs_get")).toHaveLength(1);
    const sets = calls.filter((c) => c.cmd === "window_prefs_set");
    expect(sets).toHaveLength(1);
    const labels = (sets[0]!.args as { prefs: { labels: Record<string, string> } }).prefs.labels;
    expect(labels.halt).toContain("{hotkey}");
    expect(labels.show).toBe("Show AutoFlow");
    // Dialogs of the app: every text is there, with the placeholders it fills in.
    expect(Object.entries(labels).filter(([, v]) => !v || (typeof v === "string" && /^(notice|tray)\./.test(v)))).toEqual([]);
    for (const [key, names] of Object.entries({ approveRisk: ["name", "score", "what"], approveScreen: ["name", "recorded", "current"], approveDisplay: ["display"], failed: ["name"], keyTaken: ["hotkey"], keyUsedBy: ["hotkey", "name"] })) {
      for (const n of names) expect(labels[key], key).toContain(`{${n}}`);
    }
    await setLocale("ko");
    const ko = calls.filter((c) => c.cmd === "window_prefs_set");
    expect(ko).toHaveLength(2);
    expect((ko[1]!.args as { prefs: { labels: Record<string, string> } }).prefs.labels.quit).toBe("AutoFlow 종료");
    expect((ko[1]!.args as { prefs: { labels: Record<string, string> } }).prefs.labels).toMatchObject({ run: "실행", suspend: "단축키·예약 일시 중단" });
    expect((ko[1]!.args as { prefs: { labels: { failed: string; permissions: Record<string, string> } } }).prefs.labels.failed).toBe("‘{name}’ 실행 실패");
    expect((ko[1]!.args as { prefs: { labels: { permissions: Record<string, string> } } }).prefs.labels.permissions["perm.input"]).toMatch(/마우스/);
    await setLocale("en");
  });

  it("follows a change made from the tray", async () => {
    mod.startWindowPrefs();
    await new Promise((r) => setTimeout(r, 0));
    listener?.({ kind: "windowPrefs", prefs: { closeAction: "quit", minimizeToTray: true, alwaysOnTop: true } });
    const seen: (WindowPrefs | null)[] = [];
    function Probe() {
      seen.push(mod.useWindowPrefs());
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
    expect(seen.at(-1)?.alwaysOnTop).toBe(true);
    expect(seen.at(-1)?.closeAction).toBe("quit");
    act(() => listener?.({ kind: "windowPrefs", prefs: { closeAction: "tray", minimizeToTray: false, alwaysOnTop: false } }));
    expect(seen.at(-1)?.alwaysOnTop).toBe(false);
    act(() => root.unmount());
  });

  it("setWindowPrefs sends only the patch and publishes what the app stored", async () => {
    const next = await mod.setWindowPrefs({ alwaysOnTop: true });
    expect(calls.at(-1)).toEqual({ cmd: "window_prefs_set", args: { prefs: { alwaysOnTop: true } } });
    expect(next.alwaysOnTop).toBe(true);
  });
});

