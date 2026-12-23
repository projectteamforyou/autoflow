import { FlowRun, SandboxBackend, createFlow, createVirtualClock, parseFlow, sanitizeForSharing, type Flow, type Step } from "@autoflow/core";
import { describe, expect, test } from "vitest";
import { TABLE_MAX_ROWS, columnNames, columnsOf, liveFileOf, formFillFlow, guessHeader, guessSeparator, parseTable, readTableFile, showTable, tableOf, tableProblem, tablesIn, withCsvFile, withPastedTable, needsLines, parseLines, showLines, withTable, withoutTableRows } from "./table";

type ForEach = Extract<Step, { type: "forEach" }>;
const loop = (body: Step[] = []): ForEach => ({ id: "l", type: "forEach", list: "range(3)", itemVar: "item", body });

describe("reading a table", () => {
  test("what a spreadsheet copies: tabs, quoted line breaks, commas inside cells", () => {
    expect(parseTable('이름\t주소\r\n김하나\t"서울\n강남"\r\n이둘\tSeoul, "KR"\r\n')).toEqual([["이름", "주소"], ["김하나", "서울\n강남"], ["이둘", 'Seoul, "KR"']]);
    expect(parseTable('5" pipe\t3\n"tall\t4')).toEqual([['5" pipe', "3"], ['"tall', "4"]]);
  });
  test("CSV: quotes, doubled quotes, semicolons, a byte order mark, empty lines, missing cells", () => {
    expect(parseTable('\ufeffname,note\n"Kim, Ann","said ""hi"""\n\nLee\n')).toEqual([["name", "note"], ["Kim, Ann", 'said "hi"'], ["Lee", ""]]);
    expect(parseTable("a;1,5\nb;2,5")).toEqual([["a", "1,5"], ["b", "2,5"]]);
    expect(parseTable("one\rtwo")).toEqual([["one"], ["two"]]);
    expect(parseTable("a,b,,\nc,d,,")).toEqual([["a", "b"], ["c", "d"]]);
    expect(parseTable("Seoul, Korea\nParis, France", "")).toEqual([["Seoul, Korea"], ["Paris, France"]]);
    expect(parseTable("")).toEqual([]);
    expect(parseTable('"never closed, b\nc,d')).toEqual([['"never closed', "b"], ["c", "d"]]);
  });
  test("the separator and the title row are recognised", () => {
    expect(["a\tb,c", "a,b", "a;b", "plain"].map(guessSeparator)).toEqual(["\t", ",", ";", ""]);
    expect(guessHeader([["Name", "Price"], ["Pen", "1200"], ["Ink", ""]])).toBe(true);
    expect(guessHeader([["Kim"], ["Lee"], ["Park"]])).toBe(false); // names only: the first is a name as well
    expect(guessHeader([["a@x.com"], ["b@x.com"]])).toBe(false);
    expect(guessHeader([["Name", "Price"]])).toBe(false);
  });
  test("files Excel saved in the code page of the country, and workbooks", () => {
    expect(readTableFile(new Uint8Array([0xb1, 0xe8, 0x2c, 0x31]), "ko")).toBe("김,1");
    expect(readTableFile(new TextEncoder().encode("김,1"), "ko")).toBe("김,1");
    expect(readTableFile(new Uint8Array([0xff, 0xfe, 0x41, 0, 0x09, 0]), "en")).toBe("A\t");
    expect(readTableFile(new Uint8Array([0x50, 0x4b, 3, 4, 0]), "en")).toBeNull();
  });
  test("limits are reported before anything is saved", () => {
    expect(tableProblem(Array.from({ length: TABLE_MAX_ROWS + 1 }, () => ["x"]))).toBe("rows");
    expect(tableProblem([Array.from({ length: 41 }, () => "x")])).toBe("columns");
    expect(tableProblem([["x".repeat(10_001)]])).toBe("size");
    expect(tableProblem(Array.from({ length: 300 }, () => ["가".repeat(1000)]))).toBe("size");
    expect(tableProblem([["ok"]])).toBeNull();
  });
  test("column names", () => {
    expect(columnNames(["Unit price", "이름", "Name", "name", "Name", "true", "2nd", "Prénom", "가격 USD"], new Set(["Name"]))).toEqual(["Unit_price", "col2", "Name_2", "name", "Name_3", "col6", "col7", "Prenom", "col9"]);
  });
});

