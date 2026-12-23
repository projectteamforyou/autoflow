//! "Find it by its look": a click step can carry a small grayscale picture of what was under the
//! pointer when it was recorded. Before clicking, the engine looks for that picture, near the recorded
//! place first, so the click follows a button that moved. Pure logic; platform layers provide pixels.

use crate::display::base64;
use crate::engine::{BackendError, ErrorCategory, RunControl};
use crate::imagematch::{find_template, png_gray, Gray};

/// Size of the picture in px (smaller where the screen ends): about one button or menu entry.
pub const LOOK_W: i32 = 72;
/// See [`LOOK_W`].
pub const LOOK_H: i32 = 40;
/// Longest accepted base64 text (schema.ts `ClickLook.png`).
pub const MAX_LOOK_CHARS: usize = 8000;
/// How long a run looks for a picture that is not on the screen yet.
pub const LOOK_WAIT_MS: u64 = 2000;
/// Score that counts as "still in its place" (a hovered or pressed button looks a little different)…
const NEAR_SCORE: f32 = 0.8;
/// …and the stricter one for anywhere else.
const FAR_SCORE: f32 = 0.9;
/// Pixels around the recorded place searched first, then second; last comes the whole display.
const RINGS: [i32; 2] = [10, 220];
/// Score of the outlines alone (see [`outlines`]).
const OUTLINE_SCORE: f32 = 0.7;
/// Largest area captured at once: a 6K or 8K display is searched in strips.
const MAX_AREA: i64 = 12_000_000;
/// Below this spread of brightness there is nothing to recognise (an empty page, a plain colour).
const MIN_SPREAD: f64 = 6.0;

/// Tile size of the second look (see [`same_thing`]): about a letter.
const TILE: (usize, usize) = (10, 10);
/// Spread of brightness from which a tile has something in it.
const TILE_SPREAD: f64 = 8.0;
/// How well one tile has to match (a hover changes brightness and contrast, which this does not see).
const TILE_SCORE: f64 = 0.6;
/// The same for the tiles under the pointer: "a" and "e" in one letter's place still reach 0.8.
const HEART_SCORE: f64 = 0.92;
/// Tiles this close to the clicked spot (px) all have to match …
const HEART: (i32, i32) = (20, 10);
/// … and this share of all of them: what is around a button may change a little.
const TILE_SHARE: f64 = 0.85;

/// Screen rectangle in px: left, top, width, height.
pub type Area = (i32, i32, i32, i32);

fn overlap(a: Area, b: Area) -> Option<Area> {
    let (l, t) = (a.0.max(b.0), a.1.max(b.1));
    let (r, bottom) = ((a.0 + a.2).min(b.0 + b.2), (a.1 + a.3).min(b.1 + b.3));
    (r > l && bottom > t).then_some((l, t, r - l, bottom - t))
}

/// The rectangle to picture for a click at (x, y) on a display with these bounds.
pub fn look_area(x: i32, y: i32, display: Area) -> Option<Area> {
    overlap((x - LOOK_W / 2, y - LOOK_H / 2, LOOK_W, LOOK_H), display).filter(|a| a.2 >= LOOK_W / 3 && a.3 >= LOOK_H / 3)
}

/// The picture as base64 PNG (8-bit gray); `None` when it is too plain to be found again.
pub fn encode_look(img: &Gray) -> Option<String> {
    if img.px.is_empty() || img.px.len() != img.w * img.h {
        return None;
    }
    #[allow(clippy::cast_precision_loss)]
    let n = img.px.len() as f64;
    let mean = img.px.iter().map(|v| f64::from(*v)).sum::<f64>() / n;
    let spread = (img.px.iter().map(|v| (f64::from(*v) - mean).powi(2)).sum::<f64>() / n).sqrt();
    if spread < MIN_SPREAD {
        return None;
    }
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let bytes: Vec<u8> = img.px.iter().map(|v| v.round().clamp(0.0, 255.0) as u8).collect();
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, u32::try_from(img.w).ok()?, u32::try_from(img.h).ok()?);
        enc.set_color(png::ColorType::Grayscale);
        enc.set_depth(png::BitDepth::Eight);
        enc.set_compression(png::Compression::Best);
        let mut writer = enc.write_header().ok()?;
        writer.write_image_data(&bytes).ok()?;
    }
    let text = base64(&out);
    (text.len() <= MAX_LOOK_CHARS).then_some(text)
}

