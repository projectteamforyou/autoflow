// Writes fixtures/engine/expressions.json: expression-level conformance cases with the value (or the
// exact error message) the TypeScript evaluator produces. The Rust (crates/engine/tests/expr.rs) and
// Kotlin (engine ExprTest) evaluators replay every case: regular-expression dialect (`.`, `\s`, `\w`
// inside classes, Annex B braces, `[]`/`[^]`, `\0`, `$`), number formatting and rounding, string→number
// coercion, date/time out of range, the string / list budgets, equality cost and indexing.
//
// `vars` values may be `{ "$repeat": [text, count] }` so a 350 000-character string is not stored in git.
import { mkdirSync, writeFileSync } from "node:fs";
import { evalExpr, mulberry32 } from "../dist/index.js";

const rnd = mulberry32(140);
const odd = Array.from({ length: 160 }, () => Array.from({ length: 4 + Math.floor(rnd() * 22) }, () => '"",,;\t\r\n ab'[Math.floor(rnd() * 11)]).join(""));

const vars = {
  odd,
  cr: "a\rb",
  nbsp: "a b",
  nel: "a\u0085b",
  nl: "\n",
  nul: "a\u0000b",
  abcnl: "abc\n",
  sheet: "\ufeffname,note\r\n\"Kim, Ann\",\"said \"\"hi\"\"\r\nbye\"\r\n\r\nLee\r\n",
  first: "\"이름\n(한글)\"\t전화\n김\t010",
  many: { $repeat: ["a,b,c\n", 40_000] },
  jagged: { $repeat: [",", 20_000] },
  short: { $repeat: ["\na", 20_000] },
  tooMany: { $repeat: ["a\n", 100_001] },
  tab: "a\tb",
  big: { $repeat: ["x", 350_000] },
  l: [{ $repeat: ["x", 350_000] }, { $repeat: ["x", 350_000] }, { $repeat: ["x", 350_000] }],
};
const expand = (v) => (Array.isArray(v) ? v.map(expand) : v && typeof v === "object" && "$repeat" in v ? v.$repeat[0].repeat(v.$repeat[1]) : v);