describe("a table in a flow", () => {
  const rows = [["Ann, Kim", "a@x.com"], ['say "hi"\nbye', ""], ["{{x}}\ttab", "3"]];
  const columns = [{ name: "who", index: 0, title: "이름" }, { name: "mail", index: 1 }];

  test("runs once per row with the cells by name, and saves as a valid flow", async () => {
    const flow = parseFlow(JSON.parse(JSON.stringify(formFillFlow(createFlow({ name: "t" }), rows, columns))));
    expect(flow.ok).toBe(true);
    if (!flow.ok) return;
    const backend = new SandboxBackend();
    const r = await new FlowRun(flow.flow, backend, { skipCountdown: true, clock: createVirtualClock(0) }).start();
    expect(r.error).toBeUndefined();
    expect(backend.typed).toEqual(["Ann, Kim", "a@x.com", 'say "hi"\nbye', "", "{{x}} tab", "3"]);
    expect(backend.effects.filter((e) => e.action.type === "key").map((e) => (e.action as { key: string }).key)).toEqual(["Tab", "Enter", "Tab", "Enter", "Tab", "Enter"]);
  });
  test("a long table raises the run limit, never lowers it", () => {
    const many = Array.from({ length: 1000 }, (_, i) => [String(i)]);
    expect(formFillFlow(createFlow({ name: "t" }), many, [{ name: "n", index: 0 }]).limits.maxDurationMs).toBeGreaterThan(3_000_000);
    const base = createFlow({ name: "t", limits: { maxDurationMs: 7_200_000 } });
    expect(formFillFlow(base, rows, columns).limits.maxDurationMs).toBe(7_200_000);
  });
  test("changing the table keeps the variable and the user's own steps", () => {
    const own: Step = { id: "own", type: "type", text: "{{who}}", perCharDelayMs: 0 };
    const first = withTable([{ name: "rows", type: "string", initial: "mine" }, { name: "row", type: "number" }], loop([own]), rows, columns);
    expect(first.step).toMatchObject({ list: "rows2", itemVar: "item" });
    // Only an empty loop whose name is taken gets another one: steps inside use the item by its name.
    expect(withTable([{ name: "item", type: "string" }], loop(), rows, columns).step.itemVar).toBe("row");
    expect(withTable([{ name: "item", type: "string" }], loop([own]), rows, columns).step.itemVar).toBe("item");
    expect(columnsOf(first.step)).toEqual(columns);
    const again = withTable(first.variables, first.step, [["Zoe", "z", "9"]], [{ name: "who", index: 0 }, { name: "age", index: 2 }]);
    expect(again.variables.map((v) => v.name)).toEqual(["rows", "row", "rows2"]);
    expect(tableOf(again.variables, again.step)?.rows).toEqual([["Zoe", "z", "9"]]);
    expect(columnsOf(again.step)).toEqual([{ name: "who", index: 0 }, { name: "age", index: 2 }]);
    expect(again.step.body.at(-1)).toEqual(own);
  });
  test("one column works too, and is recognised when it is changed", () => {
    const one = withTable([], loop(), [["Seoul, KR"], ["Paris"]], [{ name: "city", index: 0 }]);
    expect(tableOf(one.variables, one.step)?.rows).toEqual([["Seoul, KR"], ["Paris"]]);
    // Its comma would split the item in the variables' "a, b, c" field, so that one does not offer to edit it.
    expect(tablesIn({ variables: one.variables, steps: [one.step] })).toEqual([{ name: "rows", rows: 2 }]);
    expect(needsLines({ name: "l", type: "list", initial: ["a", "b"] })).toBe(false);
    expect(tableOf([{ name: "l", type: "list", initial: ["a"] }], { ...loop(), list: "l" })).toBeNull();
  });
  test("what is shown for editing reads back the same", () => {
    const cells = [["a", 'x "q"', "line\nbreak"], ["", "5\"", "z"]];
    expect(parseTable(showTable(cells))).toEqual(cells);
    for (const first of ["", "이름\n(한글)", 'a "b" c']) expect(parseTable(showTable([[first, "3"], ["Pen", "4"]]))).toEqual([[first, "3"], ["Pen", "4"]]);
  });
  test("an empty corner or a line break in the first cell does not hide the tabs", () => {
    expect(parseTable("\tPrice\nPen\t3")).toEqual([["", "Price"], ["Pen", "3"]]);
    expect(parseTable('"이름\n(한글)"\t전화\r\n김\t010')).toEqual([["이름\n(한글)", "전화"], ["김", "010"]]);
  });
  test("the largest table fits its own run limits", () => {
    const six = Array.from({ length: 6 }, (_, i) => ({ name: `c${i}`, index: i }));
    const { limits } = formFillFlow(createFlow({ name: "t" }), Array.from({ length: 10_000 }, () => ["1", "2", "3", "4", "5", "6"]), six);
    expect(limits.maxActions).toBeGreaterThan(10_000 * 12);
  });
  test("the rows can be left out of what is shared, and the loop still knows its columns", () => {
    const flow = formFillFlow(createFlow({ name: "t" }), rows, columns);
    const shared = sanitizeForSharing(withoutTableRows(flow));
    expect(JSON.stringify(shared)).not.toContain("a@x.com");
    const step = shared.steps[0] as ForEach;
    expect(tableOf(shared.variables, step)).toMatchObject({ rows: [] });
    expect(columnsOf(step)).toEqual(columns);
    expect(tablesIn(shared)).toEqual([]);
  });
  test("a plain list with commas is edited one item per line", () => {
    const items = ["Seoul, KR", "two\nlines", "back\\slash \\n"];
    expect(needsLines({ name: "l", type: "list", initial: items })).toBe(true);
    expect(parseLines(showLines(items))).toEqual(items);
  });
  test("a CSV file read at every run: the rows are not kept, and the file can be changed", async () => {
    const base = createFlow({ name: "t" });
    const made = formFillFlow(base, rows, columns);
    const live = withCsvFile({ ...made, variables: [] }, made.steps[0]!.id, { path: "C:\\a.csv", skip: 1 }, rows.length, columns);
    expect(JSON.stringify(live)).not.toContain("a@x.com");
    expect(live.steps.map((s) => s.type)).toEqual(["file", "forEach"]);
    const parsed = parseFlow(JSON.parse(JSON.stringify(live)));
    expect(parsed.ok).toBe(true);
    const backend = new SandboxBackend({ platform: "windows" });
    await backend.perform({ type: "file", op: "write", path: "C:\\a.csv", content: "who,mail\r\nZoe,z@x.com\r\n\"Kim, B\",\r\n" } as never, new AbortController().signal);
    const r = await new FlowRun(live, backend, { skipCountdown: true, clock: createVirtualClock(0), confirmRisk: async () => true }).start();
    expect(r.error).toBeUndefined();
    expect(backend.typed).toEqual(["Zoe", "z@x.com", "Kim, B", ""]);
    const step = live.steps[1] as ForEach;
    expect(liveFileOf(live.steps, step)).toEqual({ path: "C:\\a.csv", skip: 1 });
    expect(columnsOf(step)).toEqual(columns);
    const again = withCsvFile(live, step.id, { path: "D:\\b.csv", skip: 0 }, 1, [{ name: "who", index: 1 }]);
    expect(again.steps).toHaveLength(2);
    expect(liveFileOf(again.steps, again.steps[1] as ForEach)).toEqual({ path: "D:\\b.csv", skip: 0 });
    expect(columnsOf(again.steps[1] as ForEach)).toEqual([{ name: "who", index: 1 }]);
    // Back to pasted rows: the file is not read any more.
    const pasted = withPastedTable(again, step.id, rows, columns);
    expect(pasted.steps.map((x) => x.type)).toEqual(["forEach"]);
    expect(columnsOf(pasted.steps[0] as ForEach)).toEqual(columns);
    expect(pasted.variables).toHaveLength(1);
    // And to the file again: the rows are gone from the flow, so none of them can be shared by accident.
    const back = withCsvFile(pasted, step.id, { path: "C:\\a.csv", skip: 1, sep: "" }, rows.length, columns);
    expect(back.variables).toEqual([]);
    expect(JSON.stringify(back)).not.toContain("a@x.com");
    expect(liveFileOf(back.steps, back.steps[1] as ForEach)).toEqual({ path: "C:\\a.csv", skip: 1, sep: "" });
    // A list somebody else still needs stays, and is still asked about when the flow is shared.
    const used = withCsvFile({ ...pasted, steps: [...pasted.steps, { id: "n", type: "setVar", name: "n", value: `len(${pasted.variables[0]!.name})` }] }, step.id, { path: "C:\\a.csv", skip: 1 }, rows.length, columns);
    expect(tablesIn(used)).toEqual([{ name: pasted.variables[0]!.name, rows: rows.length }]);
  });
});

