import { beforeEach, describe, expect, test, vi } from "vitest";
import { pickOnScreen } from "./pickPoint";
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
});
