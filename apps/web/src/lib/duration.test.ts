import { describe, expect, it } from "vitest";
import { formatDuration, parseDuration, splitDuration } from "./duration";

describe("parseDuration", () => {
  it("reads a bare number in the field's unit", () => {
    expect(parseDuration("1500", "ms")).toBe(1500);
    expect(parseDuration("1.5", "s")).toBe(1500);
    expect(parseDuration("0.25", "s")).toBe(250);
    expect(parseDuration(".5", "s")).toBe(500);
    expect(parseDuration("1,5", "s")).toBe(1500);
  });
  it("understands typed units whatever the switch says", () => {
    expect(parseDuration("2s", "ms")).toBe(2000);
    expect(parseDuration("2 초", "ms")).toBe(2000);
    expect(parseDuration("250ms", "s")).toBe(250);
    expect(parseDuration("1m 30s", "ms")).toBe(90_000);
    expect(parseDuration("1분 30초", "ms")).toBe(90_000);
    expect(parseDuration("1분 30", "ms")).toBe(90_000);
    expect(parseDuration("1h", "ms")).toBe(3_600_000);
    expect(parseDuration("1.5秒", "ms")).toBe(1500);
    expect(parseDuration("2 Sec", "ms")).toBe(2000);
  });
  it("is undefined while the text is not a duration yet", () => {
    for (const t of ["", " ", "1.", "abc", "1x", "-5", "s", "1 2 3 x"]) expect(parseDuration(t, "ms")).toBeUndefined();
  });
  it("reads thousands separators in milliseconds, decimal commas in seconds", () => {
    expect(parseDuration("1,500", "ms")).toBe(1500);
    expect(parseDuration("10,000", "ms")).toBe(10_000);
    expect(parseDuration("1 500", "ms")).toBe(1500);
    expect(parseDuration("1.500", "ms")).toBe(1500);
    expect(parseDuration("1\u00a0500 ms", "s")).toBe(1500);
    expect(parseDuration("1,5", "s")).toBe(1500);
    expect(parseDuration("1,5", "ms")).toBe(2); // not a thousands group: a decimal comma, rounded
    expect(parseDuration("250ms 5", "ms")).toBeUndefined();
  });

  it("rounds to whole milliseconds", () => {
    expect(parseDuration("0.0004", "s")).toBe(0);
    expect(parseDuration("1.2345", "s")).toBe(1235);
  });
});

describe("formatDuration / splitDuration", () => {
  it("shows ms as whole numbers and seconds with up to 3 decimals", () => {
    expect(formatDuration(1500, "ms")).toBe("1500");
    expect(formatDuration(1500, "s")).toBe("1.5");
    expect(formatDuration(50, "s")).toBe("0.05");
    expect(formatDuration(60_000, "s")).toBe("60");
  });
  it("round-trips through the field in both units", () => {
    for (const ms of [0, 1, 50, 999, 1000, 1234, 60_000, 86_400_000]) {
      expect(parseDuration(formatDuration(ms, "s"), "s")).toBe(ms);
      expect(parseDuration(formatDuration(ms, "ms"), "ms")).toBe(ms);
    }
  });
  it("splits into hours, minutes and seconds", () => {
    expect(splitDuration(90_500)).toEqual({ h: 0, m: 1, s: 30.5 });
    expect(splitDuration(3_723_000)).toEqual({ h: 1, m: 2, s: 3 });
  });
});
