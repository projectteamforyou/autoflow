//! `json()` of the expression language: one value out of a JSON text — a port of `packages/core/src/json.ts`.
//!
//! An object is no value of the language and is given back as the exact piece of text it stands in, which a parsed
//! object no longer knows. So the text is checked once from front to back, noting where each value ends, and then the path
//! is followed. Nothing here calls itself on nested input, except for lists in lists, which the language limits anyway.
//!
//! As `JSON.parse` in JavaScript: of two members with one name the later one counts, `1e400` is infinite (and refused only
//! when it is the value asked for). A byte order mark in front is skipped, and half a surrogate pair becomes U+FFFD.

use crate::expr::{ExprError, MAX_LIST, MAX_LIST_DEPTH};
use crate::value::Value;

/// Deepest nesting of the text.
const MAX_JSON_DEPTH: usize = 512;

type Res<T> = Result<T, ExprError>;

fn not_json() -> ExprError {
    ExprError::new("json() was given a text that is not valid JSON")
}

fn not_path() -> ExprError {
    ExprError::new("json() path is not valid")
}

/// One step of a path.
enum Hop<'a> {
    Name(&'a str),
    /// Negative: from the end.
    Item(f64),
}

/// `data.items[0].name`; a name with dots or brackets in it goes in quotes: `["my.name"]`.
fn parse_path(path: &str) -> Res<Vec<Hop<'_>>> {
    let mut out = Vec::new();
    let mut rest = path;
    while !rest.is_empty() {
        if let Some(inner) = rest.strip_prefix('[') {
            if let Some(q) = inner.chars().next().filter(|c| matches!(c, '"' | '\'')) {
                let (name, after) = inner[1..].split_once(if q == '"' { "\"]" } else { "']" }).ok_or_else(not_path)?;
                out.push(Hop::Name(name));
                rest = after;
                continue;
            }
            let (digits, after) = inner.split_once(']').ok_or_else(not_path)?;
            let bare = digits.strip_prefix('-').unwrap_or(digits);
            if bare.is_empty() || !bare.bytes().all(|b| b.is_ascii_digit()) {
                return Err(not_path());
            }
            out.push(Hop::Item(digits.parse().map_err(|_| not_path())?));
            rest = after;
            continue;
        }
        // A dot between two names, none in front of the first.
        rest = match rest.strip_prefix('.') {
            Some(after) if !out.is_empty() => after,
            None if out.is_empty() => rest,
            _ => return Err(not_path()),
        };
        let end = rest.find(['.', '[', ']']).unwrap_or(rest.len());
        if end == 0 || rest[end..].starts_with(']') {
            return Err(not_path());
        }
        out.push(Hop::Name(&rest[..end]));
        rest = &rest[end..];
    }
    Ok(out)
}

/// A checked text.
struct Doc<'a> {
    s: &'a str,
    b: &'a [u8],
    /// `ends[i]` is just past the value or name that starts at `i`.
    ends: Vec<u32>,
    root: usize,
}

/// The byte at `i`; past the end 0, which is no part of JSON.
fn at(b: &[u8], i: usize) -> u8 {
    b.get(i).copied().unwrap_or(0)
}

fn skip_space(b: &[u8], mut i: usize) -> usize {
    while matches!(at(b, i), b' ' | b'\n' | b'\r' | b'\t') {
        i += 1;
    }
    i
}

/// Just past the string that starts at `i`.
fn string_end(b: &[u8], mut i: usize) -> Res<usize> {
    if at(b, i) != b'"' {
        return Err(not_json());
    }
    loop {
        i += 1;
        match at(b, i) {
            b'"' => return Ok(i + 1),
            0..=31 => return Err(not_json()),
            b'\\' => {
                i += 1;
                match at(b, i) {
                    b'u' if (1..=4).all(|k| at(b, i + k).is_ascii_hexdigit()) => i += 4,
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {}
                    _ => return Err(not_json()),
                }
            }
            _ => {}
        }
    }
}

/// Just past the number, `true`, `false` or `null` that starts at `i`.
fn plain_end(b: &[u8], start: usize) -> Res<usize> {
    for word in ["true", "false", "null"] {
        if b[start.min(b.len())..].starts_with(word.as_bytes()) {
            return Ok(start + word.len());
        }
    }
    let digits = |mut i: usize| {
        while at(b, i).is_ascii_digit() {
            i += 1;
        }
        i
    };
    let mut i = start + usize::from(at(b, start) == b'-');
    let whole = if at(b, i) == b'0' { i + 1 } else { digits(i) };
    if whole == i {
        return Err(not_json());
    }
    i = whole;
    if at(b, i) == b'.' {
        let end = digits(i + 1);
        // "1." ends at the dot, where nothing may stand.
        if end > i + 1 {
            i = end;
        }
    }
    if matches!(at(b, i), b'e' | b'E') {
        let from = i + 1 + usize::from(matches!(at(b, i + 1), b'+' | b'-'));
        let end = digits(from);
        if end > from {
            i = end;
        }
    }
    Ok(i)
}