test("two loops over files, or a copy of one, never change each other's file", () => {
  const cols = [{ name: "who", index: 0 }];
  const flow: Flow = { ...createFlow({ name: "t" }), steps: [{ ...loop(), id: "a" }, { ...loop(), id: "b" }] };
  const files = (f: Flow) => f.steps.flatMap((s) => (s.type === "forEach" ? [liveFileOf(f.steps, s)?.path] : []));
  let f = withCsvFile(flow, "a", { path: "A", skip: 0 }, 1, cols);
  f = withCsvFile(f, "b", { path: "B", skip: 0 }, 1, cols);
  expect(files(f)).toEqual(["A", "B"]);
  f = withCsvFile(f, "a", { path: "A2", skip: 0 }, 1, cols);
  expect(files(f)).toEqual(["A2", "B"]);
  expect(f.steps).toHaveLength(4);
  // A copy of loop b goes over the same text until it gets a file of its own.
  f = { ...f, steps: [...f.steps, { ...f.steps[3]!, id: "c" } as Step] };
  expect(files(f)).toEqual(["A2", "B", "B"]);
  f = withCsvFile(f, "c", { path: "C", skip: 0 }, 1, cols);
  expect(files(f)).toEqual(["A2", "B", "C"]);
  f = withPastedTable(f, "b", [["Kim"]], cols);
  expect(files(f)).toEqual(["A2", undefined, "C"]);
  expect(f.steps.map((s) => (s.type === "file" ? s.path : s.id))).toEqual(["A2", "a", "b", "C", "c"]);
});
