/**
 * The first sheet of an Excel workbook (.xlsx) as rows of cells. People keep their lists in .xlsx files, and "save it as
 * CSV first" is where they give up. Only what a list needs: shared and inline text, numbers, dates and yes/no; formulas
 * by the result Excel stored. An .xlsx is a zip of XML files; both are read here with what the browser has.
 */

/** Unpacked size of one part of the file: a small zip can unpack to gigabytes. */
const MAX_PART = 60 * 1024 * 1024;

export class WorkbookError extends Error {}

const u16 = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u32 = (b: Uint8Array, i: number) => (u16(b, i) | (u16(b, i + 2) << 16)) >>> 0;

/** Names and places of the files in a zip, from the directory at its end. */
function zipEntries(b: Uint8Array): Map<string, { method: number; at: number; size: number }> {
  let end = b.length - 22;
  while (end >= 0 && end > b.length - 65_558 && u32(b, end) !== 0x06054b50) end--;
  if (end < 0 || u32(b, end) !== 0x06054b50) throw new WorkbookError("not a zip");
  const out = new Map<string, { method: number; at: number; size: number }>();
  let p = u32(b, end + 16);
  for (let n = u16(b, end + 10); n > 0 && p + 46 <= b.length && u32(b, p) === 0x02014b50; n--) {
    const [nameLen, extra, comment, header] = [u16(b, p + 28), u16(b, p + 30), u16(b, p + 32), u32(b, p + 42)];
    const name = new TextDecoder().decode(b.subarray(p + 46, p + 46 + nameLen)).replace(/\\/g, "/").replace(/^\//, "");
    if (header + 30 <= b.length) out.set(name.toLowerCase(), { method: u16(b, p + 10), at: header + 30 + u16(b, header + 26) + u16(b, header + 28), size: u32(b, p + 20) });
    p += 46 + nameLen + extra + comment;
  }
  return out;
}

async function unpack(b: Uint8Array, e: { method: number; at: number; size: number }): Promise<Uint8Array> {
  const data = b.subarray(e.at, e.at + e.size);
  if (e.method === 0) return data;
  if (e.method !== 8 || typeof DecompressionStream === "undefined") throw new WorkbookError("cannot unpack");
  const stream = new DecompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  // Damaged data fails the reads below; the same failure here must not surface as an unhandled one.
  void writer.write(data as BufferSource).catch(() => undefined);
  void writer.close().catch(() => undefined);
  const reader = stream.readable.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_PART) {
      void reader.cancel().catch(() => undefined);
      throw new WorkbookError("too big");
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const x of parts) {
    out.set(x, at);
    at += x.length;
  }
  return out;
}

/** Descendants by name whatever the namespace prefix ("x:row" as some programs write it). */
const all = (n: Document | Element, name: string) => [...n.getElementsByTagNameNS("*", name)];
/** Text of a cell or shared string: its runs, without the reading aids Japanese files carry (rPh). */
const textOf = (n: Element) => all(n, "t").filter((x) => (x.parentNode as Element | null)?.localName !== "rPh").map((x) => x.textContent ?? "").join("");

/** "BC12" → 54 (from 0). */
function columnOf(ref: string): number {
  let n = 0;
  for (const c of ref) {
    const k = c.toUpperCase().charCodeAt(0) - 64;
    if (k < 1 || k > 26) break;
    n = n * 26 + k;
  }
  return n - 1;
}

type Shown = "number" | "date" | "time" | "datetime";
/** What a number format makes of a number: Excel stores dates as days since 1900. */
export function formatKind(id: number, code: string | undefined): Shown {
  if (code === undefined) return (id >= 14 && id <= 17) || (id >= 27 && id <= 31) || id === 36 || (id >= 50 && id <= 54) || id === 57 || id === 58 ? "date" : id === 22 ? "datetime" : (id >= 18 && id <= 21) || (id >= 32 && id <= 35) || (id >= 45 && id <= 47) || id === 55 || id === 56 ? "time" : "number";
  // Quoted words, escaped characters, colours and languages are no format letters. Elapsed hours [h] are.
  const letters = code.split(";")[0]!.replace(/"[^"]*"|\\.|_.|\*./g, "").replace(/\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, "").replace(/general|am\/pm|a\/p|e[+-]/gi, "").toLowerCase();
  const time = /[hs]/.test(letters);
  const date = /[ydeg]/.test(letters) || (!time && /m/.test(letters));
  return date && time ? "datetime" : date ? "date" : time ? "time" : "number";
}

