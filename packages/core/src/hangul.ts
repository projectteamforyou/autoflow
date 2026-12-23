/**
 * Korean typing recorded as key presses (Windows sees the keys before the input method does: 한글 arrives as
 * "gksrmf"). Builds the syllables the standard two-set (dubeolsik) keyboard builds from them.
 */
const KEYS: Record<string, string> = {
  r: "ㄱ", R: "ㄲ", s: "ㄴ", e: "ㄷ", E: "ㄸ", f: "ㄹ", a: "ㅁ", q: "ㅂ", Q: "ㅃ", t: "ㅅ", T: "ㅆ", d: "ㅇ", w: "ㅈ", W: "ㅉ", c: "ㅊ", z: "ㅋ", x: "ㅌ", v: "ㅍ", g: "ㅎ",
  k: "ㅏ", o: "ㅐ", i: "ㅑ", O: "ㅒ", j: "ㅓ", p: "ㅔ", u: "ㅕ", P: "ㅖ", h: "ㅗ", y: "ㅛ", n: "ㅜ", b: "ㅠ", m: "ㅡ", l: "ㅣ",
};
const LEAD = [..."ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ"];
const VOWEL = [..."ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ"];
const TAIL = ["", ..."ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ"];
const PAIRS: Record<string, string> = {
  ㅗㅏ: "ㅘ", ㅗㅐ: "ㅙ", ㅗㅣ: "ㅚ", ㅜㅓ: "ㅝ", ㅜㅔ: "ㅞ", ㅜㅣ: "ㅟ", ㅡㅣ: "ㅢ",
  ㄱㅅ: "ㄳ", ㄴㅈ: "ㄵ", ㄴㅎ: "ㄶ", ㄹㄱ: "ㄺ", ㄹㅁ: "ㄻ", ㄹㅂ: "ㄼ", ㄹㅅ: "ㄽ", ㄹㅌ: "ㄾ", ㄹㅍ: "ㄿ", ㄹㅎ: "ㅀ", ㅂㅅ: "ㅄ",
};

/** The jamo of one syllable being typed, each a key press. */
interface Syllable {
  lead: string;
  vowel: string[];
  tail: string[];
}
const empty = (): Syllable => ({ lead: "", vowel: [], tail: [] });
const join = (parts: string[]) => (parts.length === 2 ? PAIRS[parts[0]! + parts[1]!]! : (parts[0] ?? ""));

function render({ lead, vowel, tail }: Syllable): string {
  if (!lead || !vowel.length) return lead + join(vowel);
  return String.fromCharCode(0xac00 + (LEAD.indexOf(lead) * 21 + VOWEL.indexOf(join(vowel))) * 28 + TAIL.indexOf(join(tail)));
}

export class HangulComposer {
  private done = "";
  private cur = empty();

  get isEmpty(): boolean {
    return !this.done && !this.cur.lead && !this.cur.vowel.length;
  }

  private commit(next = empty()): void {
    this.done += render(this.cur);
    this.cur = next;
  }

  /** One key: the letter on the key cap, with or without Shift. False when it is not a Hangul key. */
  key(letter: string, shift: boolean): boolean {
    const low = letter.toLowerCase();
    const jamo = (shift && KEYS[low.toUpperCase()]) || KEYS[low];
    if (!jamo) return false;
    const c = this.cur;
    if (VOWEL.includes(jamo)) {
      if (c.tail.length) {
        // The last consonant belongs to the new syllable: 한ㅏ is 하나.
        const lead = c.tail.pop()!;
        this.commit({ lead, vowel: [jamo], tail: [] });
      } else if (!c.vowel.length) c.vowel = [jamo];
      else if (c.vowel.length === 1 && PAIRS[c.vowel[0]! + jamo]) c.vowel.push(jamo);
      else this.commit({ lead: "", vowel: [jamo], tail: [] });
    } else if (c.lead && c.vowel.length && ((!c.tail.length && TAIL.includes(jamo)) || (c.tail.length === 1 && PAIRS[c.tail[0]! + jamo]))) c.tail.push(jamo);
    else if (!c.lead && !c.vowel.length) c.lead = jamo;
    else this.commit({ lead: jamo, vowel: [], tail: [] });
    return true;
  }

  /** Backspace: takes back one key of the syllable being typed, else the whole character before it. */
  back(): void {
    const c = this.cur;
    if (c.tail.length) c.tail.pop();
    else if (c.vowel.length) c.vowel.pop();
    else if (c.lead) c.lead = "";
    else this.done = [...this.done].slice(0, -1).join("");
  }

  /** The text typed so far; starts over. */
  take(): string {
    const text = this.done + render(this.cur);
    this.done = "";
    this.cur = empty();
    return text;
  }
}