impl<'a> Doc<'a> {
    #[allow(clippy::cast_possible_truncation)] // the caller limits the text to 1 000 000 units
    fn scan(s: &'a str) -> Res<Self> {
        let b = s.as_bytes();
        let mut ends = vec![0u32; b.len()];
        // Lists and objects that are not closed yet, by where they start.
        let mut open: Vec<usize> = Vec::new();
        // A name and its colon; returns where the value starts.
        let name = |i: usize, ends: &mut [u32]| -> Res<usize> {
            let end = string_end(b, i)?;
            ends[i] = end as u32;
            let i = skip_space(b, end);
            if at(b, i) != b':' {
                return Err(not_json());
            }
            Ok(skip_space(b, i + 1))
        };
        let root = skip_space(b, if s.starts_with('\u{feff}') { 3 } else { 0 });
        let mut i = root;
        'value: loop {
            let start = i;
            match at(b, i) {
                c @ (b'{' | b'[') => {
                    if open.len() >= MAX_JSON_DEPTH {
                        return Err(ExprError::new("json() text is nested too deeply"));
                    }
                    i = skip_space(b, i + 1);
                    if at(b, i) != c + 2 {
                        open.push(start);
                        if c == b'{' {
                            i = name(i, &mut ends)?;
                        }
                        continue;
                    }
                    i += 1;
                }
                b'"' => i = string_end(b, i)?,
                _ => i = plain_end(b, i)?,
            }
            ends[start] = i as u32;
            // After a value: the next one, or the end of what it is in.
            loop {
                i = skip_space(b, i);
                let Some(&of) = open.last() else {
                    if i < b.len() {
                        return Err(not_json());
                    }
                    return Ok(Doc { s, b, ends, root });
                };
                match at(b, i) {
                    b',' => {
                        i = skip_space(b, i + 1);
                        if b[of] == b'{' {
                            i = name(i, &mut ends)?;
                        }
                        continue 'value;
                    }
                    c if c == b[of] + 2 => {
                        i += 1;
                        ends[of] = i as u32;
                        open.pop();
                    }
                    _ => return Err(not_json()),
                }
            }
        }
    }

    fn end(&self, i: usize) -> usize {
        self.ends[i] as usize
    }

    fn text(&self, i: usize) -> String {
        let raw = &self.s[i + 1..self.end(i) - 1];
        if !raw.contains('\\') {
            return raw.to_owned();
        }
        // In UTF-16 units: a character may be written as two escapes, or as one half only.
        let mut out: Vec<u16> = Vec::with_capacity(raw.len());
        let mut chars = raw.chars();
        while let Some(c) = chars.next() {
            if c != '\\' {
                out.extend(c.encode_utf16(&mut [0; 2]).iter());
                continue;
            }
            out.push(match chars.next() {
                Some('b') => 8,
                Some('f') => 12,
                Some('n') => 10,
                Some('r') => 13,
                Some('t') => 9,
                Some('u') => (0..4).fold(0, |v, _| v * 16 + chars.next().and_then(|h| h.to_digit(16)).unwrap_or(0) as u16),
                Some(c) => c as u16, // one of "\/
                None => break,
            });
        }
        String::from_utf16_lossy(&out)
    }

    /// Where the names (for a list: the values) and the values of a list or an object start.
    fn each(&self, of: usize) -> impl Iterator<Item = (usize, usize)> + '_ {
        let is_object = self.b[of] == b'{';
        let end = self.end(of) - 1;
        let mut i = skip_space(self.b, of + 1);
        std::iter::from_fn(move || {
            if i >= end {
                return None;
            }
            let name = i;
            let value = if is_object { skip_space(self.b, skip_space(self.b, self.end(i)) + 1) } else { i };
            i = skip_space(self.b, self.end(value)); // at the comma, or at the end
            if i < end {
                i = skip_space(self.b, i + 1);
            }
            Some((name, value))
        })
    }

    fn value(&self, i: usize, depth: usize, nodes: &mut usize) -> Res<Value> {
        let raw = &self.s[i..self.end(i)];
        Ok(match self.b[i] {
            b'"' => Value::Str(self.text(i)),
            b'{' => Value::Str(raw.to_owned()),
            b'[' => {
                if depth > MAX_LIST_DEPTH {
                    return Err(ExprError::new("list too large"));
                }
                let mut out = Vec::new();
                for (_, v) in self.each(i) {
                    *nodes += 1;
                    if *nodes > MAX_LIST {
                        return Err(ExprError::new("list too large"));
                    }
                    out.push(self.value(v, depth + 1, nodes)?);
                }
                Value::List(out)
            }
            b't' => Value::Bool(true),
            b'f' => Value::Bool(false),
            b'n' => Value::Null,
            _ => match raw.parse::<f64>() {
                Ok(n) if n.is_finite() => Value::Num(n),
                _ => return Err(ExprError::new("number out of range")),
            },
        })
    }
}

/// The value at `path` in the JSON text `s` (`jsonAt` in json.ts); [`Value::Null`] when it is not there.
pub(crate) fn json_at(s: &str, path: &str) -> Res<Value> {
    let hops = parse_path(path)?;
    let doc = Doc::scan(s)?;
    let mut at = doc.root;
    for hop in hops {
        let found = match (doc.b[at], hop) {
            (b'{', Hop::Name(want)) => doc.each(at).filter(|(name, _)| doc.text(*name) == want).last(),
            (b'[', Hop::Item(n)) => {
                let items: Vec<_> = doc.each(at).collect();
                #[allow(clippy::cast_precision_loss, clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                {
                    let n = if n < 0.0 { items.len() as f64 + n } else { n };
                    if n >= 0.0 {
                        items.get(n as usize).copied()
                    } else {
                        None
                    }
                }
            }
            _ => None,
        };
        let Some((_, value)) = found else { return Ok(Value::Null) };
        at = value;
    }
    doc.value(at, 0, &mut 0)
}
