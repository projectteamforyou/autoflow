/** Email and share links on real paths survive the hash router, which knows no "#token=…" route. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { HashRouter, Navigate, Route, Routes } from "react-router-dom";
import { afterEach, expect, test, vi } from "vitest";

// jsdom's Blob has no stream(), which the share code (compression) needs.
vi.stubGlobal("Blob", (await import("node:buffer")).Blob);
const calls: { path: string; json?: unknown }[] = [];
let answer: (path: string) => unknown = () => ({});
vi.mock("./api", async (orig) => ({ ...(await orig<object>()), api: async (path: string, o: { json?: unknown } = {}) => (calls.push({ path, json: o.json }), answer(path)) }));
const { takeIncomingLink } = await import("./incoming");
const { handleIncomingLink } = await import("./links");
const { useStore } = await import("./store");
const { createFlow } = await import("@autoflow/core");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  calls.length = 0;
  history.replaceState(null, "", "/");
});

test("the token is taken and cleared before the router can replace it", async () => {
  history.replaceState(null, "", "/app/verify-email#token=afv_a%2Bb");
  const link = takeIncomingLink();
  expect(location.pathname + location.hash).toBe("/app/#/settings");
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<HashRouter><Routes><Route path="/settings" element={null} /><Route path="/" element={null} /><Route path="*" element={<Navigate to="/" replace />} /></Routes></HashRouter>));
  expect(location.hash).toBe("#/settings");
  await handleIncomingLink(link!);
  expect(calls).toEqual([{ path: "/v1/auth/verify-email", json: { token: "afv_a+b" } }]);
  act(() => root.unmount());
});

test("each kind of link, and pages that are not links", () => {
  const at = (url: string) => {
    history.replaceState(null, "", url);
    const l = takeIncomingLink();
    return [l, location.pathname + location.hash];
  };
  expect(at("/app/reset-password/#token=afr_1")).toEqual([{ kind: "reset", token: "afr_1" }, "/app/#/settings"]);
  expect(at("/app/s/Ab-3_x")).toEqual([{ kind: "share", id: "Ab-3_x" }, "/app/#/"]);
  expect(at("/app/verify-email")).toEqual([null, "/app/#/"]);
  expect(at("/app/#/flows?q=1")).toEqual([null, "/app/#/flows?q=1"]);
  expect(at("/app/index.html#/atlas")).toEqual([null, "/app/index.html#/atlas"]);
});

test("a share link opens the review in the running router; a dead one says why", async () => {
  history.replaceState(null, "", "/app/s/good");
  answer = () => ({ share: { flow: createFlow({ id: "f_1", name: "Shared" }) } });
  const changed = new Promise((r) => window.addEventListener("hashchange", r, { once: true }));
  await handleIncomingLink(takeIncomingLink()!);
  await changed;
  expect(location.hash).toMatch(/^#\/import\?code=/);
  answer = () => { throw new Error("gone"); };
  await handleIncomingLink({ kind: "share", id: "bad" });
  expect(useStore.getState().toasts.at(-1)!.kind).toBe("error");
});
