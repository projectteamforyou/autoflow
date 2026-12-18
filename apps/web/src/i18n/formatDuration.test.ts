import { afterAll, describe, expect, test } from "vitest";
import { formatDuration, setLocale } from "./index";

describe("formatDuration", () => {
  afterAll(async () => {
    await setLocale("en");
  });

  test("English keeps the compact units and never shows 60 seconds", async () => {
    await setLocale("en");
    expect(formatDuration(250)).toBe("250 ms");
    expect(formatDuration(2500)).toBe("2.5 s");
    expect(formatDuration(25_000)).toBe("25 s");
    expect(formatDuration(200_000)).toBe("3 min 20 s");
    expect(formatDuration(119_600)).toBe("2 min 0 s");
    expect(formatDuration(7_500_000)).toBe("2 h 5 min");
  });

  test("other languages use their own units (a Korean summary read “3 min 20 s”)", async () => {
    await setLocale("ko");
    const ko = formatDuration(200_000);
    expect(ko).toContain("분");
    expect(ko).toContain("초");
    expect(ko).not.toMatch(/min| s$/);
    expect(formatDuration(25_000)).toContain("초");
    await setLocale("de");
    expect(formatDuration(2500)).toMatch(/^2,5\s/);
  });
});
