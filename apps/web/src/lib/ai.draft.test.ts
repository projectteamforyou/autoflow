import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { findDuplicateIds } from "@autoflow/core";
import { draftFlow } from "./ai";
import { useStore } from "./store";

const answer = (content: string) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { "content-type": "application/json" } })));

describe("draftFlow with what local models really answer", () => {
  const before = useStore.getState().settings;
  beforeEach(() => useStore.setState({ settings: { ...before, ai: { ...before.ai, provider: "openai", presetId: "ollama", baseUrl: "http://localhost:11434/v1", model: "m" } } }));
  afterEach(() => {
    vi.unstubAllGlobals();
    useStore.setState({ settings: before });
  });

  test("steps without ids, or with repeated ones, get their own", async () => {
    answer(JSON.stringify({ name: "D", steps: [{ type: "log", message: "a" }, { type: "loop", mode: "count", count: 2, body: [{ id: "x", type: "wait", ms: 5 }, { id: "x", type: "wait", ms: 6 }] }] }));
    const r = await draftFlow("d", "English");
    expect(r.issues).toEqual([]);
    expect(findDuplicateIds(r.flow!.steps)).toEqual([]);
  });

  test("a sentence or a code fence around the JSON is fine; no JSON is said", async () => {
    answer('Here is your flow:\n```json\n{"name":"D","steps":[{"type":"wait","ms":5}]}\n```\nEnjoy!');
    expect((await draftFlow("d", "English")).flow?.name).toBe("D");
    answer("I cannot do that.");
    expect((await draftFlow("d", "English")).issues).toHaveLength(1);
    answer("null");
    expect((await draftFlow("d", "English")).issues).toHaveLength(1);
  });

  test("answers with thoughts, other braces, nulls and ids like \"step 1\"", async () => {
    const flow = { name: "F", trigger: null, description: null, steps: [{ id: "step 1", type: "setVar", name: "x", value: "1", onError: { strategy: "goto", gotoStepId: "step 2" } }, { id: "step 2", type: "wait", ms: 5 }] };
    const text = `<think>maybe {"type":"wait"}? or {"steps":[]}</think>\nIt types {{date()}} first:\n${JSON.stringify(flow)}\nReplace {name} with yours.`;
    answer(text);
    const d = await draftFlow("d", "English");
    expect(d.issues).toEqual([]);
    expect(d.flow!.steps).toHaveLength(2);
    expect(d.flow!.steps[0]!.onError!.gotoStepId).toBe(d.flow!.steps[1]!.id);
  });
});
