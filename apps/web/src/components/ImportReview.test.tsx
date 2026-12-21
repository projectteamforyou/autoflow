/**
 * Import review: a shared flow that looks for images says so before it is saved (shared flows never carry images).
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, test, vi } from "vitest";
import { createFlow, exportFlow, importFlow, type Flow } from "@autoflow/core";

vi.mock("../i18n", async (orig) => {
  const mod = await orig<typeof import("../i18n")>();
  const t = (key: string, params?: Record<string, string | number>) => (params ? `${key} ${JSON.stringify(params)}` : key);
  return { ...mod, t, useT: () => t };
});
const { ImportReview } = await import("./ImportReview");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

test("a shared flow with image steps tells the user to choose the images after saving", async () => {
  const flow: Flow = { ...createFlow({ name: "Img", id: "f_img" }), mode: "pro", steps: [{ id: "fi", type: "findImage", target: { kind: "image", ref: "img_1", confidence: 0.9 }, resultVar: "found", timeoutMs: 1000 }] } as Flow;
  const result = await importFlow(await exportFlow(flow));
  expect(result.ok).toBe(true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<MemoryRouter><ImportReview result={result} onClose={() => undefined} /></MemoryRouter>));
  expect(document.body.textContent).toContain('import.imagesMissing {"n":1}');
  act(() => root.unmount());
  host.remove();
});
