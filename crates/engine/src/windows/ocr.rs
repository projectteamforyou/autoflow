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
        .map_err(|e| env("no OCR language is installed (Settings › Time & language › Language)", e))?;
    let result = engine.RecognizeAsync(&bitmap).and_then(|op| op.get()).map_err(|e| env("text recognition failed", e))?;
    let mut lines = Vec::new();
    if let Ok(list) = result.Lines() {
        for line in list {
            if let Ok(t) = line.Text() {
                lines.push(t.to_string());
            }
        }
    }
    if lines.is_empty() {
        return Ok(result.Text().map(|t| t.to_string()).unwrap_or_default());
    }
    Ok(lines.join("\n"))
}
