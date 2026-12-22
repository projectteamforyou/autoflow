//! Linear-time regular expressions for the `matches()` expression function — a port of
//! `packages/core/src/safe-regex.ts` (`SafeRegex.kt` on Android).
//!
//! Patterns come from shared flows, so they are untrusted input: a pattern is compiled into a
//! Thompson NFA and simulated with a Pike VM, so matching costs O(pattern × subject) in the worst
//! case. This engine used to translate patterns to the `regex` crate instead; the two dialects
//! accept different patterns (`[a&&b]`, `[[]`, large counts…), work on characters instead of UTF-16
//! units and word their errors differently, so the same flow could take another branch on Windows.
//!
//! Dialect: literals and escapes (`\. \\ \n \t \r \f \v \0`, `\xHH`, `\uHHHH`), classes
//! `\d \D \w \W \s \S` (ASCII `\d \w`, ECMAScript white space), `.`, sets with ranges / negation /
//! class escapes, groups `( )` and `(?: )`, alternation, quantifiers `* + ? {n} {n,} {n,m}` (a lazy
//! suffix is accepted), anchors `^ $` and `\b \B`. Back-references, lookaround, named groups, inline
//! flags and `\p{…}` are refused. Matching is an unanchored search over UTF-16 units, exactly like
//! `RegExp.prototype.test`.

/// Pattern source limit in UTF-16 units (also enforced by the expression function).
pub const MAX_PATTERN: usize = 200;
/// Upper bound for `{n,m}` counts.
const MAX_REPEAT: u32 = 100;
/// Upper bound on compiled program size (after expanding counted repetitions).
const MAX_PROGRAM: usize = 5000;

type Res<T> = Result<T, String>;

/// Character classes with an escape of their own.
#[derive(Debug, Clone, Copy)]
enum Class {
    Digit,
    Word,
    Space,
    LineTerminator,
}

