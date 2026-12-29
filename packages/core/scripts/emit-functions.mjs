// Writes fixtures/engine/functions.json: json(), extract(), windowActive() and windowOpen() with odd input. The answers
// in `want` are written by hand; this script only refuses to write a file in which the TypeScript engine disagrees.
// The Rust (crates/engine/tests/expr.rs) and Kotlin (ExpressionFixtureTest) evaluators replay every case.
//
// `t` and `p` are variables of the case. Either may be `{ "$repeat": [text, count] }` or a list of those, joined.
// `windows`: what the run would answer to windowActive (active) and windowOpen (open).
import { mkdirSync, writeFileSync } from "node:fs";
import { evalExpr } from "../dist/index.js";

const BAD = { error: "json() was given a text that is not valid JSON" };
const PATH = { error: "json() path is not valid" };
const doc = '{"data":{"items":[{"name":"Kim","n":3},{"name":"이\\u0041","ok":true}],"none":null, "raw" : { "a" : [1,\n2] } },"data.x":7,"":8,"a":1,"\\u0061":2}';
const rep = (text, count) => ({ $repeat: [text, count] });

const json = [
  [doc, "data.items[0].name", "Kim"],
  [doc, "data.items[1].name", "이A"],
  [doc, "data.items[-1].ok", true],
  [doc, "data.items[2].name", null],
  [doc, "data.items[-3]", null],
  [doc, "data.items[00].n", 3],
  [doc, "data.items[99999999999999999999]", null],
  // An object keeps the text it stands in, spaces and line breaks too, also inside a list.
  [doc, "data.raw", '{ "a" : [1,\n2] }'],
  [doc, "data.items", ['{"name":"Kim","n":3}', '{"name":"이\\u0041","ok":true}']],
  [doc, "data.raw.a", [1, 2]],
  [doc, "data.none", null],
  [doc, "data.none.x", null],
  [doc, "data.items.length", null],
  [doc, "data[0]", null],
  [doc, '["data.x"]', 7],
  [doc, "['data.x']", 7],
  [doc, '[""]', 8],
  [doc, 'data["items"][0]["name"]', "Kim"],
  // Of two members with one name the later one counts, however the name is written.
  [doc, "a", 2],
  ['{"a":{"x":1},"a":[5]}', "a[0]", 5],
  ['{"a b":{"-":1}}', "a b.-", 1],
  ['{"constructor":1}', "constructor", 1],
  ["{}", "constructor", null],
  ["{}", "__proto__", null],
  ["{}", "a", null],
  ["[]", "[0]", null],
  ["5", "a", null],
  ["5", "", 5],
  [" \t\r\n[ ] ", "", []],
  ["\ufeff{\"a\":1}", "a", 1],
  ['"x"', "", "x"],
  ["true", "", true],
  ["false", "", false],
  ["null", "", null],
  // numbers
  ["-12.5e-1", "", -1.25],
  ["1E+2", "", 100],
  ["0", "", 0],
  ["0.1234567890123456789012345678901234567890", "", 0.12345678901234568],
  ["1e-400", "", 0],
  ["1e400", "", { error: "number out of range" }],
  ["[1,1e400]", "", { error: "number out of range" }],
  ["[1,1e400]", "[0]", 1],
  ["01", "", BAD],
  ["1.", "", BAD],
  [".5", "", BAD],
  ["+1", "", BAD],
  ["-", "", BAD],
  ["1e", "", BAD],
  ["1 2", "", BAD],
  ["0x10", "", BAD],
  ["NaN", "", BAD],
  ["１", "", BAD],
  // texts
  ['"\\"\\\\\\/\\b\\f\\n\\r\\t"', "", '"\\/\b\f\n\r\t'],
  ['"\\ud83d\\ude00"', "", "😀"],
  ['"\\uD83D\\uDE00😀"', "", "😀😀"],
  ['"a\\ud83db"', "", "a\ufffdb"],
  ['"\\ude00\\ud83d"', "", "\ufffd\ufffd"],
  ['"\\ud83d\\ud83d\\ude00"', "", "\ufffd😀"],
  ['{"\\ud83d":1}', "\ufffd", 1],
  ['"\\u0000"', "", "\u0000"],
  ['"\u007f\u2028"', "", "\u007f\u2028"],
  ['"\\u12g4"', "", BAD],
  ['"\\u12', "", BAD],
  ['"\\x41"', "", BAD],
  ['"\\', "", BAD],
  ['"a\nb"', "", BAD],
  ['"a\u0000"', "", BAD],
  ['"abc', "", BAD],
  ["'a'", "", BAD],
  // Valid at the place asked for, broken behind it.
  ['{"a":1,}', "a", BAD],
  ['{"a":1', "a", BAD],
  ['{"a":1}}', "a", BAD],
  ["[1,]", "[0]", BAD],
  ["[1 2]", "[0]", BAD],
  ["[,]", "", BAD],
  ['{a:1}', "a", BAD],
  ['{"a" 1}', "a", BAD],
  ['{"a":}', "a", BAD],
  ['{1:1}', "", BAD],
  ["[1}", "", BAD],
  ['{"a":1]', "", BAD],
  ["[", "", BAD],
  ["{", "", BAD],
  ["]", "", BAD],
  ["}", "", BAD],
  [",", "", BAD],
  ["tru", "", BAD],
  ["truefalse", "", BAD],
  ["nulll", "", BAD],
  ["True", "", BAD],
  ["", "", BAD],
  ["  ", "", BAD],
  ["\u00a01", "", BAD],
  ["<html>", "a", BAD],
  ["// no\n1", "", BAD],
  // paths
  [doc, "data..items", PATH],
  [doc, ".data", PATH],
  [doc, "data.", PATH],
  [doc, "data.items[]", PATH],
  [doc, "data.items[x]", PATH],
  [doc, "data.items[1.5]", PATH],
  [doc, "data.items[+1]", PATH],
  [doc, "data.items[ 1]", PATH],
  [doc, "data.items[１]", PATH],
  [doc, "data.items[0", PATH],
  [doc, "data.items[0]name", PATH],
  [doc, "data.items]", PATH],
  [doc, "data.[0]", PATH],
  [doc, '["data', PATH],
  ["not JSON", "[", PATH],
  // nesting
  [[rep("[", 60), "1", rep("]", 60)], rep("[0]", 60), 1],
  [[rep("[", 512), rep("]", 512)], rep("[0]", 511), []],
  [[rep("[", 512), rep("]", 512)], "", { error: "list too large" }],
  [[rep("[", 65), rep("]", 65)], "", 65],
  [[rep("[", 66), rep("]", 66)], "", { error: "list too large" }],
  [[rep("[", 513), rep("]", 513)], "[0]", { error: "json() text is nested too deeply" }],
  [rep("[", 200_000), "", { error: "json() text is nested too deeply" }],
  [[rep('{"a":', 512), "1", rep("}", 512)], rep("a.", 511), PATH],
  [[rep('{"a":', 512), "1", rep("}", 512)], ["a", rep(".a", 511)], 1],
  // size
  [["[1", rep(",1", 100_000), "]"], "", { error: "list too large" }],
  [["[1", rep(",1", 100_000), "]"], "[-1]", 1],
  [["[1", rep(",[1]", 50_000), "]"], "", { error: "list too large" }],
  [['"', rep("x", 999_998), '"'], "", 999_998],
  [['"', rep("x", 999_999), '"'], "", { error: "string too large" }],
];

