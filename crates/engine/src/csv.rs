//! Cells copied from a spreadsheet or read from a CSV file, as rows of cells: the `csv()` function of
//! expressions. Mirrors `packages/core/src/csv.ts`; the shared cases are in `fixtures/engine/expressions.json`.

use crate::value::js_trim;

/// Cells of the largest table (`MAX_CELLS` in csv.ts).
const MAX_CELLS: usize = 2_000_000;

/// Lines looked at to tell a comma from a semicolon.
const GUESS_LINES: u32 = 50;

fn skip_start(t: &[char]) -> usize {
    t.iter().take_while(|c| matches!(c, '\u{feff}' | '\r' | '\n')).count()
}

/// What is between two cells (`None`: a line is one cell). See `guessSeparator` in csv.ts.
fn guess_separator(t: &[char]) -> Option<char> {
    let t = &t[skip_start(t)..];
    if t.iter().take_while(|c| !matches!(c, '\n' | '\r')).any(|c| *c == '\t') {
        return Some('\t');
    }
    // The last quote of an odd number has no partner.
    let mut left = t.iter().filter(|c| **c == '"').count() / 2 * 2;
    let (mut quoted, mut lines, mut commas, mut semicolons) = (false, 0u32, 0usize, 0usize);
    for &c in t {
        if lines >= GUESS_LINES {
            break;
        }
        if c == '"' && left > 0 {
            quoted = !quoted;
            left -= 1;
        } else if quoted {
            continue;
        } else {
            match c {
                '\n' | '\r' => lines += 1,
                '\t' if lines == 0 => return Some('\t'),
                ',' => commas += 1,
                ';' => semicolons += 1,
                _ => {}
            }
        }
    }
    if semicolons > 0 && semicolons >= commas {
        Some(';')
    } else {
        (commas > 0).then_some(',')
    }
}

/// Does the quote before `from` open a quoted cell?
fn closes(t: &[char], from: usize, sep: Option<char>) -> bool {
    let mut i = from;
    while i < t.len() {
        if t[i] != '"' {
            i += 1;
        } else if t.get(i + 1) == Some(&'"') {
            i += 2;
        } else {
            let next = t[i + 1..].iter().find(|c| **c != ' ').copied();
            return next.map_or(true, |c| c == '\n' || c == '\r' || Some(c) == sep);
        }
    }
    false
}

/// Rows of cells, all of the same length; empty lines are left out. `sep`: recognised when not given.
/// `None`: too large to be filled up.
pub fn parse_table(text: &str, sep: Option<Option<char>>) -> Option<Vec<Vec<String>>> {
    let t: Vec<char> = text.chars().collect();
    let sep = sep.unwrap_or_else(|| guess_separator(&t));
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut cell = String::new();
    let mut quoted = false;
    let mut i = skip_start(&t);
    // One step past the end closes the last row.
    while i <= t.len() {
        let c = t.get(i).copied();
        if quoted {
            match c {
                Some('"') if t.get(i + 1) == Some(&'"') => {
                    cell.push('"');
                    i += 1;
                }
                Some('"') => quoted = false,
                Some(c) => cell.push(c),
                None => {}
            }
        } else if c == Some('"') && js_trim(&cell).is_empty() && closes(&t, i + 1, sep) {
            cell.clear();
            quoted = true;
        } else if c.is_some() && c == sep {
            row.push(js_trim(&cell).to_owned());
            cell.clear();
        } else if let Some(c) = c.filter(|c| !matches!(c, '\n' | '\r')) {
            cell.push(c);
        } else {
            row.push(js_trim(&cell).to_owned());
            cell.clear();
            while row.last().is_some_and(String::is_empty) {
                row.pop();
            }
            if !row.is_empty() {
                rows.push(std::mem::take(&mut row));
            }
            if c == Some('\r') && t.get(i + 1) == Some(&'\n') {
                i += 1;
            }
        }
        i += 1;
    }
    let width = rows.iter().map(Vec::len).max().unwrap_or(0);
    if rows.len().saturating_mul(width) > MAX_CELLS {
        return None;
    }
    for r in &mut rows {
        r.resize(width, String::new());
    }
    Some(rows)
}
