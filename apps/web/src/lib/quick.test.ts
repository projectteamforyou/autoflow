import { expect, test } from "vitest";
import { createFlow, type Flow } from "@autoflow/core";
import { boxBetween } from "../components/CropDialog";
import { quickFlows } from "./quick";

const flow = (id: string, more: Partial<Flow> = {}): Flow => ({ ...createFlow({ name: id, id, steps: [{ id: "s", type: "wait", ms: 1 }] as never }), targets: ["web", "windows", "android"], ...more });

test("favourites come first, then what ran last; the rest is not offered", () => {
  const flows = [flow("never"), flow("old"), flow("last"), flow("fav", { favorite: true }), flow("empty", { favorite: true, steps: [] }), flow("other", { favorite: true, targets: [] as never })];
  const runs = [{ flowId: "last" }, { flowId: "old" }, { flowId: "last" }, { flowId: "gone" }];
  expect(quickFlows(flows, runs).map((f) => f.id)).toEqual(["fav", "last", "old"]);
  expect(quickFlows(Array.from({ length: 30 }, (_, i) => flow(`f${i}`, { favorite: true })), [])).toHaveLength(10);
});

test("the frame is inside the picture whichever corner comes first", () => {
  const size = { width: 100, height: 50 };
  expect(boxBetween({ x: 90, y: 40 }, { x: -20, y: 10.4 }, size)).toEqual({ x: 0, y: 10, w: 90, h: 30 });
  expect(boxBetween({ x: 500, y: 500 }, { x: 400, y: 400 }, size)).toEqual({ x: 100, y: 50, w: 0, h: 0 });
});
