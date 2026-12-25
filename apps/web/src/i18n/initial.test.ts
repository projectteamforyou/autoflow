import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { initialLocale, setLocale } from "./index";

const phone = (l: string) => vi.spyOn(navigator, "languages", "get").mockReturnValue([l]);
beforeEach(() => localStorage.clear());
afterEach(async () => {
  vi.restoreAllMocks();
  await setLocale("en");
  localStorage.clear();
});

test("a language found out at the start is not a choice; one picked is", async () => {
  phone("ko-KR");
  await setLocale(initialLocale(), false);
  expect(localStorage.getItem("af.locale")).toBeNull();
  await setLocale("ja");
  expect(initialLocale()).toBe("ja");
});

test("Android: the language set for the app in the system settings wins from then on", async () => {
  phone("ko-KR");
  await setLocale("ko"); // stored by an earlier version without anybody's choice
  expect(initialLocale(true)).toBe("ko");
  phone("de-DE");
  expect(initialLocale(false)).toBe("ko");
  phone("fr-FR");
  expect(initialLocale(true)).toBe("fr");
  expect(initialLocale(true)).toBe("fr");
});
