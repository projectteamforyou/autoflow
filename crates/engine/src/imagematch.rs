//! Template-image search used by `findImage` and image targets.
//!
//! Two-level zero-mean normalised cross-correlation: a coarse pass over a downscaled copy picks
//! candidates, which are refined at full resolution. Scores are in `[-1, 1]` and compared with
//! the step's `confidence`. Platform layers provide the screen pixels.
//!
//! Correlation sees shapes, not colours or how strong they are: a grey, switched-off button scored the same as the blue
//! one. [`find_picture`] therefore passes over places whose colour is clearly another one ([`Tint`]).

use crate::engine::{BackendError, ErrorCategory, RunControl};
use std::path::Path;

/// Grayscale image with `f32` luma per pixel.
#[derive(Debug, Clone, PartialEq)]
pub struct Gray {
    /// Width.
    pub w: usize,
    /// Height.
    pub h: usize,
    /// Row-major pixels.
    pub px: Vec<f32>,
}

impl Gray {
    /// From BGRA bytes (top-down rows).
    pub fn from_bgra(w: usize, h: usize, bgra: &[u8]) -> Self {
        let px = bgra.chunks_exact(4).map(|p| 0.114 * f32::from(p[0]) + 0.587 * f32::from(p[1]) + 0.299 * f32::from(p[2])).collect();
        Self { w, h, px }
    }
}

/// Shrinks BGRA pixels (top-down rows) by the smallest whole factor that brings both sides down to
/// `max_side`, averaging each factor×factor block (a partial block at the right/bottom edge is
/// dropped). Returns the new width, height and pixels; `None` when the image already fits (or
/// `max_side` is 0 / the buffer does not match `w × h`).
///
/// Windows OCR refuses images larger than `OcrEngine.MaxImageDimension` on either side (read at run
/// time; typically 2600 px), so a 4K or ultra-wide region is shrunk before recognition instead of failing.
pub fn shrink_bgra(w: usize, h: usize, bgra: &[u8], max_side: usize) -> Option<(usize, usize, Vec<u8>)> {
    if max_side == 0 || (w <= max_side && h <= max_side) || bgra.len() != w * h * 4 {
        return None;
    }
    let k = w.max(h).div_ceil(max_side);
    let (nw, nh) = ((w / k).max(1), (h / k).max(1));
    let (bw, bh) = (k.min(w), k.min(h));
    let n = u32::try_from(bw * bh).unwrap_or(u32::MAX).max(1);
    let mut out = vec![0u8; nw * nh * 4];
    for ny in 0..nh {
        for nx in 0..nw {
            let mut sum = [0u32; 4];
            for y in ny * bh..ny * bh + bh {
                let row = &bgra[(y * w + nx * bw) * 4..(y * w + nx * bw + bw) * 4];
                for p in row.chunks_exact(4) {
                    for (s, v) in sum.iter_mut().zip(p) {
                        *s += u32::from(*v);
                    }
                }
            }
            let o = (ny * nw + nx) * 4;
            for (dst, s) in out[o..o + 4].iter_mut().zip(sum) {
                *dst = u8::try_from(s / n).unwrap_or(u8::MAX);
            }
        }
    }
    Some((nw, nh, out))
}

/// Decodes a PNG stream as grayscale (alpha ignored). With `max_side`, larger images are refused
/// from the header alone, before any pixel buffer is allocated.
fn decode_png<R: std::io::Read>(source: R, max_side: Option<u32>) -> Result<(Gray, Option<Tint>), BackendError> {
    let mut decoder = png::Decoder::new(source);
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().map_err(|e| BackendError::action(format!("invalid PNG: {e}")))?;
    if let Some(max) = max_side {
        let info = reader.info();
        if info.width > max || info.height > max {
            return Err(BackendError::new(
                ErrorCategory::Validation,
                format!("the image is {}x{} px; the largest allowed is {max}x{max}", info.width, info.height),
            ));
        }
    }
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let frame = reader.next_frame(&mut buf).map_err(|e| BackendError::action(format!("invalid PNG: {e}")))?;
    let (w, h) = (usize::try_from(frame.width).unwrap_or(0), usize::try_from(frame.height).unwrap_or(0));
    let channels = frame.color_type.samples();
    let data = &buf[..frame.buffer_size()];
    let px: Vec<f32> = match channels {
        1 | 2 => data.chunks_exact(channels).map(|p| f32::from(p[0])).collect(),
        _ => data.chunks_exact(channels).map(|p| 0.299 * f32::from(p[0]) + 0.587 * f32::from(p[1]) + 0.114 * f32::from(p[2])).collect(),
    };
    if w == 0 || h == 0 || px.len() != w * h {
        return Err(BackendError::action("template image is empty"));
    }
    // Not of a grey picture (it says nothing about colour), nor of one with see-through parts (theirs means nothing).
    let opaque = channels == 3 || (channels == 4 && data.chunks_exact(4).all(|p| p[3] == 255));
    let tint = opaque.then(|| Tint::of(data.chunks_exact(channels).map(|p| [p[0], p[1], p[2]])));
    Ok((Gray { w, h, px }, tint))
}