impl Class {
    fn has(self, c: u16) -> bool {
        match self {
            Class::Digit => (48..=57).contains(&c),
            Class::Word => matches!(c, 48..=57 | 65..=90 | 97..=122 | 95),
            // ECMAScript WhiteSpace + LineTerminator.
            Class::Space => {
                matches!(c, 9..=13 | 32 | 0xa0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
            }
            Class::LineTerminator => matches!(c, 10 | 13 | 0x2028 | 0x2029),
        }
    }
}

/// One member of a set: a range of units, or a class escape (`negate` for `\D \W \S`).
#[derive(Debug, Clone, Copy)]
enum Item {
    Range(u16, u16),
    Class { class: Class, negate: bool },
}

impl Item {
    fn has(self, c: u16) -> bool {
        match self {
            Item::Range(lo, hi) => (lo..=hi).contains(&c),
            Item::Class { class, negate } => class.has(c) != negate,
        }
    }
}

/// Which units one character position accepts.
#[derive(Debug, Clone)]
enum Pred {
    One(Item),
    Set { items: Vec<Item>, negate: bool },
}

impl Pred {
    fn has(&self, c: u16) -> bool {
        match self {
            Pred::One(i) => i.has(c),
            Pred::Set { items, negate } => items.iter().any(|i| i.has(c)) != *negate,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Assert {
    Bol,
    Eol,
    WordB,
    NotWordB,
}

#[derive(Debug)]
enum Ast {
    Empty,
    Char(Pred),
    Cat(Vec<Ast>),
    Alt(Vec<Ast>),
    Rep { a: Box<Ast>, min: u32, max: Option<u32> },
    Assert(Assert),
}

struct Parser {
    src: Vec<u16>,
    i: usize,
}

fn unit(c: char) -> u16 {
    // Only called with ASCII literals.
    u16::try_from(u32::from(c)).unwrap_or(0)
}

impl Parser {
    fn at(&self, i: usize) -> Option<char> {
        // Syntax characters are ASCII; everything else (surrogates included) only has to be "some other unit".
        self.src.get(i).map(|u| char::from_u32(u32::from(*u)).unwrap_or('\u{FFFD}'))
    }

    fn peek(&self) -> Option<char> {
        self.at(self.i)
    }

    fn parse(&mut self) -> Res<Ast> {
        let ast = self.alternation()?;
        // Only ")" can end an alternation before the end of the pattern.
        if self.i < self.src.len() {
            return Err("unmatched ')'".into());
        }
        Ok(ast)
    }

    fn alternation(&mut self) -> Res<Ast> {
        let first = self.concatenation()?;
        let mut rest = Vec::new();
        while self.peek() == Some('|') {
            self.i += 1;
            rest.push(self.concatenation()?);
        }
        if rest.is_empty() {
            return Ok(first);
        }
        rest.insert(0, first);
        Ok(Ast::Alt(rest))
    }

    fn concatenation(&mut self) -> Res<Ast> {
        let mut items = Vec::new();
        while !matches!(self.peek(), None | Some('|' | ')')) {
            items.push(self.quantified()?);
        }
        Ok(match items.pop() {
            None => Ast::Empty,
            // A lone atom stays itself, so `(^)*` is refused like `^*`.
            Some(only) if items.is_empty() => only,
            Some(last) => {
                items.push(last);
                Ast::Cat(items)
            }
        })
    }

    /// `{n}`, `{n,}` or `{n,m}` at the cursor: the counts and the length.
    fn counted(&self) -> Option<(u32, Option<u32>, usize)> {
        let digits = |mut j: usize| -> (u32, usize) {
            let mut v = 0u32;
            while let Some(d) = self.at(j).and_then(|c| c.to_digit(10)) {
                v = v.saturating_mul(10).saturating_add(d);
                j += 1;
            }
            (v, j)
        };
        let (min, j) = digits(self.i + 1);
        if j == self.i + 1 {
            return None;
        }
        match self.at(j) {
            Some('}') => Some((min, Some(min), j + 1 - self.i)),
            Some(',') => {
                let (max, k) = digits(j + 1);
                (self.at(k) == Some('}')).then_some((min, (k > j + 1).then_some(max), k + 1 - self.i))
            }
            _ => None,
        }
    }

    fn quantified(&mut self) -> Res<Ast> {
        let atom = self.atom()?;
        let (min, max, len) = match self.peek() {
            Some('*') => (0, None, 1),
            Some('+') => (1, None, 1),
            Some('?') => (0, Some(1), 1),
            Some('{') => match self.counted() {
                Some(q) => q,
                None => return Ok(atom), // a literal "{" like JavaScript's Annex B
            },
            _ => return Ok(atom),
        };
        if min > MAX_REPEAT || max.is_some_and(|m| m > MAX_REPEAT) {
            return Err("repetition count too large".into());
        }
        if max.is_some_and(|m| m < min) {
            return Err("numbers out of order in {} quantifier".into());
        }
        self.i += len;
        if self.peek() == Some('?') {
            self.i += 1; // lazy: same result for a yes/no test
        }
        if matches!(self.peek(), Some('*' | '+' | '?')) || matches!(atom, Ast::Assert(_)) {
            return Err("nothing to repeat".into());
        }
        Ok(Ast::Rep { a: Box::new(atom), min, max })
    }

    fn atom(&mut self) -> Res<Ast> {
        let code = self.src[self.i];
        let c = self.at(self.i);
        self.i += 1;
        Ok(match c {
            Some('(') => {
                if self.peek() == Some('?') {
                    if self.at(self.i + 1) != Some(':') {
                        return Err("lookaround and named groups are not supported".into());
                    }
                    self.i += 2;
                }
                let inner = self.alternation()?;
                if self.peek() != Some(')') {
                    return Err("unterminated group".into());
                }
                self.i += 1;
                inner
            }
            Some('.') => Ast::Char(Pred::One(Item::Class { class: Class::LineTerminator, negate: true })),
            Some('^') => Ast::Assert(Assert::Bol),
            Some('$') => Ast::Assert(Assert::Eol),
            Some('[') => Ast::Char(self.set()?),
            Some('\\') => match self.peek() {
                Some('b') => {
                    self.i += 1;
                    Ast::Assert(Assert::WordB)
                }
                Some('B') => {
                    self.i += 1;
                    Ast::Assert(Assert::NotWordB)
                }
                _ => Ast::Char(Pred::One(self.escape()?)),
            },
            Some('*' | '+' | '?') => return Err("nothing to repeat".into()),
            _ => Ast::Char(Pred::One(Item::Range(code, code))),
        })
    }

    /// `\xHH` / `\uHHHH`: the unit when all `n` hex digits follow the cursor.
    fn hex(&mut self, n: usize) -> Option<u16> {
        let mut v = 0u32;
        for k in 0..n {
            v = v * 16 + self.at(self.i + k)?.to_digit(16)?;
        }
        self.i += n;
        u16::try_from(v).ok()
    }

    /// The escape after a backslash; `\b` and `\B` are handled by the callers.
    fn escape(&mut self) -> Res<Item> {
        let Some(&code) = self.src.get(self.i) else { return Err("\\ at end of pattern".into()) };
        let c = self.at(self.i).unwrap_or('\u{FFFD}');
        self.i += 1;
        let one = |u: u16| Item::Range(u, u);
        Ok(match c {
            'd' | 'D' => Item::Class { class: Class::Digit, negate: c == 'D' },
            'w' | 'W' => Item::Class { class: Class::Word, negate: c == 'W' },
            's' | 'S' => Item::Class { class: Class::Space, negate: c == 'S' },
            'n' => one(10),
            't' => one(9),
            'r' => one(13),
            'f' => one(12),
            'v' => one(11),
            '0' if !self.peek().is_some_and(|d| d.is_ascii_digit()) => one(0),
            '0'..='9' => return Err("back-references are not supported".into()),
            'x' => one(self.hex(2).unwrap_or(unit('x'))),
            'u' => one(self.hex(4).unwrap_or(unit('u'))),
            'p' | 'P' | 'k' => return Err(format!("\\{c} is not supported")),
            _ => one(code),
        })
    }

    fn set_atom(&mut self) -> Res<Item> {
        let code = self.src[self.i];
        let c = self.at(self.i);
        self.i += 1;
        if c != Some('\\') {
            return Ok(Item::Range(code, code));
        }
        match self.peek() {
            Some('b') => {
                self.i += 1;
                Ok(Item::Range(8, 8))
            }
            Some('B') => Err("\\B is not allowed in a class".into()),
            _ => self.escape(),
        }
    }

    /// A set after its `[`. `[]` matches nothing and `[^]` anything, like JavaScript.
    fn set(&mut self) -> Res<Pred> {
        let negate = self.peek() == Some('^');
        if negate {
            self.i += 1;
        }
        let mut items = Vec::new();
        loop {
            match self.peek() {
                None => return Err("unterminated character class".into()),
                Some(']') => {
                    self.i += 1;
                    return Ok(Pred::Set { items, negate });
                }
                Some(_) => {}
            }
            let lo = self.set_atom()?;
            let Item::Range(from, _) = lo else {
                items.push(lo);
                continue;
            };
            if self.peek() == Some('-') && !matches!(self.at(self.i + 1), None | Some(']')) {
                self.i += 1;
                match self.set_atom()? {
                    Item::Range(to, _) if to < from => return Err("range out of order in character class".into()),
                    Item::Range(to, _) => items.push(Item::Range(from, to)),
                    // [a-\d] is literal a, -, digits in JavaScript (Annex B).
                    class @ Item::Class { .. } => items.extend([lo, Item::Range(unit('-'), unit('-')), class]),
                }
            } else {
                items.push(lo);
            }
        }
    }
}

#[derive(Debug)]
enum Inst {
    Char(Pred),
    Split(usize, usize),
    Jmp(usize),
    Assert(Assert),
    Match,
}

#[derive(Default)]
struct Compiler {
    prog: Vec<Inst>,
}

impl Compiler {
    fn push(&mut self, i: Inst) -> Res<usize> {
        if self.prog.len() >= MAX_PROGRAM {
            return Err("pattern too complex".into());
        }
        self.prog.push(i);
        Ok(self.prog.len() - 1)
    }

    /// Emits `a` behind a split whose second branch is filled in by the caller.
    fn optional(&mut self, a: &Ast) -> Res<usize> {
        let split = self.push(Inst::Split(0, 0))?;
        self.emit(a)?;
        Ok(split)
    }

    fn set_exit(&mut self, split: usize, exit: usize) {
        self.prog[split] = Inst::Split(split + 1, exit);
    }

    fn emit(&mut self, a: &Ast) -> Res<()> {
        match a {
            Ast::Empty => {}
            Ast::Char(p) => {
                self.push(Inst::Char(p.clone()))?;
            }
            Ast::Assert(k) => {
                self.push(Inst::Assert(*k))?;
            }
            Ast::Cat(items) => {
                for it in items {
                    self.emit(it)?;
                }
            }
            Ast::Alt(items) => {
                // split L1, next ; L1: a ; jmp end ; next: split L2, … ; last
                let mut jumps = Vec::new();
                for (n, it) in items.iter().enumerate() {
                    if n + 1 == items.len() {
                        self.emit(it)?;
                        break;
                    }
                    let split = self.optional(it)?;
                    jumps.push(self.push(Inst::Jmp(0))?);
                    let next = self.prog.len();
                    self.set_exit(split, next);
                }
                let end = self.prog.len();
                for j in jumps {
                    self.prog[j] = Inst::Jmp(end);
                }
            }
            Ast::Rep { a, min, max } => {
                for _ in 0..*min {
                    let before = self.prog.len();
                    self.emit(a)?;
                    // An empty body adds nothing however often it repeats. MAX_PROGRAM never sees it, so nested
                    // counts of an empty group ("((){100}){100}…") would multiply and never end.
                    if self.prog.len() == before {
                        break;
                    }
                }
                let Some(max) = max else {
                    // L: split body, end ; body ; jmp L
                    let split = self.optional(a)?;
                    self.push(Inst::Jmp(split))?;
                    let end = self.prog.len();
                    self.set_exit(split, end);
                    return Ok(());
                };
                let mut splits = Vec::new();
                for _ in *min..*max {
                    splits.push(self.optional(a)?);
                }
                let end = self.prog.len();
                for s in splits {
                    self.set_exit(s, end);
                }
            }
        }
        Ok(())
    }
}

/// A compiled pattern.
#[derive(Debug)]
pub struct SafeRegex {
    prog: Vec<Inst>,
}

/// The threads alive at one position, plus the scratch space of the epsilon closure.
struct Vm<'a> {
    prog: &'a [Inst],
    s: &'a [u16],
    mark: Vec<usize>,
    stack: Vec<usize>,
}

impl Vm<'_> {
    fn word_at(&self, i: Option<usize>) -> bool {
        i.and_then(|i| self.s.get(i)).is_some_and(|c| Class::Word.has(*c))
    }

    /// Adds `pc` and its epsilon closure at `pos` to `list`; true when a match is reached.
    /// `gen` (> 0, one per position) marks the instructions already visited there.
    fn add(&mut self, list: &mut Vec<usize>, pc: usize, pos: usize, gen: usize) -> bool {
        self.stack.push(pc);
        let mut matched = false;
        while let Some(pc) = self.stack.pop() {
            if self.mark[pc] == gen {
                continue;
            }
            self.mark[pc] = gen;
            match &self.prog[pc] {
                Inst::Jmp(x) => self.stack.push(*x),
                Inst::Split(x, y) => self.stack.extend([*y, *x]),
                Inst::Assert(kind) => {
                    let boundary = || self.word_at(pos.checked_sub(1)) != self.word_at(Some(pos));
                    let ok = match kind {
                        Assert::Bol => pos == 0,
                        Assert::Eol => pos == self.s.len(),
                        Assert::WordB => boundary(),
                        Assert::NotWordB => !boundary(),
                    };
                    if ok {
                        self.stack.push(pc + 1);
                    }
                }
                Inst::Match => matched = true,
                Inst::Char(_) => list.push(pc),
            }
        }
        matched
    }
}

impl SafeRegex {
    /// Compiles a pattern.
    ///
    /// # Errors
    /// The reason (same wording as the TypeScript engine) for invalid or unsupported syntax or
    /// excessive size.
    pub fn compile(pattern: &str) -> Result<Self, String> {
        let src: Vec<u16> = pattern.encode_utf16().collect();
        if src.len() > MAX_PATTERN {
            return Err("pattern too long".into());
        }
        let ast = Parser { src, i: 0 }.parse()?;
        let mut c = Compiler::default();
        c.emit(&ast)?;
        c.prog.push(Inst::Match);
        Ok(Self { prog: c.prog })
    }

