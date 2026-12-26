import { beforeEach, describe, expect, test, vi } from "vitest";
import { emitLocalBridgeEvent } from "../platform";
import { announceLatePicks, pickManyOnScreen, pickOnScreen } from "./pickPoint";
import { useStore } from "./store";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("../platform", async (orig) => ({ ...(await orig<typeof import("../platform")>()), invoke, platform: "android", hasNativeBridge: true }));

const toasts = () => useStore.getState().toasts;

describe("pickOnScreen", () => {
  beforeEach(() => {
    useStore.setState({ toasts: [] });
    invoke.mockReset();
  });

  test("a point on a second monitor is stored relative to that monitor", async () => {
    invoke.mockImplementation(async (cmd: string) => (cmd === "pick_point" ? { x: 2560, y: 512, screen: { width: 1920, height: 1080, scale: 1 }, displayId: "D2" } : [{ id: "D2", primary: false, bounds: { x: 1920, y: 0, w: 1280, h: 1024 } }]));
    expect(await pickOnScreen()).toEqual({ x: 0.5, y: 0.5, display: { id: "D2", primary: false } });
  });

  test("Android without the accessibility service: says so, with the way to turn it on", async () => {
    invoke.mockRejectedValue(Object.assign(new Error("AutoFlow's accessibility service is off"), { code: "permission" }));
    expect(await pickOnScreen()).toBeNull();
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]!.action).toBeTruthy();
  });

  test("another failure is shown; closing or ignoring the crosshair is not one", async () => {
    invoke.mockRejectedValue(new Error("cannot show the picker: denied"));
    await pickOnScreen();
    expect(toasts()).toHaveLength(1);
    for (const why of ["point picking cancelled", "point picking was cancelled", "point picking timed out"]) {
      invoke.mockRejectedValue(new Error(why));
      expect(await pickOnScreen()).toBeNull();
    }
    expect(toasts()).toHaveLength(1);
  });

  test("several places in one go, in their order; an app that picks one gives one", async () => {
    const screen = { width: 1000, height: 2000, scale: 1 };
    invoke.mockResolvedValue({ x: 100, y: 200, screen, points: [{ x: 100, y: 200 }, { x: 500, y: 1500 }] });
    expect(await pickManyOnScreen(5)).toEqual([{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.75 }]);
    expect(invoke).toHaveBeenCalledWith("pick_point", { many: true, max: 5 });
    invoke.mockResolvedValue({ x: 100, y: 200, screen });
    expect(await pickManyOnScreen(5)).toEqual([{ x: 0.1, y: 0.1 }]);
    await pickManyOnScreen(1);
    expect(invoke).toHaveBeenLastCalledWith("pick_point", {});
    invoke.mockRejectedValue(new Error("point picking was cancelled"));
    expect(await pickManyOnScreen(5)).toEqual([]);
    expect(toasts()).toHaveLength(0);
  });

  test("places picked while the page was gone are all told, and stay on the screen", () => {
    announceLatePicks();
    emitLocalBridgeEvent({ kind: "pointPicked", x: 100, y: 200, screen: { width: 1000, height: 2000, scale: 1 }, points: [{ x: 100, y: 200 }, { x: 500, y: 1500 }] });
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]!.text).toContain("1: 10 % / 10 %, 2: 50 % / 75 %");
    expect(toasts()[0]!.action).toBeTruthy();
  });
});