/// Mean colour of a picture apart from its brightness (red and blue less luma), and the spread of its brightness.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Tint {
    red: f64,
    blue: f64,
    spread: f64,
}

/// Mean colours further apart than this are clearly different (0–255 per axis). A blue and a grey button are about 120
/// apart; the fringes of ClearType cancel out, and a button under the pointer moves by 10 to 30.
const TINT_LIMIT: f64 = 45.0;
/// A picture whose light and dark are this many times weaker or stronger is another state of it: the grey text of a
/// switched-off button. Themes and the pointer over it stay well within.
const SPREAD_LIMIT: f64 = 2.8;

impl Tint {
    fn of(pixels: impl Iterator<Item = [u8; 3]>) -> Self {
        let (mut n, mut red, mut blue, mut sum, mut squares) = (0.0f64, 0.0, 0.0, 0.0, 0.0);
        for [r, g, b] in pixels {
            let (r, g, b) = (f64::from(r), f64::from(g), f64::from(b));
            let y = 0.299 * r + 0.587 * g + 0.114 * b;
            n += 1.0;
            red += r - y;
            blue += b - y;
            sum += y;
            squares += y * y;
        }
        let n = n.max(1.0);
        Self { red: red / n, blue: blue / n, spread: (squares / n - (sum / n).powi(2)).max(0.0).sqrt() }
    }

    /// The same thing as far as colours tell; true in case of doubt.
    fn like(&self, other: &Self) -> bool {
        let (weak, strong) = (self.spread.min(other.spread), self.spread.max(other.spread));
        (self.red - other.red).hypot(self.blue - other.blue) <= TINT_LIMIT && strong <= weak * SPREAD_LIMIT
    }
}

/// Loads a PNG file with its colours, for [`find_picture`].
pub fn load_picture(path: &Path) -> Result<(Gray, Option<Tint>), BackendError> {
    let file = std::fs::File::open(path)
        .map_err(|e| BackendError::new(ErrorCategory::Target, format!("template image {} not found: {e}", path.display())))?;
    decode_png(std::io::BufReader::new(file), None)
}

/// [`find_template`] in BGRA pixels (top-down rows, `w` wide) that leaves out places of a clearly different colour.
pub fn find_picture(
    w: usize,
    h: usize,
    bgra: &[u8],
    (tpl, tint): &(Gray, Option<Tint>),
    control: &RunControl,
) -> Result<Option<(usize, usize, f32)>, BackendError> {
    search(&Gray::from_bgra(w, h, bgra), tpl, control, &|x, y| {
        let Some(tint) = tint else { return true };
        let rows = (y..y + tpl.h).flat_map(|row| bgra[(row * w + x) * 4..(row * w + x + tpl.w) * 4].chunks_exact(4));
        tint.like(&Tint::of(rows.map(|p| [p[2], p[1], p[0]])))
    })
}

/// Loads a PNG file as grayscale (alpha ignored).
pub fn load_png(path: &Path) -> Result<Gray, BackendError> {
    load_picture(path).map(|(gray, _)| gray)
}

