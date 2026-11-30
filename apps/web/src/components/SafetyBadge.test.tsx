/** A flow whose only step runs a risky flow used to show "low" in the library and editor, while the run itself asked for approval. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test } from "vitest";
import { createFlow } from "@autoflow/core";
import { SafetyBadge } from "./ui";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

test("the Safety badge counts the flows a flow calls", () => {
  const callee = createFlow({ name: "wipe", id: "f_wipe", steps: [{ id: "d", type: "file", op: "delete", path: "C:/x.txt" }] });
  const caller = createFlow({ name: "caller", id: "f_caller", steps: [{ id: "r", type: "runFlow", flowId: "f_wipe" }] });
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(<><SafetyBadge flow={caller} /><SafetyBadge flow={caller} library={[caller, callee]} /></>));
  const [alone, withCalls] = [...host.querySelectorAll(".badge")];
  expect(alone!.className).toContain("low");
  expect(withCalls!.className).not.toContain("low");
  act(() => root.unmount());
});
