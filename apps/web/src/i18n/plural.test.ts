import { afterAll, expect, test } from "vitest";
import { setLocale, t } from "./index";

afterAll(() => setLocale("en"));

test("one item reads as one, in languages that tell them apart", async () => {
  await setLocale("en");
  expect([t("pulse.actions", { n: 1 }), t("pulse.actions", { n: 2 }), t("pulse.actions", { n: 0 })]).toEqual(["1 action", "2 actions", "0 actions"]);
  await setLocale("fr");
  expect([t("keyforge.conflictsN", { n: 0 }), t("keyforge.conflictsN", { n: 1 }), t("keyforge.conflictsN", { n: 2 })]).toEqual(["0 conflit", "1 conflit", "2 conflits"]);
  expect(t("pulse.actions", { n: 1 })).toBe("1 action"); // same words as the English text
  await setLocale("ko");
  expect(t("pulse.actions", { n: 1 })).toBe(t("pulse.actions", { n: 2 }).replace("2", "1"));
});