/// Checks that `bytes` are a PNG the template search can use, at most `max_side` px wide and
/// high, and returns its size. Imported template images go through this, so a broken or
/// oversized file is refused when it is added instead of failing a run later.
pub fn check_png(bytes: &[u8], max_side: u32) -> Result<(u32, u32), BackendError> {
    let (g, _) = decode_png(bytes, Some(max_side))?;
    Ok((u32::try_from(g.w).unwrap_or(u32::MAX), u32::try_from(g.h).unwrap_or(u32::MAX)))
}

/// Decodes a small PNG held in memory (at most `max_side` px wide and high) as grayscale.
pub(crate) fn png_gray(bytes: &[u8], max_side: u32) -> Result<Gray, BackendError> {
    decode_png(bytes, Some(max_side)).map(|(gray, _)| gray)
}

fn downscale(g: &Gray, s: usize) -> Gray {
    if s <= 1 {
        return g.clone();
    }
    let (w, h) = (g.w / s, g.h / s);
    let mut px = vec![0f32; w * h];
    #[allow(clippy::cast_precision_loss)]
    let area = (s * s) as f32;
    for y in 0..h {
        for x in 0..w {
            let mut acc = 0f32;
            for dy in 0..s {
                let row = (y * s + dy) * g.w;
                for dx in 0..s {
                    acc += g.px[row + x * s + dx];
                }
            }
            px[y * w + x] = acc / area;
        }
    }
    Gray { w, h, px }
}

/// The template with its mean removed, and its norm. Sums are `f64`: over a bright 200×120 template an `f32` sum
/// of squares is off by more than the whole contrast of pale lines on white, which were then never found.
fn zero_mean(t: &Gray) -> (Vec<f64>, f64) {
    #[allow(clippy::cast_precision_loss)]
    let mean = t.px.iter().map(|v| f64::from(*v)).sum::<f64>() / t.px.len().max(1) as f64;
    let z: Vec<f64> = t.px.iter().map(|v| f64::from(*v) - mean).collect();
    let norm = z.iter().map(|v| v * v).sum::<f64>().sqrt();
    (z, norm)
}

/// Zero-mean NCC of the template (pre-centred `tz`, norm `tn`) at (x, y).
fn ncc_at(img: &Gray, tw: usize, th: usize, tz: &[f64], tn: f64, x: usize, y: usize) -> f32 {
    #[allow(clippy::cast_precision_loss)]
    let n = (tw * th) as f64;
    let (mut sum, mut sum_sq, mut cross) = (0f64, 0f64, 0f64);
    for ty in 0..th {
        let row = (y + ty) * img.w + x;
        let trow = ty * tw;
        for tx in 0..tw {
            let v = f64::from(img.px[row + tx]);
            sum += v;
            sum_sq += v * v;
            cross += v * tz[trow + tx];
        }
    }
    let var = (sum_sq - sum * sum / n).max(0.0);
    if var < 1e-3 || tn < 1e-3 {
        return 0.0;
    }
    #[allow(clippy::cast_possible_truncation)]
    let score = (cross / (var.sqrt() * tn)) as f32;
    score
}

/// Best match of `tpl` inside `img`: top-left position and score.
///
/// A full-screen search can take a while, so the run is checked once per row and
/// [`BackendError::aborted`] is returned as soon as it is stopped or the step's deadline passes.
pub fn find_template(img: &Gray, tpl: &Gray, control: &RunControl) -> Result<Option<(usize, usize, f32)>, BackendError> {
    search(img, tpl, control, &|_, _| true)
}

/// Pixels of a template looked at first ([`probe`]) …
const PROBES: usize = 64;
/// … and the most places where the whole of it is compared after that.
const PROBED: usize = 2000;

