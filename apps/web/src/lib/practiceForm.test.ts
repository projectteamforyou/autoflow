import { expect, test } from "vitest";
import { FlowRun, SandboxBackend, createFlow, createVirtualClock } from "@autoflow/core";
import { emptyForm, fillForm, formLabels } from "./practiceForm";
import { formFillFlow } from "./table";

test("a flow made from a table fills in a form with its column titles, row by row", async () => {
  const columns = [{ name: "name", index: 0, title: "이름" }, { name: "mail", index: 1, title: "이메일" }, { name: "n", index: 2, title: "수량" }];
  const flow = formFillFlow(createFlow({ name: "t" }), [["김하나", "a@x.com", "1"], ["이둘", "b@x.com", "20"], ["Ann", "c@x.com", "3"]], columns);
  const labels = formLabels(flow)!;
  expect(labels).toEqual(["이름", "이메일", "수량"]);
  let form = emptyForm(labels);
  const r = await new FlowRun(flow, new SandboxBackend({ onEffect: (e) => (form = fillForm(form, e.action)) }), { clock: createVirtualClock(0), skipCountdown: true, confirmRisk: async () => true }).start();
  expect(r.error).toBeUndefined();
  expect(form.total).toBe(3);
  expect(form.sent[0]).toEqual(["Ann", "c@x.com", "3"]);
  expect(form.sent[2]).toEqual(["김하나", "a@x.com", "1"]);
  expect(form).toMatchObject({ at: 0, values: ["", "", ""] });
});

test("other flows have no form", () => {
  const key = (k: string) => ({ id: k, type: "key", key: k, modifiers: [], action: "press", repeat: 1 });
  expect(formLabels({ steps: [{ id: "t", type: "type", text: "hello", perCharDelayMs: 0 }, key("Enter")] as never })).toBeNull();
  expect(formLabels({ steps: [key("Tab"), key("Tab")] as never })).toBeNull();
  expect(formLabels(createFlow({ name: "x" }))).toBeNull();
});