    /// Unanchored search over UTF-16 units (`RegExp.prototype.test`). Every thread advances in
    /// lock step, so each (instruction, position) pair is visited once.
    pub fn test(&self, s: &[u16]) -> bool {
        let n = self.prog.len();
        let mut vm = Vm { prog: &self.prog, s, mark: vec![0; n], stack: Vec::new() };
        let (mut now, mut next) = (Vec::with_capacity(n), Vec::with_capacity(n));
        if vm.add(&mut now, 0, 0, 1) {
            return true;
        }
        for (pos, ch) in s.iter().enumerate() {
            next.clear();
            for &pc in &now {
                if matches!(&self.prog[pc], Inst::Char(p) if p.has(*ch)) && vm.add(&mut next, pc + 1, pos + 1, pos + 2) {
                    return true;
                }
            }
            // Unanchored search: a new thread also starts at every position.
            if vm.add(&mut next, 0, pos + 1, pos + 2) {
                return true;
            }
            std::mem::swap(&mut now, &mut next);
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(p: &str, s: &str) -> Result<bool, String> {
        Ok(SafeRegex::compile(p)?.test(&s.encode_utf16().collect::<Vec<_>>()))
    }

    #[test]
    fn matches_like_javascript() {
        for (p, s, want) in [
            ("^order-\\d+$", "order-123", true),
            ("a|b", "xxb", true),
            ("^(ab)+c$", "ababc", true),
            ("x{2,3}y", "xy", false),
            ("a{", "a{", true),
            ("[]", "a", false),
            ("[^]", "\n", true),
            ("[\\w-.]", "-", true),
            ("[a-\\d]", "-", true),
            ("[a&&b]", "&", true), // set operations of the regex crate are plain characters here
            ("[[]", "[", true),
            ("^.$", "😀", false), // two UTF-16 units
            ("^..$", "😀", true),
            ("[😀]", "😀", true),
            ("\\bab\\b", "x ab y", true),
            ("\\Bb", "ab", true),
            ("^$", "", true),
            ("", "anything", true),
            ("\\s", "\u{85}", false),
            ("\\s", "\u{feff}", true),
        ] {
            assert_eq!(m(p, s), Ok(want), "{p} on {s:?}");
        }
    }

    #[test]
    fn refuses_with_the_typescript_wording() {
        for (p, why) in [
            ("(", "unterminated group"),
            (")", "unmatched ')'"),
            ("[", "unterminated character class"),
            ("\\", "\\ at end of pattern"),
            ("*a", "nothing to repeat"),
            ("a**", "nothing to repeat"),
            ("^*", "nothing to repeat"),
            ("(?i)a", "lookaround and named groups are not supported"),
            ("(a)\\1", "back-references are not supported"),
            ("\\p{L}", "\\p is not supported"),
            ("[b-a]", "range out of order in character class"),
            ("a{101}", "repetition count too large"),
            ("a{99999999999999999999}", "repetition count too large"),
            ("a{3,2}", "numbers out of order in {} quantifier"),
            ("((a{100}){100}){2}", "pattern too complex"),
        ] {
            assert_eq!(m(p, "a"), Err(why.to_owned()), "{p}");
        }
    }

    #[test]
    fn stays_linear_on_catastrophic_patterns() {
        let s = format!("{}b", "a".repeat(9_999));
        let t = std::time::Instant::now();
        assert_eq!(m("^(a|a|a?)*$", &s), Ok(false));
        assert!(t.elapsed() < std::time::Duration::from_secs(5));
    }
}