/// The most telling pixels of a template, spread over it: the lightest and the darkest of each of a grid of cells.
fn probe(tpl: &Gray) -> Vec<(usize, usize)> {
    if tpl.w * tpl.h <= PROBES {
        return (0..tpl.w * tpl.h).map(|i| (i % tpl.w, i / tpl.w)).collect();
    }
    // Cells about as wide as high, half as many as pixels are wanted.
    let rows = (1..=PROBES / 2).filter(|r| PROBES / 2 % r == 0 && *r <= tpl.h && PROBES / 2 / r <= tpl.w);
    let rows = rows.min_by_key(|r| (tpl.w * r * r * 2).abs_diff(tpl.h * PROBES)).unwrap_or(1);
    let columns = (PROBES / 2 / rows).min(tpl.w);
    let mut out = Vec::with_capacity(PROBES);
    for r in 0..rows {
        for c in 0..columns {
            let xs = c * tpl.w / columns..(c + 1) * tpl.w / columns;
            let cell = (r * tpl.h / rows..(r + 1) * tpl.h / rows).flat_map(|y| xs.clone().map(move |x| (x, y)));
            let at = |p: &(usize, usize)| tpl.px[p.1 * tpl.w + p.0];
            let (dark, light) = (cell.clone().min_by(|a, b| at(a).total_cmp(&at(b))), cell.max_by(|a, b| at(a).total_cmp(&at(b))));
            out.extend(dark);
            out.extend(light.filter(|l| dark != Some(*l)));
        }
    }
    out
}

