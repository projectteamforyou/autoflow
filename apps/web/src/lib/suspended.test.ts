import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { noteSuspended, suspendedSpans, wasSuspended } from "./suspended";

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

test("what was skipped while suspended is known, also when the app was closed meanwhile", () => {
  vi.setSystemTime(1_000_000);
  noteSuspended(true);
  noteSuspended(true); // the event and the answer say the same
  vi.advanceTimersByTime(150_000);
  // Closed here: the last full minute is kept.
  expect(suspendedSpans()).toEqual([[1_000_000, 1_120_000]]);
  noteSuspended(false);
  expect(suspendedSpans()).toEqual([[1_000_000, 1_150_000]]);
  vi.advanceTimersByTime(600_000);
  expect(suspendedSpans()).toHaveLength(1);
  expect([999_999, 1_000_000, 1_149_000, 1_150_001].map((x) => wasSuspended(x))).toEqual([false, true, true, false]);
  noteSuspended(false); // never on: nothing to note
  expect(suspendedSpans()).toHaveLength(1);
});

test("a broken note is no note", () => {
  localStorage.setItem("af.suspended", '[1,["a",2],[5,9]]');
  expect(suspendedSpans()).toEqual([[5, 9]]);
  localStorage.setItem("af.suspended", "{");
  expect(wasSuspended(5)).toBe(false);
});
