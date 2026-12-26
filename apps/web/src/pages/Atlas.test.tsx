/** Atlas → Community with what the server really sends (nulls, pages). */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFlow } from "@autoflow/core";

const asked: string[] = [];
let answer: (path: string) => unknown = () => ({});
const sent: { path: string; json: unknown }[] = [];
const names: unknown[] = [];
vi.mock("../lib/api", async (orig) => {
  const mod = await orig<typeof import("../lib/api")>();
  return {
    ...mod,
    getToken: async () => "t",
    auth: { ...mod.auth, me: async () => ({ id: "u", email: "a@example.com", displayName: "Old name" }), update: async (p: { displayName?: string | null }) => (names.push(p), { id: "u", email: "a@example.com", ...p }) },
    api: async (path: string, o: { json?: unknown } = {}) => (asked.push(path), o.json !== undefined && sent.push({ path, json: o.json }), answer(path)),
  };
});
vi.mock("../components/Shell", () => ({ Shell: ({ children, actions }: { children: React.ReactNode; actions?: React.ReactNode }) => <main>{actions}{children}</main> }));
const { AtlasPage } = await import("./Atlas");
const { useStore } = await import("../lib/store");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tpl = (id: number, o: object = {}) => ({ id: `t${id}`, name: `Template ${id}`, description: "", category: "gaming", platforms: ["web"], author: { name: null }, risk: { level: "low", score: 0, permissions: [] }, installs: 0, rating: { average: null, count: 0 }, ...o });
let host: HTMLDivElement;
let root: Root;
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 10))));
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent!.trim() === text);
beforeEach(() => {
  asked.length = 0;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const openCommunity = async () => {
  act(() => root.render(<MemoryRouter><AtlasPage /></MemoryRouter>));
  act(() => button("Community")!.click());
  await settle();
};

test("a template nobody has rated yet, by an author without a name, is listed", async () => {
  answer = () => ({ templates: [tpl(1), tpl(2, { author: { name: "Kim" }, rating: { average: 4.5, count: 2 } })], total: 2 });
  await openCommunity();
  const [a, b] = [...host.querySelectorAll(".flow-card")].map((c) => c.textContent!);
  expect(a).toContain("Template 1");
  expect(a).not.toMatch(/★|null/);
  expect(b).toContain("Kim · ★ 4.5 (2) ·");
  expect(button("Show more")).toBeUndefined();
});

const type = (el: HTMLInputElement | HTMLTextAreaElement, v: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

test("a report says why, and \"something else\" needs words", async () => {
  answer = () => ({ templates: [tpl(1)], total: 1 });
  await openCommunity();
  act(() => button("Report")!.click());
  const submit = () => [...document.querySelectorAll<HTMLButtonElement>("button.primary")].find((b) => b.textContent === "Report")!;
  const reasons = [...document.querySelectorAll<HTMLInputElement>("input[type=radio]")];
  expect(reasons).toHaveLength(7);
  expect(submit().disabled).toBe(true);
  act(() => reasons[6]!.click());
  expect(submit().disabled).toBe(true);
  act(() => reasons[1]!.click());
  type(document.querySelector("textarea")!, "Buys things");
  act(() => submit().click());
  await settle();
  expect(sent.at(-1)).toEqual({ path: "/v1/atlas/templates/t1/reports", json: { reason: "malicious", details: "Buys things" } });
});

test("a template is published under the name the author chose", async () => {
  useStore.setState({ flows: [createFlow({ id: "f_1", name: "Mine" })] });
  answer = () => ({ templates: [], total: 0 });
  await openCommunity();
  act(() => button("Publish")!.click());
  await settle();
  const name = document.querySelector<HTMLInputElement>("input[autocomplete=nickname]")!;
  expect(name.value).toBe("Old name");
  type(name, "Kim");
  const flow = document.querySelector<HTMLSelectElement>('select[aria-label="Flow"]')!;
  act(() => {
    flow.value = "f_1";
    flow.dispatchEvent(new Event("change", { bubbles: true }));
  });
  act(() => [...document.querySelectorAll<HTMLButtonElement>("button.btn.primary")].at(-1)!.click());
  await settle();
  expect(names).toEqual([{ displayName: "Kim" }]);
  expect(sent.at(-1)!.path).toBe("/v1/atlas/templates");
});

test("templates after the first page can be reached and are never listed twice", async () => {
  answer = (p) => (p.includes("page=2") ? { templates: [tpl(2), tpl(3)], total: 3 } : { templates: [tpl(1), tpl(2)], total: 3 });
  await openCommunity();
  act(() => button("Show more")!.click());
  await settle();
  expect(asked.at(-1)).toContain("page=2");
  expect(host.querySelectorAll(".flow-card")).toHaveLength(3);
  expect(button("Show more")).toBeUndefined();
});

test("nothing found for a filter is not an invitation to be the first", async () => {
  answer = () => ({ templates: [], total: 0 });
  await openCommunity();
  const first = host.querySelector(".empty")!.textContent;
  act(() => [...host.querySelectorAll<HTMLButtonElement>("button.badge")][1]!.click());
  await settle();
  expect(host.querySelector(".empty")!.textContent).toBe("Nothing found");
  expect(first).not.toBe("Nothing found");
});