const extract = [
  ["Order 1234 of 5678", "\\d+", "1234"],
  ["Order 1234", "Order (\\d+)", "1234"],
  ["Total: 1,234 won", "Total: ([\\d,]+) (won)", "1,234"],
  ["id=7;id=8", "(?:id=)(\\d);?$", "8"],
  ["id=7", "(?:id)=\\d", "id=7"],
  ["abc", "x", null],
  ["", "x", null],
  ["", "", ""],
  ["abc", "", ""],
  ["abc", "$", ""],
  // The first match counts, and at one place the one a pattern prefers, not the longest.
  ["xab", "a|ab", "a"],
  ["<b>x</b>", "<.+>", "<b>x</b>"],
  ["<b>x</b>", "<.+?>", "<b>"],
  ["<b>x</b>", "<(.+?)>", "b"],
  ["aaa", "a{2,3}?", "aa"],
  ["aaa", "a??", ""],
  ["aaab", "a*?b", "aaab"],
  ["foobarbaz", "(ba.)$", "baz"],
  // groups that took no part, are empty, or are repeated
  ["b", "(a)|b", null],
  ["b", "(a*)b", ""],
  ["b", "()b", ""],
  ["ab", "(?:(a)|b)*", null],
  ["ab", "(?:(a)|b)", "a"],
  ["abab", "(ab)*", "ab"],
  ["12-34", "((\\d)\\d)-", "12"],
  ["a(b)", "\\((.)\\)", "b"],
  ["ab", "(^)a", ""],
  ["a b", "(\\b)b", ""],
  ["x", "[(]|x", "x"],
  ["line1\nline2", "^.+$", null],
  ["line1\nline2", "^.+", "line1"],
  // half an emoji is no text
  ["😀", "^.", "\ufffd"],
  ["😀", "^(..)$", "😀"],
  ["가격: 1500원", "([0-9]+)원", "1500"],
  ["a", "(", { error: "invalid pattern: unterminated group" }],
  ["a", "(^)*", { error: "invalid pattern: nothing to repeat" }],
  ["a", "(?<n>a)", { error: "invalid pattern: lookaround and named groups are not supported" }],
  ["a", "(a+)+", { error: "pattern too complex" }],
  ["a", rep("a", 201), { error: "pattern too long" }],
  ["a", "(?:(?:a{100}){51})", { error: "invalid pattern: pattern too complex" }],
  // Fits without what the group has to remember, not with it.
  ["a", "(?:(a){100}){50}", { error: "invalid pattern: pattern too complex" }],
  // Only the first 10 000 characters are looked at.
  [[rep("a", 9_999), "b"], "b", "b"],
  [[rep("a", 10_000), "b"], "b", null],
  [rep("a", 20_000), "(?:a|a|a?)*b", null],
];

