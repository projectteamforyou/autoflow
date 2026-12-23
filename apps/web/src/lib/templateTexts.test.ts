/** What a template shows or types while it runs is in the user's language, not only its name. */
import { expect, test } from "vitest";
import { TEMPLATES, childLists, type Step } from "@autoflow/core";
import { setLocale, t } from "../i18n";
import { useStore } from "./store";
import { TEMPLATE_TEXTS } from "./templateTexts";

const shown = (steps: readonly Step[]): string[] =>
  steps.flatMap((s) => [
    ...(s.type === "notify" ? [s.title, s.body] : s.type === "confirm" ? [s.message] : s.type === "type" ? [s.text] : []),
    ...childLists(s).flatMap(shown),
  ]);

test("every text of a template has a translation", () => {
  const texts = TEMPLATES.flatMap((x) => shown(x.flow.steps)).filter((x) => x && /[a-z]{3}/i.test(x.replace(/\{\{.*?\}\}/g, "")));
  expect(texts.length).toBeGreaterThan(12);
  expect(texts.filter((x) => !(x in TEMPLATE_TEXTS))).toEqual([]);
});

test("placeholders survive, and the installed flow is in Korean", async () => {
  await useStore.getState().init();
  await setLocale("ko");
  for (const [en, key] of Object.entries(TEMPLATE_TEXTS)) expect(t(key).match(/\{\{.*?\}\}/g), key).toEqual(en.match(/\{\{.*?\}\}/g));
  const f = (await useStore.getState().installTemplate("break-reminder"))!;
  expect(shown(f.steps)[0]).toBe("눈 휴식");
  await setLocale("en");
});
