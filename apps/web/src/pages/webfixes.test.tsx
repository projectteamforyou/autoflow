import { describe, expect, it } from "vitest";
import { InputProfileSchema, createProfile, type RunEvent } from "@autoflow/core";
import { paymentFailure } from "./Billing";
import { withoutInvalid } from "./Keyforge";
import { shortEvent } from "../lib/runner";

describe("what the buyer is told", () => {
  it("tells a blocked window and a cancelled payment from a declined card", () => {
    expect(paymentFailure("FAILURE_TYPE_PG [3017] 팝업 차단")).toBe("billing.popupBlocked");
    expect(paymentFailure("SDK Popup window was blocked")).toBe("billing.popupBlocked");
    expect(paymentFailure("FAILURE_TYPE_PG [3001] 사용자가 결제를 취소하였습니다")).toBe("billing.cancelled");
    expect(paymentFailure("FAILURE_TYPE_PG PAY_PROCESS_CANCELED")).toBe("billing.cancelled");
    expect(paymentFailure("FAILURE_TYPE_PG 한도초과 30170원", "billing.failedGeneric")).toBe("billing.failedPg");
    expect(paymentFailure("INVALID_REQUEST", "billing.failedGeneric")).toBe("billing.failedGeneric");
  });
});

describe("leaving Keyforge with an unfinished entry", () => {
  it("drops only that entry", () => {
    const p = createProfile("P", "p_1");
    const mapping = (id: string, key: string) => ({ id, from: { kind: "key" as const, key, modifiers: [] }, to: { kind: "key" as const, key: "Escape", modifiers: [] }, repeat: "none" as const, repeatMs: 100, enabled: true });
    p.layers[0]!.mappings = [mapping("m1", "a"), mapping("m2", ""), mapping("m3", "b")];
    p.textExpansions = [{ id: "t1", abbreviation: ";", text: "x", apps: [] }, { id: "t2", abbreviation: ";sig", text: "Best", apps: [] }];
    const good = withoutInvalid(p)!;
    expect(InputProfileSchema.safeParse(good).success).toBe(true);
    expect(good.layers[0]!.mappings.map((m) => m.id)).toEqual(["m1", "m3"]);
    expect(good.textExpansions.map((x) => x.id)).toEqual(["t2"]);
    expect(p.textExpansions).toHaveLength(2);
    expect(withoutInvalid(good)).toBe(good);
    expect(withoutInvalid({ ...good, name: "" })).toBeNull();
    // Entries that were fine before go back to that; the rules as a whole.
    const saved = { ...good, layers: [{ ...good.layers[0]!, mappings: [mapping("m1", "a"), mapping("m2", "q")] }], rules: [{ kind: "time" as const, from: "09:00", to: "18:00", days: [1] }] };
    const back = withoutInvalid({ ...saved, layers: p.layers, textExpansions: [{ ...good.textExpansions[0]!, abbreviation: ";" }], rules: [{ ...saved.rules[0]!, from: "" }] }, saved)!;
    expect(back.layers[0]!.mappings).toEqual([mapping("m1", "a"), mapping("m2", "q"), mapping("m3", "b")]);
    expect(back.textExpansions).toEqual(good.textExpansions);
    expect(back.rules).toEqual(saved.rules);
  });
});

describe("run history", () => {
  it("keeps long values short", () => {
    const big = "가".repeat(1_000_000);
    for (const value of [big, [big], { a: big }]) expect(JSON.stringify(shortEvent({ type: "var", name: "x", value, at: 1 } as unknown as RunEvent)).length).toBeLessThan(2_200);
    const small = { type: "var", name: "x", value: { a: 1 }, at: 1 } as unknown as RunEvent;
    expect(shortEvent(small)).toBe(small);
  });
});
