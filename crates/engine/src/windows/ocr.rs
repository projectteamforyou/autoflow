//! Text recognition with the built-in `Windows.Media.Ocr` engine (user profile languages).

use super::capture::capture;
use crate::actions::run_interruptible;
use crate::engine::{BackendError, ErrorCategory, RunControl};
use crate::imagematch::shrink_bgra;
use ::windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
use ::windows::Media::Ocr::OcrEngine;
use ::windows::Storage::Streams::DataWriter;
use ::windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

/// Recognises text in a screen rectangle (physical pixels). Lines are joined with `\n`.
///
/// Recognition runs on a helper thread and is raced against the run's stop signal (like
/// `http_action`): `RecognizeAsync().get()` has no cancellation, so Stop would otherwise wait for
/// the whole page to be recognised.
pub fn recognize(x: i32, y: i32, w: i32, h: i32, control: &RunControl) -> Result<String, BackendError> {
    run_interruptible(control, move || recognize_blocking(x, y, w, h))
}

fn recognize_blocking(x: i32, y: i32, w: i32, h: i32) -> Result<String, BackendError> {
    let shot = capture(x, y, w, h)?;
    let env = |what: &str, e: ::windows::core::Error| BackendError::new(ErrorCategory::Environment, format!("{what}: {e}"));
    // SAFETY: COM/WinRT initialisation for this thread (idempotent).
    let _hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    // The engine refuses bitmaps larger than MaxImageDimension (typically 2600 px) on either side: a 4K or
    // ultra-wide region is shrunk to fit rather than failing the step.
    let max_side = OcrEngine::MaxImageDimension().ok().and_then(|m| usize::try_from(m).ok()).filter(|m| *m > 0).unwrap_or(2600);
    let (bw, bh, pixels) = match shrink_bgra(shot.w, shot.h, &shot.bgra, max_side) {
        Some((sw, sh, px)) => (sw, sh, std::borrow::Cow::Owned(px)),
        None => (shot.w, shot.h, std::borrow::Cow::Borrowed(&shot.bgra[..])),
    };
    let (bw, bh) = (i32::try_from(bw).unwrap_or(w), i32::try_from(bh).unwrap_or(h));
    let writer = DataWriter::new().map_err(|e| env("OCR buffer", e))?;
    writer.WriteBytes(&pixels).map_err(|e| env("OCR buffer", e))?;
    let buffer = writer.DetachBuffer().map_err(|e| env("OCR buffer", e))?;
    let bitmap = SoftwareBitmap::CreateCopyFromBuffer(&buffer, BitmapPixelFormat::Bgra8, bw, bh).map_err(|e| env("OCR bitmap", e))?;
    let engine = OcrEngine::TryCreateFromUserProfileLanguages()
        // Windows returns null (an "operation completed successfully" error) when there is none.
        .map_err(|_| {
            BackendError::new(ErrorCategory::Environment, "no OCR language is installed (Settings › Time & language › Language)")
        })?;
    let result = engine.RecognizeAsync(&bitmap).and_then(|op| op.get()).map_err(|e| env("text recognition failed", e))?;
    let mut lines = Vec::new();
    if let Ok(list) = result.Lines() {
        for line in list {
            if let Ok(t) = line.Text() {
                lines.push(join_cjk(&t.to_string()));
            }
        }
    }
    if lines.is_empty() {
        return Ok(result.Text().map(|t| join_cjk(&t.to_string())).unwrap_or_default());
    }
    Ok(lines.join("\n"))
}

/// Scripts written without spaces between words: kana, Han ideographs and their punctuation. Hangul is
/// not one of them (Korean separates words with spaces).
fn unspaced(c: char) -> bool {
    matches!(c, '\u{3001}'..='\u{30FF}' | '\u{31F0}'..='\u{31FF}' | '\u{3400}'..='\u{4DBF}' | '\u{4E00}'..='\u{9FFF}'
        | '\u{F900}'..='\u{FAFF}' | '\u{FF01}'..='\u{FF9F}' | '\u{20000}'..='\u{3FFFF}')
}

/// Drops the spaces Windows OCR puts between Japanese and Chinese characters: it reports each one as a
/// word of its own ("設 定"), so searching the text for "設定" would never match.
fn join_cjk(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        let between = c == ' ' && out.chars().next_back().is_some_and(unspaced) && chars.peek().copied().is_some_and(unspaced);
        if !between {
            out.push(c);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::join_cjk;

    #[test]
    fn spaces_between_cjk_characters_are_dropped() {
        assert_eq!(join_cjk("設 定 を 開 く 。"), "設定を開く。");
        assert_eq!(join_cjk("登 录 失 败"), "登录失败");
        assert_eq!(join_cjk("第 3 章 Windows の 設 定"), "第 3 章 Windows の設定");
    }

    #[test]
    fn words_in_other_scripts_keep_their_spaces() {
        assert_eq!(join_cjk("설정을 열어 주세요"), "설정을 열어 주세요");
        assert_eq!(join_cjk("Hello big world"), "Hello big world");
        assert_eq!(join_cjk(""), "");
    }
}