const two = (n: number) => String(n).padStart(2, "0");
export function showNumber(raw: string, kind: Shown, from1904 = false): string {
  const v = Number(raw);
  if (kind === "number" || !Number.isFinite(v) || v < 0 || v > 2_958_466) return Number.isFinite(v) && raw.trim() ? String(+v.toPrecision(15)) : raw;
  const seconds = Math.round(v * 86_400);
  const s = seconds % 86_400;
  const time = `${two(Math.floor(s / 3600))}:${two(Math.floor(s / 60) % 60)}${s % 60 ? `:${two(s % 60)}` : ""}`;
  if (kind === "time" && v < 1) return time;
  // Excel believes in 29 February 1900: days before it are one off.
  const days = Math.floor(seconds / 86_400) + (from1904 ? 1462 : 0);
  const d = new Date(Date.UTC(1899, 11, 30) + (days < 61 && !from1904 ? days + 1 : days) * 86_400_000);
  const date = `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`;
  return kind === "date" ? date : `${date} ${time}`;
}

/** What a format shows besides its digits: `"No. "000`, `\\-`. */
const FORMAT_PART = /"([^"]*)"|\\(.)|([_*]).|([0#?])|(.)/g;

/**
 * Numbers whose format is part of what they say: phone numbers and codes with their zeros and dashes (000-0000-0000),
 * percentages, hours beyond a day ([h]:mm). Null for every other number: 1200 stays 1200 whatever its currency.
 */
