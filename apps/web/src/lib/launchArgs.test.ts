import { describe, expect, it } from "vitest";
import { parseArgs, showArgs } from "./launchArgs";

describe("open-app arguments", () => {
  it("keeps an argument with spaces in one piece", () => {
    expect(parseArgs('"C:/My Docs/a.txt" -x')).toEqual(["C:/My Docs/a.txt", "-x"]);
    expect(showArgs(["C:/My Docs/a.txt", "-x"])).toBe('"C:/My Docs/a.txt" -x');
  });
  it("reads plain words as before, apostrophes and backslashes included", () => {
    expect(parseArgs("  --a  -b it's C:\\dir\\ ")).toEqual(["--a", "-b", "it's", "C:\\dir\\"]);
    expect(parseArgs("")).toEqual([]);
  });
  it("shows what it can read back", () => {
    for (const args of [["a b"], ["C:\\My Docs\\"], ['say "hi"'], [`it's "both"`], [""], ["--x=a b", "c"], ["it's"], [`"'`]]) expect(parseArgs(showArgs(args))).toEqual(args);
  });
  it("accepts a quote that is still open and stays inside the schema's limits", () => {
    expect(parseArgs('"a b')).toEqual(["a b"]);
    expect(parseArgs(Array(20).fill("x").join(" "))).toHaveLength(16);
    expect(parseArgs("y".repeat(300))[0]).toHaveLength(260);
  });
});