const windows = { active: ["notepad", "Shop - Order"], open: ["notepad", "notepad.exe", "chrome"] };
const other = [
  ['windowActive("notepad")', true],
  ['windowActive("  notepad ")', true],
  ['windowActive("chrome")', false],
  ['windowOpen("chrome")', true],
  ['windowOpen("Shop - Order")', false],
  ['windowActive("Shop" + " - Order") && !windowOpen("x")', true],
  ['windowActive("")', { error: "windowActive() needs the name of a program or a part of a window title" }],
  ['windowOpen("  ")', { error: "windowOpen() needs the name of a program or a part of a window title" }],
  ["windowOpen(null)", { error: "windowOpen() needs the name of a program or a part of a window title" }],
  ["windowActive()", { error: "windowActive() expects 1 argument(s)" }],
  ['windowOpen("a", "b")', { error: "windowOpen() expects 1 argument(s)" }],
  ["json()", { error: "json() expects 1-2 argument(s)" }],
  ['json("1", "", 1)', { error: "json() expects 1-2 argument(s)" }],
  ['extract("a")', { error: "extract() expects 2 argument(s)" }],
  ['json("[1,2]")', [1, 2]],
  ['json("[1,2]", null)', [1, 2]],
  ["json(5)", 5],
  ['str(json("9007199254740993"))', "9007199254740992"],
  ['str(json("-0"))', "0"],
  ["json(true)", true],
  ["json(null)", BAD],
  ["json([5])", 5],
  ['json(json("{\\"a\\":{\\"b\\":[7]}}", "a"), "b")[0] + 1', 8],
  ['extract(12345, "3.")', "34"],
  ['num(extract("Total 1500", "\\\\d+")) + 1', 1501],
  // Read 21 times, 1 MB of text is too much for one expression.
  [`${"json(big) + ".repeat(21)}1`, { error: "expression too expensive" }],
];

const text = (v) => (Array.isArray(v) ? v.map(text).join("") : typeof v === "object" ? v.$repeat[0].repeat(v.$repeat[1]) : v);
const big = [rep(" ", 999_999), "1"];
/** A long answer is compared by its length, or its depth: too much to write down. */
const shown = (want, value) => (want === 65 ? { depth: 65 } : want === 999_998 ? { len: 999_998 } : { value });
const depth = (v) => (Array.isArray(v) ? 1 + Math.max(0, ...v.map(depth)) : 0);

const cases = [
  ...json.map(([t, p, want]) => ({ expr: "json(t, p)", t, p, want })),
  ...extract.map(([t, p, want]) => ({ expr: "extract(t, p)", t, p, want })),
  ...other.map(([expr, want]) => ({ expr, want })),
].map(({ want, ...c }) => {
  const env = {
    vars: { t: text(c.t ?? ""), p: text(c.p ?? ""), big: text(big) },
    window: (q, active) => windows[active ? "active" : "open"].includes(q),
  };
  const expect = want?.error !== undefined ? want : shown(want, want);
  let got;
  try {
    const value = evalExpr(c.expr, env);
    got = expect.depth ? { depth: depth(value) } : expect.len ? { len: value.length } : { value };
  } catch (e) {
    got = { error: e.message };
  }
  if (JSON.stringify(got) !== JSON.stringify(expect)) throw new Error(`${JSON.stringify(c).slice(0, 300)}: want ${JSON.stringify(expect)}, got ${JSON.stringify(got)}`);
  return { ...c, expect };
});

mkdirSync(new URL("../fixtures/engine/", import.meta.url), { recursive: true });
writeFileSync(new URL("../fixtures/engine/functions.json", import.meta.url), JSON.stringify({ windows, big, cases }, null, 1) + "\n");
console.log(`wrote ${cases.length} function cases`);