/// Candidates at full size from a few pixels each. A picture less than 16 px high (a word, a menu entry) cannot be made
/// smaller for the first look, and comparing all of it everywhere took seconds.
fn probe_candidates(img: &Gray, tpl: &Gray, z: &[f64], norm: f64, control: &RunControl) -> Result<Vec<(f32, usize, usize)>, BackendError> {
    let points = probe(tpl);
    let few = Gray { w: points.len(), h: 1, px: points.iter().map(|(x, y)| tpl.px[y * tpl.w + x]).collect() };
    let (pz, pn) = zero_mean(&few);
    #[allow(clippy::cast_possible_truncation)]
    let probes: Vec<(usize, f32)> = points.iter().zip(&pz).map(|((x, y), v)| (y * img.w + x, *v as f32)).collect();
    #[allow(clippy::cast_precision_loss, clippy::cast_possible_truncation)]
    let (n, pn) = (probes.len() as f32, pn as f32);
    if pn < 1e-3 {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for y in 0..=img.h - tpl.h {
        if control.interrupted() {
            return Err(BackendError::aborted());
        }
        for x in 0..=img.w - tpl.w {
            let at = &img.px[y * img.w + x..];
            let (mut sum, mut squares, mut cross) = (0f32, 0f32, 0f32);
            for (o, z) in &probes {
                let v = at[*o];
                sum += v;
                squares += v * v;
                cross += v * z;
            }
            let var = squares - sum * sum / n;
            if cross > 0.0 && var > 1.0 && cross * cross > 0.16 * var * pn * pn {
                out.push((cross / (var.sqrt() * pn), x, y));
            }
        }
    }
    // The few pixels only choose; the whole picture gives the order.
    if out.len() > PROBED {
        out.select_nth_unstable_by(PROBED, |a, b| b.0.total_cmp(&a.0));
        out.truncate(PROBED);
    }
    for (i, (score, x, y)) in out.iter_mut().enumerate() {
        if i % 64 == 0 && control.interrupted() {
            return Err(BackendError::aborted());
        }
        *score = ncc_at(img, tpl.w, tpl.h, z, norm, *x, *y);
    }
    Ok(out)
}

fn search(
    img: &Gray,
    tpl: &Gray,
    control: &RunControl,
    accept: &dyn Fn(usize, usize) -> bool,
) -> Result<Option<(usize, usize, f32)>, BackendError> {
    if tpl.w > img.w || tpl.h > img.h || tpl.w == 0 || tpl.h == 0 {
        return Ok(None);
    }
    let (z, n) = zero_mean(tpl);
    let mut s = (tpl.w.min(tpl.h) / 8).clamp(1, 4);
    // Pixels to look at when every place is compared at 1/s of the size, against a few pixels at full size.
    let small = (img.w / s) * (img.h / s) * (tpl.w / s) * (tpl.h / s);
    let mut candidates: Vec<(f32, usize, usize)> = Vec::new();
    if small > 2 * PROBES * img.w * img.h {
        s = 1;
        candidates = probe_candidates(img, tpl, &z, n, control)?;
    } else {
        let (ci, ct) = (downscale(img, s), downscale(tpl, s));
        let (cz, cn) = zero_mean(&ct);
        for y in 0..=(ci.h.saturating_sub(ct.h)) {
            if control.interrupted() {
                return Err(BackendError::aborted());
            }
            for x in 0..=(ci.w.saturating_sub(ct.w)) {
                let score = ncc_at(&ci, ct.w, ct.h, &cz, cn, x, y);
                if score > 0.4 {
                    candidates.push((score, x, y));
                }
            }
        }
    }
    candidates.sort_by(|a, b| b.0.total_cmp(&a.0));
    let r = 2 * s;
    // Refining covers two coarse cells around a candidate, so its direct neighbours add nothing: without this the
    // few places went to one look-alike and its neighbours, and an icon among similar ones was missed. Small
    // templates can afford more places; the work stays bounded for large ones.
    let places = (60_000_000 / (tpl.w * tpl.h * (2 * r + 1).pow(2))).clamp(8, 32);
    let mut picked: Vec<(usize, usize)> = Vec::with_capacity(places);
    for (_, x, y) in candidates {
        if picked.iter().all(|(px, py)| px.abs_diff(x) > 1 || py.abs_diff(y) > 1) {
            picked.push((x, y));
            if picked.len() == places {
                break;
            }
        }
    }
    let mut best: Option<(usize, usize, f32)> = None;
    for (cx, cy) in picked {
        // An exact copy was found: nothing can beat it.
        if best.is_some_and(|b| b.2 > 0.9999) {
            break;
        }
        let (fx, fy) = (cx * s, cy * s);
        let mut here: Option<(usize, usize, f32)> = None;
        for y in fy.saturating_sub(r)..=(fy + r).min(img.h - tpl.h) {
            if control.interrupted() {
                return Err(BackendError::aborted());
            }
            for x in fx.saturating_sub(r)..=(fx + r).min(img.w - tpl.w) {
                let score = ncc_at(img, tpl.w, tpl.h, &z, n, x, y);
                if here.map_or(true, |b| score > b.2) {
                    here = Some((x, y, score));
                }
            }
        }
        if let Some(h) = here.filter(|h| best.map_or(true, |b| h.2 > b.2) && accept(h.0, h.1)) {
            best = Some(h);
        }
    }
    Ok(best)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shrinks_large_captures_for_ocr() {
        // Fits already: untouched.
        assert!(shrink_bgra(2600, 10, &vec![0; 2600 * 10 * 4], 2600).is_none());
        // 3840×2160 (4K) → factor 2 → 1920×1080; 5120×1440 (super ultra-wide) → factor 2 → 2560×720.
        let (w, h, px) = shrink_bgra(3840, 2160, &vec![7; 3840 * 2160 * 4], 2600).expect("4K is too large for OCR");
        assert_eq!((w, h, px.len()), (1920, 1080, 1920 * 1080 * 4));
        assert!(px.iter().all(|v| *v == 7));
        let (w, h, _) = shrink_bgra(5120, 1440, &vec![0; 5120 * 1440 * 4], 2600).expect("too wide");
        assert_eq!((w, h), (2560, 720));
        let (w, h, _) = shrink_bgra(7681, 20, &vec![0; 7681 * 20 * 4], 2600).expect("too wide");
        assert_eq!((w, h), (2560, 6));
        // Each output pixel averages its block, channel by channel.
        let src: Vec<u8> = [[0u8, 10, 100, 255], [20, 30, 200, 255], [40, 50, 0, 255], [60, 70, 100, 255]].concat();
        let (w, h, px) = shrink_bgra(2, 2, &src, 1).expect("2×2 → 1×1");
        assert_eq!((w, h), (1, 1));
        assert_eq!(px, vec![30, 40, 100, 255]);
        // A mismatched buffer is left alone.
        assert!(shrink_bgra(4, 4, &[0; 8], 2).is_none());
    }

    fn pattern(w: usize, h: usize, seed: u32) -> Gray {
        let mut s = seed;
        let px = (0..w * h)
            .map(|_| {
                s = s.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                f32::from(u8::try_from(s >> 24).unwrap_or(0))
            })
            .collect();
        Gray { w, h, px }
    }

    #[test]
    fn finds_a_planted_template() {
        let mut img = pattern(320, 200, 7);
        let tpl = pattern(40, 24, 99);
        let (ox, oy) = (213, 141);
        for y in 0..tpl.h {
            for x in 0..tpl.w {
                img.px[(oy + y) * img.w + ox + x] = tpl.px[y * tpl.w + x];
            }
        }
        let (x, y, score) = find_template(&img, &tpl, &RunControl::new()).expect("not stopped").expect("found");
        assert_eq!((x, y), (ox, oy));
        assert!(score > 0.99, "score {score}");
    }

    #[test]
    fn rejects_absent_templates() {
        let img = pattern(200, 120, 3);
        let tpl = pattern(32, 32, 1234);
        let c = RunControl::new();
        assert!(find_template(&img, &tpl, &c).expect("not stopped").map_or(true, |(_, _, s)| s < 0.9));
        assert!(find_template(&tpl, &img, &c).expect("not stopped").is_none());
    }

    fn png_bytes(w: u32, h: u32) -> Vec<u8> {
        let mut out = Vec::new();
        let mut enc = png::Encoder::new(&mut out, w, h);
        enc.set_color(png::ColorType::Grayscale);
        enc.set_depth(png::BitDepth::Eight);
        let mut writer = enc.write_header().expect("header");
        writer.write_image_data(&vec![128u8; (w * h) as usize]).expect("pixels");
        writer.finish().expect("finish");
        out
    }

    #[test]
    fn check_png_accepts_usable_images_only() {
        let png = png_bytes(12, 7);
        assert_eq!(check_png(&png, 4096).expect("valid"), (12, 7));
        let e = check_png(&png, 8).expect_err("too wide");
        assert_eq!(e.category, Some(ErrorCategory::Validation));
        assert!(check_png(b"not a png", 4096).is_err());
        // A truncated file has a valid header but no complete image.
        assert!(check_png(&png[..png.len() - 20], 4096).is_err());
    }

    #[test]
    fn stops_when_the_run_is_stopped() {
        let img = pattern(320, 200, 7);
        let tpl = pattern(40, 24, 99);
        let run = crate::FlowRun::new(
            crate::schema::parse_flow(&serde_json::json!({
                "schemaVersion": "1.0", "id": "f_test", "name": "t", "steps": [],
                "createdAt": "2026-10-19T00:00:00.000Z", "updatedAt": "2026-10-19T00:00:00.000Z"
            }))
            .expect("flow"),
            Box::new(crate::MockBackend::new(crate::schema::Platform::Windows)),
            crate::RunOptions::default(),
        );
        let handle = run.handle();
        handle.stop("test");
        let e = find_template(&img, &tpl, handle.control()).expect_err("aborted");
        assert!(e.aborted);
    }

    #[test]
    fn stops_when_the_step_deadline_passed() {
        let img = pattern(320, 200, 7);
        let tpl = pattern(40, 24, 99);
        let control = RunControl::new();
        // Far in the future: the search runs to its end.
        control.arm_deadline(Some(std::time::Instant::now() + std::time::Duration::from_secs(3600)));
        assert!(!control.interrupted());
        assert!(find_template(&img, &tpl, &control).is_ok());
        // Already passed: the first row gives up, and it is a timeout rather than a stop.
        control.arm_deadline(Some(std::time::Instant::now()));
        let e = find_template(&img, &tpl, &control).expect_err("pre-empted");
        assert!(e.aborted);
        assert!(control.timed_out() && !control.is_stopped());
        // Disarmed again: nothing interrupts.
        control.arm_deadline(None);
        assert!(!control.interrupted());
        assert!(find_template(&img, &tpl, &control).is_ok());
    }

    /// Pseudo-random icon: `strokes` one-pixel lines of `fg` on `bg`.
    fn drawing(seed: &mut u32, w: usize, h: usize, bg: f32, fg: f32, strokes: usize) -> Gray {
        let mut next = |n: usize| {
            *seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (*seed >> 8) as usize % n
        };
        let mut px = vec![bg; w * h];
        for _ in 0..strokes {
            let (mut x, mut y, dir, len) = (next(w), next(h), next(3), 4 + next(h));
            for _ in 0..len {
                if x < w && y < h {
                    px[y * w + x] = fg;
                }
                x += usize::from(dir != 1);
                y += usize::from(dir != 0);
            }
        }
        Gray { w, h, px }
    }

    fn paste(img: &mut Gray, tpl: &Gray, x: usize, y: usize) {
        for row in 0..tpl.h {
            let at = (y + row) * img.w + x;
            img.px[at..at + tpl.w].copy_from_slice(&tpl.px[row * tpl.w..(row + 1) * tpl.w]);
        }
    }

    #[test]
    fn finds_pale_lines_on_white() {
        let mut seed = 7;
        let mut img = drawing(&mut seed, 500, 300, 255.0, 247.0, 12);
        let tpl = drawing(&mut seed, 200, 120, 255.0, 247.0, 6);
        paste(&mut img, &tpl, 131, 77);
        let (x, y, score) = find_template(&img, &tpl, &RunControl::new()).expect("not stopped").expect("found");
        assert_eq!((x, y), (131, 77));
        assert!((0.99..=1.001).contains(&score), "score {score}");
    }

    #[test]
    fn finds_one_icon_among_many_similar_ones() {
        let mut found = 0;
        for i in 0..20u32 {
            let mut seed = i * 977 + 5;
            let mut img = drawing(&mut seed, 480, 320, 40.0, 220.0, 20);
            for k in 0..40 {
                let other = drawing(&mut seed, 32, 32, 40.0, 220.0, 8);
                paste(&mut img, &other, (k % 10) * 47 + 3, (k / 10) * 60 + 5);
            }
            let tpl = drawing(&mut seed, 32, 32, 40.0, 220.0, 8);
            paste(&mut img, &tpl, 222, 271);
            if let Some((222, 271, _)) = find_template(&img, &tpl, &RunControl::new()).expect("not stopped") {
                found += 1;
            }
        }
        assert_eq!(found, 20);
    }

    /// A button with a word on it as BGRA, in the colours of `bg` and `fg`; `mix` changes each pixel.
    fn button(bg: [u8; 3], fg: [u8; 3], mix: impl Fn(usize, usize, [u8; 3]) -> [u8; 3]) -> Vec<u8> {
        let mut seed = 77;
        let word = drawing(&mut seed, 60, 14, 0.0, 1.0, 14);
        let mut out = Vec::new();
        for y in 0..30 {
            for x in 0..90 {
                let ink = (15..75).contains(&x) && (8..22).contains(&y) && word.px[(y - 8) * 60 + x - 15] > 0.5;
                let [r, g, b] = mix(x, y, if ink { fg } else { bg });
                out.extend([b, g, r, 255]);
            }
        }
        out
    }

    /// A page of `bg` with the given 90×30 pictures on it, 150 px apart.
    fn page(bg: [u8; 3], pictures: &[&[u8]]) -> (usize, usize, Vec<u8>) {
        let (w, h) = (640, 200);
        let mut px: Vec<u8> = (0..w * h).flat_map(|_| [bg[2], bg[1], bg[0], 255]).collect();
        for (i, p) in pictures.iter().enumerate() {
            for (y, row) in p.chunks_exact(90 * 4).enumerate() {
                let at = ((60 + y) * w + 31 + i * 150) * 4;
                px[at..at + row.len()].copy_from_slice(row);
            }
        }
        (w, h, px)
    }

    fn as_picture(bgra: &[u8]) -> (Gray, Option<Tint>) {
        (Gray::from_bgra(90, 30, bgra), Some(Tint::of(bgra.chunks_exact(4).map(|p| [p[2], p[1], p[0]]))))
    }

    fn place(bg: [u8; 3], pictures: &[&[u8]], tpl: &(Gray, Option<Tint>)) -> Option<usize> {
        let (w, h, px) = page(bg, pictures);
        let (x, _, score) = find_picture(w, h, &px, tpl, &RunControl::new()).expect("not stopped")?;
        (score >= 0.9).then_some((x - 31) / 150)
    }

    #[test]
    fn a_picture_is_not_found_in_a_clearly_different_colour() {
        let (white, plain) = ([255, 255, 255], |_, _, c| c);
        let blue = button([0, 95, 184], white, plain);
        let off = button([200, 200, 200], [230, 230, 230], plain);
        let black = button([225, 225, 225], [0, 0, 0], plain);
        let faded = button([204, 204, 204], [131, 131, 131], plain);
        assert_eq!(place(white, &[&blue], &as_picture(&blue)), Some(0));
        for other in [&off, &button([196, 43, 28], white, plain), &button([16, 124, 16], white, plain)] {
            assert_eq!(place(white, &[other], &as_picture(&blue)), None);
            // Both ways round, and the right one is found behind the wrong one.
            assert_eq!(place(white, &[&blue], &as_picture(other)), None);
            assert_eq!(place(white, &[other, &blue], &as_picture(&blue)), Some(1));
        }
        // A switched-off button without any colour: only its text is weaker.
        assert_eq!(place(white, &[&faded], &as_picture(&black)), None);
        assert_eq!(place(white, &[&faded, &black], &as_picture(&black)), Some(1));
        assert_eq!(place(white, &[&black, &faded], &as_picture(&faded)), Some(1));
        // A grey picture, or one with see-through parts, says nothing about colour: as before.
        assert_eq!(place(white, &[&off], &(as_picture(&blue).0, None)), Some(0));
    }

    #[test]
    fn a_picture_is_still_found_as_screens_differ() {
        let white = [255, 255, 255];
        let blue = button([0, 95, 184], white, |_, _, c| c);
        let black = button([240, 240, 240], [0, 0, 0], |_, _, c| c);
        let up = |c: [u8; 3], d: [i32; 3]| [0, 1, 2].map(|i| u8::try_from((i32::from(c[i]) + d[i]).clamp(0, 255)).unwrap_or(0));
        // Under the pointer, pressed, another blue, a filter for the evening, a darker or paler screen.
        for (i, shown) in [
            button([25, 110, 200], white, |_, _, c| c),
            button([0, 75, 150], [220, 230, 240], |_, _, c| c),
            button([0, 120, 215], white, |_, _, c| c),
            button([37, 99, 235], white, |_, _, c| c),
            button([0, 95, 184], white, |_, _, c| up(c, [0, -12, -45])),
            button([0, 95, 184], white, |_, _, [r, g, b]| [r / 4 * 3, g / 4 * 3, b / 4 * 3]),
        ]
        .iter()
        .enumerate()
        {
            assert_eq!(place(white, &[shown], &as_picture(&blue)), Some(0), "blue {i}");
        }
        for (i, shown) in [
            // The pointer over it (light blue), pressed, text of a window in the background.
            button([229, 241, 251], [0, 0, 0], |_, _, c| c),
            button([204, 228, 247], [0, 0, 0], |_, _, c| c),
            button([243, 243, 243], [140, 140, 140], |_, _, c| c),
            // ClearType: coloured fringes left and right of the strokes.
            button([240, 240, 240], [0, 0, 0], |x, _, c| if c[0] == 0 { [[70, 0, 0], [0, 0, 70]][x % 2] } else { c }),
        ]
        .iter()
        .enumerate()
        {
            assert_eq!(place(white, &[shown], &as_picture(&black)), Some(0), "black {i}");
        }
    }

    #[test]
    fn finds_a_line_of_text_at_once() {
        let (w, h) = (1920, 1080);
        let mut seed = 5u32;
        let mut next = || {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 24) as usize
        };
        let mut img = Gray { w, h, px: vec![250.0; w * h] };
        for y in (0..h).filter(|y| y % 20 < 12) {
            for x in 0..w {
                if next() < 90 {
                    img.px[y * w + x] = 40.0;
                }
            }
        }
        for (tw, th, x, y) in [(300, 15, 1221, 783), (120, 9, 7, 1001), (600, 15, 3, 0), (13, 60, 1900, 511), (40, 12, 1880, 1068)] {
            // As another renderer draws it: a little paler, a little noise.
            let px = (0..tw * th).map(|i| img.px[(y + i / tw) * w + x + i % tw] * 0.9 + 10.0 + [0.0, 12.0, 25.0][i % 3]).collect();
            let started = std::time::Instant::now();
            let found = find_template(&img, &Gray { w: tw, h: th, px }, &RunControl::new()).expect("not stopped").expect("found");
            assert_eq!((found.0, found.1), (x, y), "{tw}x{th}");
            assert!(found.2 > 0.9, "{tw}x{th}: {}", found.2);
            // 6 to 10 s before in an optimised build, minutes in this one.
            assert!(started.elapsed().as_secs() < 30, "{tw}x{th}: {:?}", started.elapsed());
        }
    }
}