fn unbase64(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in text.trim_end_matches('=').bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(u8::try_from((acc >> bits) & 0xFF).ok()?);
        }
    }
    Some(out)
}

/// Reads a picture written by [`encode_look`] (or by anyone: it comes from a flow file).
///
/// # Errors
/// Fails when the text is not a small PNG.
pub fn decode_look(text: &str) -> Result<Gray, BackendError> {
    let bad = || BackendError::new(ErrorCategory::Validation, "the picture of this click is damaged");
    if text.len() > MAX_LOOK_CHARS {
        return Err(bad());
    }
    png_gray(&unbase64(text).ok_or_else(bad)?, 256).map_err(|_| bad())
}

/// Two buttons of one kind are mostly the same picture: the frame and the background outweigh the word on them, and
/// "Save" passed for "Send". So the match is compared again tile by tile, each on its own scale.
fn same_thing(img: &Gray, tpl: &Gray, x: usize, y: usize, click: (i32, i32)) -> bool {
    let (mut all, mut good) = (0u32, 0u32);
    for ty in (0..tpl.h).step_by(TILE.1) {
        for tx in (0..tpl.w).step_by(TILE.0) {
            let (w, h) = (TILE.0.min(tpl.w - tx), TILE.1.min(tpl.h - ty));
            let (mut n, mut a, mut b, mut aa, mut bb, mut ab) = (0f64, 0f64, 0f64, 0f64, 0f64, 0f64);
            for j in 0..h {
                for i in 0..w {
                    let p = f64::from(tpl.px[(ty + j) * tpl.w + tx + i]);
                    let q = f64::from(img.px[(y + ty + j) * img.w + x + tx + i]);
                    n += 1.0;
                    a += p;
                    b += q;
                    aa += p * p;
                    bb += q * q;
                    ab += p * q;
                }
            }
            let (va, vb) = ((aa - a * a / n).max(0.0), (bb - b * b / n).max(0.0));
            let (plain, plain_now) = ((va / n).sqrt() < TILE_SPREAD, (vb / n).sqrt() < TILE_SPREAD);
            if plain && plain_now {
                continue;
            }
            // Either way round: dark words on a light button are light on a dark one while the pointer is on it.
            let score = if plain || plain_now { 0.0 } else { ((ab - a * b / n) / (va * vb).sqrt()).abs() };
            let mid = |at: usize, len: usize| i32::try_from(at + len / 2).unwrap_or(i32::MAX);
            if score < HEART_SCORE && (mid(tx, w) - click.0).abs() <= HEART.0 && (mid(ty, h) - click.1).abs() <= HEART.1 {
                return false;
            }
            let ok = score >= TILE_SCORE;
            all += 1;
            good += u32::from(ok);
        }
    }
    all > 0 && f64::from(good) >= f64::from(all) * TILE_SHARE
}

/// Where brightness changes, whichever way: the same for a button in its normal and its hover colours.
fn outlines(g: &Gray) -> Gray {
    let mut px = vec![0f32; g.w * g.h];
    for y in 1..g.h.saturating_sub(1) {
        for x in 1..g.w.saturating_sub(1) {
            let i = y * g.w + x;
            let d = (g.px[i + 1] - g.px[i - 1]).abs() + (g.px[i + g.w] - g.px[i - g.w]).abs();
            // Any clear edge counts alike: a hover changes how strong each one is.
            px[i] = d.min(60.0);
        }
    }
    Gray { w: g.w, h: g.h, px }
}