export function showFormatted(raw: string, code: string): string | null {
  const v = Number(raw);
  if (!Number.isFinite(v) || !raw.trim()) return null;
  const minus = v < 0 ? "-" : "";
  // One text for each of positive; negative; zero, or for a condition such as [<=9999999].
  const parts = code.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  const fits = (p: string) => {
    const m = /\[(<=|>=|<>|<|>|=)(-?[\d.]+)\]/.exec(p);
    if (!m) return null;
    const n = Number(m[2]);
    return m[1] === "<=" ? v <= n : m[1] === ">=" ? v >= n : m[1] === "<" ? v < n : m[1] === ">" ? v > n : m[1] === "=" ? v === n : v !== n;
  };
  const part = (parts.some((p) => fits(p) !== null) ? parts.find((p) => fits(p) !== false) : parts[0]) ?? "";
  const elapsed = /\[(h+|m+|s+)\]/i.exec(part);
  if (elapsed) {
    const total = Math.round(Math.abs(v) * 86_400);
    const unit = elapsed[1]![0]!.toLowerCase();
    const rest = unit === "h" ? [Math.floor(total / 60) % 60, ...(/s/i.test(part) ? [total % 60] : [])] : unit === "m" ? [total % 60] : [];
    const head = Math.floor(total / (unit === "h" ? 3600 : unit === "m" ? 60 : 1));
    return minus + [String(head).padStart(elapsed[1]!.length, "0"), ...rest.map(two)].join(":");
  }
  const shown = part.replace(/\[[^\]]*\]/g, "");
  const letters = shown.replace(/"[^"]*"|\\.|[_*]./g, "");
  if (letters.includes("%")) {
    const digits = /\.([0#?]+)/.exec(letters)?.[1] ?? "";
    let text = Number((Math.abs(v) * 100).toPrecision(15)).toFixed(Math.min(20, digits.length));
    for (let i = digits.length - 1; i >= 0 && digits[i] !== "0" && text.endsWith("0"); i--) text = text.slice(0, -1);
    return `${minus}${text.replace(/\.$/, "")}%`;
  }
  // Only whole numbers in a pattern: a fraction, thousands or an exponent is an amount.
  if (/[.,\/a-df-z]|e[+-]/i.test(letters)) return null;
  const tokens = [...shown.matchAll(FORMAT_PART)].map((m) => (m[4] ? { digit: m[4] } : { text: m[1] ?? m[2] ?? (m[3] ? "" : m[5]!) }));
  const places = tokens.flatMap((x, i) => ("digit" in x ? [i] : []));
  const between = tokens.slice(places[0] ?? 0, places.at(-1)).some((x) => "text" in x && x.text);
  if (places.length < 2 || (!between && tokens.filter((x) => "digit" in x && x.digit === "0").length < 2)) return null;
  const digits = String(Math.round(Math.abs(v)));
  if (/e/.test(digits)) return null;
  const out = tokens.map((x) => ("text" in x ? x.text! : ""));
  places.reverse().forEach((at, k) => {
    const d = digits[digits.length - 1 - k];
    out[at] = k === places.length - 1 && digits.length > places.length ? digits.slice(0, digits.length - k) : d ?? ((tokens[at] as { digit: string }).digit === "0" ? "0" : "");
  });
  return minus + out.join("");
}

/** Formats that come without a text of their own, where the text matters. */
const BUILT_IN: Record<number, string> = { 9: "0%", 10: "0.00%", 46: "[h]:mm:ss" };

/** Rows of the first visible sheet. Throws {@link WorkbookError} for anything that is not a readable .xlsx. */
export async function readWorkbook(bytes: Uint8Array): Promise<string[][]> {
  const zip = zipEntries(bytes);
  const xml = async (path: string): Promise<Document | null> => {
    const e = zip.get(path.toLowerCase());
    if (!e) return null;
    const doc = new DOMParser().parseFromString(new TextDecoder().decode(await unpack(bytes, e)), "application/xml");
    if (doc.getElementsByTagName("parsererror").length) throw new WorkbookError("damaged");
    return doc;
  };
  const book = await xml("xl/workbook.xml");
  if (!book) throw new WorkbookError("no workbook");
  const sheets = all(book, "sheet");
  const sheet = sheets.find((s) => !/hidden/i.test(s.getAttribute("state") ?? "")) ?? sheets[0];
  const rid = sheet && [...sheet.attributes].find((a) => a.localName === "id" && a.name !== "sheetId")?.value;
  const rel = all((await xml("xl/_rels/workbook.xml.rels")) ?? book, "Relationship").find((r) => r.getAttribute("Id") === rid);
  const target = rel?.getAttribute("Target") ?? "worksheets/sheet1.xml";
  const doc = await xml(target.startsWith("/") ? target.slice(1) : `xl/${target}`);
  if (!doc) throw new WorkbookError("no sheet");
  const strings = all((await xml("xl/sharedStrings.xml")) ?? new DOMParser().parseFromString("<x/>", "application/xml"), "si").map(textOf);
  const styles = await xml("xl/styles.xml");
  const codes = new Map(styles ? all(styles, "numFmt").map((f) => [Number(f.getAttribute("numFmtId")), f.getAttribute("formatCode") ?? ""]) : []);
  const xfs = styles ? all(styles, "cellXfs").flatMap((x) => all(x, "xf")) : [];
  const kinds = xfs.map((x) => {
    const id = Number(x.getAttribute("numFmtId") ?? 0);
    const kind = formatKind(id, codes.get(id));
    const code = codes.get(id) ?? BUILT_IN[id];
    return { kind, code: code !== undefined && (kind === "number" || /\[(h+|m+|s+)\]/i.test(code)) ? code : undefined };
  });
  const from1904 = /^(1|true)$/.test(all(book, "workbookPr")[0]?.getAttribute("date1904") ?? "");
  const number = (v: string, f?: { kind: Shown; code?: string }) => (f?.code !== undefined ? showFormatted(v, f.code) : null) ?? showNumber(v, f?.kind ?? "number", from1904);
  const rows: string[][] = [];
  for (const r of all(doc, "row")) {
    const row: string[] = [];
    for (const c of all(r, "c")) {
      const ref = c.getAttribute("r");
      const at = ref ? columnOf(ref) : row.length;
      if (at < 0 || at > 16_383) continue;
      const type = c.getAttribute("t") ?? "n";
      const v = all(c, "v")[0]?.textContent ?? "";
      const value = type === "s" ? (strings[Number(v)] ?? "") : type === "inlineStr" ? textOf(c) : type === "b" ? (v === "1" ? "TRUE" : "FALSE") : type === "n" ? (v === "" ? "" : number(v, kinds[Number(c.getAttribute("s") ?? -1)])) : v;
      while (row.length < at) row.push("");
      row[at] = value.trim();
    }
    if (row.some(Boolean)) rows.push(row);
  }
  const width = rows.reduce((n, r) => Math.max(n, r.reduce((k, c, i) => (c ? i + 1 : k), 0)), 0);
  return rows.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? ""));
}