const exprs = [
  // regular expressions — ECMAScript dialect
  `matches("user.name@ex-ample.com", "^[\\\\w.-]+@[\\\\w-.]+$")`,
  `matches("a-b", "[a-\\\\d]+")`,
  `matches(cr, "^a.b$")`,
  `matches(nbsp, "a\\\\sb")`,
  `matches(nel, "a\\\\sb")`,
  `matches(tab, "a\\\\sb")`,
  `matches("a{", "a{")`,
  `matches("aa", "a{2}")`,
  `matches("a{,2}", "a{,2}")`,
  `matches("x", "[]")`,
  `matches(nl, "[^]")`,
  `matches(nul, "a\\\\0b")`,
  `matches(abcnl, "abc$")`,
  `matches("xB", "\\\\A")`,
  `matches("ABC", "(?i)abc")`,
  `matches("aaa", "a*+a")`,
  `matches("x", "\\\\p{L}")`,
  `matches("order-123", "^order-\\\\d+$")`,
  `matches("naïve", "^\\\\w+$")`,
  // arithmetic guards and JavaScript semantics
  `1e400 / 1e400`,
  `1e308 / 0.1`,
  // number literals that overflow to Infinity are refused like overflowing results
  `1e400`,
  `-1e400`,
  `1 < 1e400`,
  `1.7976931348623157e308`,
  `num("1e400")`,
  `7 % -3`,
  `-7 % 3`,
  `"5" * "2"`,
  `round(0.49999999999999994)`,
  `round(-2.5)`,
  `round(2.5)`,
  `round(4503599627370497)`,
  `num("0x-1")`,
  `num("0x10")`,
  `num(" 12 ")`,
  `str(1e21)`,
  `str(0.1+0.2)`,
  `str(-0)`,
  `date(1e300)`,
  `time(8.65e15)`,
  // string / list budgets
  `str(l)`,
  `join(l, "")`,
  `l + ""`,
  `len(l)`,
  `len(big)`,
  // equality cost, indexing, comparison
  `range(50000) == range(50000)`,
  `contains(range(30000), 29999)`,
  `range(9000) == range(9000)`,
  `[1,2,3][-1]`,
  `"héllo"[1]`,
  `substr("hello", -3)`,
  `"a" < "b"`,
  `[1] == [1]`,
  `true == "true"`,
  `null == 0`,
  `[5,6][1.9]`,
  // refused patterns: the same words in every engine, and never a silently different match
  `matches("a", "(")`,
  `matches("a", "[")`,
  `matches("a", "a**")`,
  `matches("a&&b", "^[a&&b]+$")`,
  `matches("a", "a{99999}")`,
  // Counts multiply per level; an empty body must not make compiling take for ever.
  `matches("a", "${"(".repeat(20)}()${"{100})".repeat(20)}{100}")`,
  `matches("aa", "^(a(){100}){2}$")`,
  `matches("a", "a{1,99999}")`,
  `matches("a٣", "\\d")`,
  `matches("٣", "\\d")`,
  `matches("aaaaaaaaaaaaaaaaaaaaaaaaaaaa!", "^(a|a)*$")`,
  // a nested list counts once towards the text budget
  `len(str([[[big]]]))`,
  // unary minus is guarded like every other operator
  `-"Infinity"`,
  `-num("5")`,
  `round(1.255, 1.9)`,
  `round(1234.5, -1.5)`,
  `1 😀`,
  // shortest number text (some runtimes print one digit too many)
  `str(5e-324)`,
  `str(5.684341886080802e-14)`,
  `str(2.2250738585072014e-308)`,
  `str(1e23)`,
  `str(9007199254740993)`,
  `str(0.18438315019011497)`,
  // only ASCII digits are numbers
  `num("１２")`,
  `num("0x１")`,
  `num("0b２")`,
  // "" splits into characters, never into the halves of an emoji
  `split("a👍b", "")`,
  `len(split("👍👍", ""))`,
  `join(split("a👍", ""), "")`,
  `replace("a👍", "", "-")`,
  // csv(): what spreadsheets copy and save
  `csv(sheet)`,
  `csv(sheet, 1)`,
  `csv(sheet, 99)`,
  `csv(sheet, -3)`,
  `split(csv(sheet, 1.9)[0], "\\t")[1]`,
  `csv("a;1,5\nb;2,5")`,
  `csv("one\rtwo\r\n\r\nthree")`,
  `csv("")`,
  `csv("  ")`,
  `csv('5" pipe\\t3\\n"tall\\t4')`,
  `csv("\tPrice\nPen\t3")`,
  `csv(first)`,
  `csv('a,b,,\\nc,"d"  ,,')`,
  `csv('"open, b\\nc,d')`,
  `csv('a,"x"y,b')`,
  `csv("a,b", 0, ";")`,
  `csv("Seoul, Gangnam 1\nBusan", 0, "")`,
  `csv('"Seoul, Gangnam 1"\nBusan', 0, "")`,
  `csv("a\tb;c", 0, ";")`,
  `csv("a\tb;c", 0, "\t")`,
  `csv("a,b", 1, 2)`,
  `csv("a,b", 1, ",", 3)`,
  `csv("a,b", "x")`,
  `len(csv(big))`,
  `csv("😀,한글 \u00a0,x")`,
  `len(csv(many))`,
  `csv(tooMany)`,
  // one long line above many short ones: not filled up to 400 million cells
  `csv(jagged + "x" + short)`,
  `csv('"  " "x",2')`,
  // Any mix of quotes, separators and line breaks is read the same way everywhere.
  ...odd.map((_, i) => `csv(odd[${i}])`),
];

const env = { vars: Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, expand(v)])), now: () => Date.UTC(2026, 0, 1), random: () => 0.5 };
const cases = exprs.map((expr) => {
  try {
    return { expr, expect: { value: evalExpr(expr, env) } };
  } catch (e) {
    return { expr, expect: { error: e.message } };
  }
});

mkdirSync(new URL("../fixtures/engine/", import.meta.url), { recursive: true });
writeFileSync(new URL("../fixtures/engine/expressions.json", import.meta.url), JSON.stringify({ vars, cases }, null, 2) + "\n");
console.log(`wrote ${cases.length} expression cases`);