/// `area` in strips that can be captured, each overlapping the next by the height of the picture.
fn strips(area: Area, h: i32) -> Vec<Area> {
    let rows = i32::try_from(MAX_AREA / i64::from(area.2.max(1))).unwrap_or(i32::MAX).max(h * 2);
    if area.3 <= rows {
        return vec![area];
    }
    let mut out = Vec::new();
    let mut top = 0;
    while top + h <= area.3 {
        out.push((area.0, area.1 + top, area.2, rows.min(area.3 - top)));
        top += rows - h + 1;
    }
    out
}

/// Looks once for `tpl`, whose top-left corner was at `home`, inside `display`; `click` is the clicked spot in it.
/// `shot` captures a rectangle.
/// Returns the top-left corner of the match.
///
/// # Errors
/// Whatever `shot` reports, or `aborted` when the run was stopped.
pub fn locate(
    tpl: &Gray,
    home: (i32, i32),
    click: (i32, i32),
    display: Area,
    control: &RunControl,
    shot: &mut dyn FnMut(Area) -> Result<Gray, BackendError>,
) -> Result<Option<(i32, i32)>, BackendError> {
    let (w, h) = (i32::try_from(tpl.w).unwrap_or(0), i32::try_from(tpl.h).unwrap_or(0));
    let at = |area: Area, x: usize, y: usize| (area.0 + i32::try_from(x).unwrap_or(0), area.1 + i32::try_from(y).unwrap_or(0));
    let lines = outlines(tpl);
    let near = RINGS.iter().filter_map(|r| overlap((home.0 - r, home.1 - r, w + 2 * r, h + 2 * r), display));
    let areas = near.zip([NEAR_SCORE, FAR_SCORE]).chain(strips(display, h).into_iter().map(|a| (a, FAR_SCORE)));
    for (area, enough) in areas {
        if area.2 < w || area.3 < h {
            continue;
        }
        let img = shot(area)?;
        if img.w < tpl.w || img.h < tpl.h {
            continue;
        }
        // In its place: decided by the tiles alone, so its colours do not matter.
        let (hx, hy) = (usize::try_from(home.0 - area.0), usize::try_from(home.1 - area.1));
        if let (Ok(x), Ok(y)) = (hx, hy) {
            if x + tpl.w <= img.w && y + tpl.h <= img.h && same_thing(&img, tpl, x, y, click) {
                return Ok(Some(home));
            }
        }
        if let Some((x, y, score)) = find_template(&img, tpl, control)? {
            if score >= enough && same_thing(&img, tpl, x, y, click) {
                return Ok(Some(at(area, x, y)));
            }
        }
        if let Some((x, y, score)) = find_template(&outlines(&img), &lines, control)? {
            if score >= OUTLINE_SCORE && same_thing(&img, tpl, x, y, click) {
                return Ok(Some(at(area, x, y)));
            }
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    const DISPLAY: Area = (0, 0, 800, 600);

    /// A window with rows of "buttons": a frame and a few strokes that differ from button to button.
    fn screen(buttons: &[(i32, i32, u32)]) -> Gray {
        let (w, h) = (800usize, 600usize);
        let mut px = vec![240f32; w * h];
        for (bx, by, seed) in buttons {
            let mut s = seed.wrapping_mul(2_654_435_761).wrapping_add(17);
            for y in 0..28 {
                for x in 0..60 {
                    let edge = x == 0 || y == 0 || x == 59 || y == 27;
                    if x % 3 == 0 {
                        s = s.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    }
                    let ink = (6..22).contains(&y) && (8..52).contains(&x) && (s >> 29) < 3;
                    let v = if edge {
                        120.0
                    } else if ink {
                        40.0
                    } else {
                        225.0
                    };
                    let (px_x, px_y) = (usize::try_from(bx + x).expect("x"), usize::try_from(by + y).expect("y"));
                    px[px_y * w + px_x] = v;
                }
            }
        }
        Gray { w, h, px }
    }

    fn cut(img: &Gray, a: Area) -> Gray {
        let u = |v: i32| usize::try_from(v).expect("inside");
        let mut px = Vec::new();
        for y in 0..u(a.3) {
            let at = (u(a.1) + y) * img.w + u(a.0);
            px.extend_from_slice(&img.px[at..at + u(a.2)]);
        }
        Gray { w: u(a.2), h: u(a.3), px }
    }

    fn find(tpl: &Gray, home: (i32, i32), img: &Gray) -> (Option<(i32, i32)>, usize) {
        let mut shots = 0;
        let r = locate(tpl, home, (36, 20), DISPLAY, &RunControl::new(), &mut |a| {
            shots += 1;
            Ok(cut(img, a))
        })
        .expect("not stopped");
        (r, shots)
    }

    #[test]
    fn picture_survives_the_trip_through_a_flow() {
        let img = screen(&[(100, 100, 1)]);
        let area = look_area(130, 114, DISPLAY).expect("on the display");
        assert_eq!(area, (94, 94, 72, 40));
        let tpl = cut(&img, area);
        let text = encode_look(&tpl).expect("has something to recognise");
        assert!(text.len() < 2500, "{} characters", text.len());
        assert_eq!(decode_look(&text).expect("reads back"), tpl);
    }

    #[test]
    fn plain_surfaces_and_damaged_pictures_are_refused() {
        assert!(encode_look(&Gray { w: 72, h: 40, px: vec![255.0; 72 * 40] }).is_none());
        assert!(encode_look(&Gray { w: 0, h: 0, px: vec![] }).is_none());
        for bad in ["", "not base64!", "aGVsbG8=", &"A".repeat(MAX_LOOK_CHARS + 1)] {
            assert_eq!(decode_look(bad).expect_err("refused").category, Some(ErrorCategory::Validation));
        }
        // A corner of the display: the picture is smaller; next to nothing left: none.
        assert_eq!(look_area(2, 2, DISPLAY), Some((0, 0, 38, 22)));
        assert_eq!(look_area(-40, 300, DISPLAY), None);
    }

    #[test]
    fn finds_the_button_in_place_and_after_it_moved() {
        let row = [(100, 100, 1), (200, 100, 2), (300, 100, 3), (400, 100, 4)];
        let area = look_area(230, 114, DISPLAY).expect("area");
        let tpl = decode_look(&encode_look(&cut(&screen(&row), area)).expect("picture")).expect("reads");
        let home = (area.0, area.1);
        // Nothing moved: one small capture is enough.
        assert_eq!(find(&tpl, home, &screen(&row)), (Some(home), 1));
        // A banner pushed the row down; another button now sits where it was.
        let moved: Vec<_> = row.iter().map(|b| (b.0, b.1 + 90, b.2)).chain([(200, 100, 9)]).collect();
        assert_eq!(find(&tpl, home, &screen(&moved)).0, Some((home.0, home.1 + 90)));
        // The window is at the other end of the screen.
        let far: Vec<_> = row.iter().map(|b| (b.0 + 300, b.1 + 420, b.2)).collect();
        assert_eq!(find(&tpl, home, &screen(&far)), (Some((home.0 + 300, home.1 + 420)), 3));
        // Gone: the look-alikes next to it are not taken for it.
        let gone: Vec<_> = row.iter().filter(|b| b.2 != 2).copied().collect();
        assert_eq!(find(&tpl, home, &screen(&gone)).0, None);
    }

    /// 5×7 letters, enough for words that differ in a few strokes.
    fn word(img: &mut Gray, x: usize, y: usize, text: &str) {
        for (k, c) in text.chars().enumerate() {
            let rows: [u8; 7] = match c {
                'S' => [0x0E, 0x11, 0x10, 0x0E, 0x01, 0x11, 0x0E],
                'a' => [0x00, 0x00, 0x0E, 0x01, 0x0F, 0x11, 0x0F],
                'v' => [0x00, 0x00, 0x11, 0x11, 0x11, 0x0A, 0x04],
                'e' => [0x00, 0x00, 0x0E, 0x11, 0x1F, 0x10, 0x0E],
                'n' => [0x00, 0x00, 0x16, 0x19, 0x11, 0x11, 0x11],
                'd' => [0x01, 0x01, 0x0D, 0x13, 0x11, 0x11, 0x0F],
                '1' => [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
                _ => [0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F],
            };
            for (j, bits) in rows.iter().enumerate() {
                for i in 0..5 {
                    if bits >> (4 - i) & 1 == 1 {
                        img.px[(y + j) * img.w + x + k * 6 + i] = 20.0;
                    }
                }
            }
        }
    }

    #[test]
    fn the_same_frame_with_another_word_is_another_button() {
        let window = |labels: &[&str]| {
            let mut img = Gray { w: 800, h: 600, px: vec![240.0; 800 * 600] };
            for (k, label) in labels.iter().enumerate() {
                let (l, t) = (100, 100 + k * 50);
                for y in t..t + 30 {
                    for x in l..l + 100 {
                        let edge = x == l || y == t || x == l + 99 || y == t + 29;
                        img.px[y * 800 + x] = if edge { 0.0 } else { 255.0 };
                    }
                }
                word(&mut img, l + 50 - label.len() * 3, t + 11, label);
            }
            img
        };
        for (first, second) in [("Save", "Send"), ("S1", "S2"), ("Send", "Save")] {
            let area = look_area(150, 165, DISPLAY).expect("area");
            let tpl = cut(&window(&[first, second]), area);
            let home = (area.0, area.1);
            assert_eq!(find(&tpl, home, &window(&[first, second])), (Some(home), 1), "{second} in its place");
            // Everything moved down by one: `first` is now where `second` was.
            assert_eq!(find(&tpl, home, &window(&["ddd", first, second])).0, Some((home.0, home.1 + 50)), "{second} below {first}");
            assert_eq!(find(&tpl, home, &window(&["ddd", first])).0, None, "{first} is not {second}");
        }
    }

    #[test]
    fn a_hovered_button_is_the_same_button() {
        let buttons = |top: usize, face: f32, ink: f32| {
            let mut img = Gray { w: 800, h: 600, px: vec![243.0; 800 * 600] };
            for (k, label) in ["Save", "Send", "ddd"].iter().enumerate() {
                let (face, ink) = if k == 1 { (face, ink) } else { (225.0, 30.0) };
                for y in top + k * 50..top + k * 50 + 30 {
                    img.px[y * 800 + 100..y * 800 + 200].fill(face);
                }
                word(&mut img, 150 - label.len() * 3, top + k * 50 + 11, label);
                for v in &mut img.px[(top + k * 50) * 800..(top + k * 50 + 30) * 800] {
                    if (*v - 20.0).abs() < 0.1 {
                        *v = ink;
                    }
                }
            }
            img
        };
        let area = look_area(150, 165, DISPLAY).expect("area");
        let home = (area.0, area.1);
        // Light, medium and accent hover: the pointer was on the button when the picture was taken, not when it is looked for.
        for (face, ink) in [(210.0, 30.0), (170.0, 20.0), (95.0, 255.0)] {
            let tpl = cut(&buttons(100, face, ink), area);
            assert_eq!(find(&tpl, home, &buttons(100, 225.0, 30.0)), (Some(home), 1), "face {face} in its place");
            assert_eq!(find(&tpl, home, &buttons(150, 225.0, 30.0)).0, Some((home.0, home.1 + 50)), "face {face} one row down");
            assert_eq!(find(&tpl, home, &buttons(400, 225.0, 30.0)).0, Some((home.0, home.1 + 300)), "face {face} far away");
        }
    }

    #[test]
    fn a_huge_display_is_searched_in_strips() {
        assert_eq!(strips((0, 0, 3840, 2160), 40), [(0, 0, 3840, 2160)]);
        for (w, h) in [(6144, 3456), (7680, 4320)] {
            let parts = strips((-10, 5, w, h), 40);
            assert!(parts.len() > 1);
            assert!(parts.iter().all(|p| i64::from(p.2) * i64::from(p.3) <= MAX_AREA));
            // Every place a picture can be is whole in one of them.
            assert!((0..=h - 40).all(|y| parts.iter().any(|p| p.1 <= 5 + y && p.1 + p.3 >= 5 + y + 40)), "{parts:?}");
        }
    }
}
