//! The clipboard: reading and writing text, and giving back what the user had copied before a run used it ([`Keep`]).

use crate::actions::run_interruptible;
use crate::engine::{BackendError, ErrorCategory, RunControl};
use ::windows::core::w;
use ::windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL};
use ::windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, EnumClipboardFormats, GetClipboardData, GetClipboardSequenceNumber, OpenClipboard,
    RegisterClipboardFormatW, SetClipboardData,
};
use ::windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE};
use ::windows::Win32::System::Ole::{CF_DIB, CF_DIBV5, CF_HDROP, CF_LOCALE, CF_UNICODETEXT};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

/// Holds the clipboard open; closes it on drop.
struct Open;

impl Open {
    fn acquire() -> Result<Self, BackendError> {
        // Another app may hold the clipboard briefly; retry for ~500 ms.
        for _ in 0..25 {
            // SAFETY: no owner window; paired with CloseClipboard in Drop.
            if unsafe { OpenClipboard(None) }.is_ok() {
                return Ok(Open);
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        Err(BackendError::new(ErrorCategory::Environment, "the clipboard is busy (another app is using it)"))
    }

    fn clear(&self) -> Result<(), BackendError> {
        // SAFETY: the clipboard is open.
        unsafe { EmptyClipboard() }.map_err(|e| failed("cannot clear the clipboard", &e))
    }

    /// Adds `bytes` in one format.
    fn put(&self, format: u32, bytes: &[u8]) -> Result<(), BackendError> {
        // SAFETY: the clipboard is open; the allocation is sized for `bytes` and ownership passes
        // to the system on a successful SetClipboardData.
        unsafe {
            let hg = GlobalAlloc(GMEM_MOVEABLE, bytes.len().max(1)).map_err(|e| failed("out of memory", &e))?;
            let p = GlobalLock(hg).cast::<u8>();
            if p.is_null() {
                let _freed = GlobalFree(Some(hg));
                return Err(BackendError::new(ErrorCategory::Environment, "cannot lock clipboard memory"));
            }
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), p, bytes.len());
            let _unlocked = GlobalUnlock(hg);
            if let Err(e) = SetClipboardData(format, Some(HANDLE(hg.0))) {
                // Ownership did not pass to the system; free the allocation ourselves.
                let _freed = GlobalFree(Some(hg));
                return Err(failed("cannot write the clipboard", &e));
            }
        }
        Ok(())
    }

    /// A copy of what is there in one format, unless it is larger than `max`.
    fn bytes(&self, format: u32, max: usize) -> Bytes {
        // SAFETY: the clipboard is open; the handle is locked only while copying `GlobalSize` bytes out of it. Only
        // asked for formats that are global memory ([`Formats`]).
        unsafe {
            let Ok(h) = GetClipboardData(format) else { return Bytes::None };
            let hg = HGLOBAL(h.0);
            let len = GlobalSize(hg);
            if len > max {
                return Bytes::TooLarge;
            }
            let p = GlobalLock(hg).cast::<u8>();
            if p.is_null() {
                return Bytes::None;
            }
            let out = std::slice::from_raw_parts(p, len).to_vec();
            let _unlocked = GlobalUnlock(hg);
            Bytes::Some(out)
        }
    }
}

enum Bytes {
    None,
    TooLarge,
    Some(Vec<u8>),
}

fn failed(what: &str, e: &::windows::core::Error) -> BackendError {
    BackendError::new(ErrorCategory::Environment, format!("{what}: {e}"))
}

impl Drop for Open {
    fn drop(&mut self) {
        // SAFETY: the clipboard was opened by `acquire` on this thread.
        let _ignored = unsafe { CloseClipboard() };
    }
}

/// Reads the clipboard as text (empty when it holds no text).
pub fn get_text() -> Result<String, BackendError> {
    let _open = Open::acquire()?;
    // SAFETY: the clipboard is open; the handle is locked only while copying out of it.
    unsafe {
        let Ok(h) = GetClipboardData(u32::from(CF_UNICODETEXT.0)) else { return Ok(String::new()) };
        let hg = HGLOBAL(h.0);
        let p = GlobalLock(hg).cast::<u16>();
        if p.is_null() {
            return Ok(String::new());
        }
        // Never read past the allocation, even when another app stored text without a NUL.
        let max = (GlobalSize(hg) / 2).min(64 * 1024 * 1024);
        let mut len = 0usize;
        while len < max && *p.add(len) != 0 {
            len += 1;
        }
        let text = String::from_utf16_lossy(std::slice::from_raw_parts(p, len));
        let _unlocked = GlobalUnlock(hg);
        // Windows ends lines with \r\n; flows look for \n, and a \r left over went into every line.
        Ok(text.replace("\r\n", "\n"))
    }
}

/// Replaces the clipboard with text.
pub fn set_text(text: &str) -> Result<(), BackendError> {
    let text = text.replace("\r\n", "\n").replace('\n', "\r\n");
    let units: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: any initialised u16s are valid bytes.
    let bytes = unsafe { std::slice::from_raw_parts(units.as_ptr().cast::<u8>(), units.len() * 2) };
    let open = Open::acquire()?;
    open.clear()?;
    open.put(u32::from(CF_UNICODETEXT.0), bytes)
}

/* ------------------------------------------------------ what the user had copied */

/// The most that is kept in memory for a run.
const MAX_KEPT: usize = 64 * 1024 * 1024;
/// How long an app may take to fill the clipboard after the run pressed Ctrl+C in it.
const COPY_TIME: Duration = Duration::from_secs(1);
/// How long an app may take to fetch the text after the run pressed Ctrl+V: put back sooner, it would paste the old one.
const PASTE_TIME: Duration = Duration::from_millis(500);

/// What was on the clipboard, in every format that can be given back.
struct Copied(Vec<(u32, Vec<u8>)>);

/// Formats that are plain memory and mean the same later, and whether they are something to paste by themselves. The last ones say that a copy is not for clipboard histories (a
/// password manager's): without them it would end up there when it is put back.
fn keepable() -> Vec<(u32, bool)> {
    // SAFETY: constant names.
    let named = unsafe {
        [
            (RegisterClipboardFormatW(w!("HTML Format")), true),
            (RegisterClipboardFormatW(w!("Rich Text Format")), true),
            (RegisterClipboardFormatW(w!("PNG")), true),
            (RegisterClipboardFormatW(w!("Preferred DropEffect")), false),
            (RegisterClipboardFormatW(w!("ExcludeClipboardContentFromMonitorProcessing")), false),
            (RegisterClipboardFormatW(w!("CanIncludeInClipboardHistory")), false),
            (RegisterClipboardFormatW(w!("CanUploadToCloudClipboard")), false),
        ]
    };
    let own = [(CF_UNICODETEXT, true), (CF_LOCALE, false), (CF_HDROP, true), (CF_DIB, true), (CF_DIBV5, true)];
    own.map(|(f, whole)| (u32::from(f.0), whole)).into_iter().chain(named).filter(|(f, _)| *f != 0).collect()
}

/// Reads all of it, or says why it cannot be kept.
fn copied(max: usize) -> Result<Copied, String> {
    let open = Open::acquire().map_err(|e| e.message)?;
    let (keepable, pictures) = (keepable(), [u32::from(CF_DIB.0), u32::from(CF_DIBV5.0)]);
    let mut out: Vec<(u32, Vec<u8>)> = Vec::new();
    let (mut any, mut something, mut left, mut format) = (false, false, max, 0);
    loop {
        // SAFETY: the clipboard is open.
        format = unsafe { EnumClipboardFormats(format) };
        if format == 0 {
            break;
        }
        any = true;
        // Windows makes one kind of bitmap from the other: the app's own comes first.
        let again = pictures.contains(&format) && out.iter().any(|(f, _)| pictures.contains(f));
        let Some((_, whole)) = keepable.iter().find(|(f, _)| *f == format && !again) else { continue };
        match open.bytes(format, left) {
            Bytes::Some(b) => {
                left -= b.len();
                something |= *whole;
                out.push((format, b));
            }
            Bytes::TooLarge => return Err(format!("it is larger than {} MB", max / (1024 * 1024))),
            Bytes::None => {}
        }
    }
    if any && !something {
        return Err("it is in a format of its own".into());
    }
    Ok(Copied(out))
}

fn put_back(what: &Copied) -> Result<(), BackendError> {
    let open = Open::acquire()?;
    open.clear()?;
    what.0.iter().try_for_each(|(format, bytes)| open.put(*format, bytes))
}

/// Changes with everything that is put on the clipboard, by whomever.
fn sequence() -> Option<u32> {
    // SAFETY: no preconditions; 0 without access to the clipboard.
    Some(unsafe { GetClipboardSequenceNumber() }).filter(|n| *n != 0)
}

/// What the runs under way have to give back. One for all of them: a run that begins while another one's text is on the
/// clipboard must not take that for the user's.
struct Kept {
    copied: Option<Copied>,
    /// The clipboard as a run left it. Anything else there is the user's.
    ours: Option<u32>,
    /// A run pressed Ctrl+C: what comes until then is its copy. And the clipboard before.
    copying: Option<(Instant, Option<u32>)>,
}

const NOTHING: Kept = Kept { copied: None, ours: None, copying: None };
static KEPT: Mutex<Kept> = Mutex::new(NOTHING);
static HOLDERS: AtomicUsize = AtomicUsize::new(0);

fn kept() -> MutexGuard<'static, Kept> {
    KEPT.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl Kept {
    /// Takes note of what a Ctrl+C of a run has brought.
    fn look(&mut self) {
        let Some((until, before)) = self.copying else { return };
        if Instant::now() > until {
            self.copying = None;
        } else if sequence() != before {
            self.ours = sequence();
        }
    }

    /// A run is about to change the clipboard: keeps what is there, if it is the user's. Says why when it cannot.
    fn before_change(&mut self) -> Option<String> {
        self.look();
        if self.ours.is_some() && self.ours == sequence() {
            return None;
        }
        self.copied = None;
        self.ours = None;
        match copied(MAX_KEPT) {
            Ok(c) => self.copied = Some(c),
            Err(why) => return Some(format!("what was on the clipboard before the run is not put back: {why}")),
        }
        None
    }

    /// The run is over: gives back what the user had, unless the user copied something else since.
    fn finish(&mut self) -> Result<(), BackendError> {
        self.look();
        let ours = self.ours.is_some() && self.ours == sequence();
        match std::mem::replace(self, NOTHING).copied {
            Some(c) if ours => put_back(&c),
            _ => Ok(()),
        }
    }
}

/// Held by a run that uses the clipboard: what the user had copied is put back when the last such run ends.
pub struct Keep {
    last_input: Option<Instant>,
    note: Box<dyn Fn(&str) + Send>,
}

impl Keep {
    /// `note`: told when something could not be kept or put back.
    pub fn new(note: impl Fn(&str) + Send + 'static) -> Self {
        HOLDERS.fetch_add(1, Ordering::SeqCst);
        Self { last_input: None, note: Box::new(note) }
    }

    /// [`set_text`] of a run.
    ///
    /// # Errors
    /// As [`set_text`], and when the run is stopped meanwhile.
    pub fn set_text(&self, text: &str, control: &RunControl) -> Result<(), BackendError> {
        let text = text.to_owned();
        // The app that owns the clipboard may take its time to hand it over: a stop does not wait for it.
        let why = run_interruptible(control, move || {
            let mut k = kept();
            let why = k.before_change();
            let before = sequence();
            let r = set_text(&text);
            if sequence() != before {
                k.ours = sequence();
            }
            // The run was stopped and is gone.
            if HOLDERS.load(Ordering::SeqCst) == 0 {
                let _late = k.finish();
            }
            r.map(|()| why)
        })?;
        why.iter().for_each(|w| (self.note)(w));
        Ok(())
    }

    /// The run is about to press keys that copy.
    ///
    /// # Errors
    /// When the run is stopped meanwhile.
    pub fn before_copy_keys(&self, control: &RunControl) -> Result<(), BackendError> {
        let why = run_interruptible(control, || {
            let mut k = kept();
            let why = k.before_change();
            k.copying = Some((Instant::now() + COPY_TIME, sequence()));
            if HOLDERS.load(Ordering::SeqCst) == 0 {
                *k = NOTHING;
            }
            Ok(why)
        })?;
        why.iter().for_each(|w| (self.note)(w));
        let watch = std::thread::Builder::new().name("autoflow-clipboard".into()).spawn(|| loop {
            std::thread::sleep(Duration::from_millis(10));
            let mut k = kept();
            k.look();
            if k.copying.is_none() || HOLDERS.load(Ordering::SeqCst) == 0 {
                return;
            }
        });
        if let Err(e) = watch {
            (self.note)(&format!("the clipboard is not watched: {e}"));
        }
        Ok(())
    }

    /// The run clicked or pressed something, maybe to paste.
    pub fn after_input(&mut self) {
        self.last_input = Some(Instant::now());
    }
}

impl Drop for Keep {
    fn drop(&mut self) {
        let last = HOLDERS.load(Ordering::SeqCst) == 1;
        let pasting = self.last_input.map_or(Duration::ZERO, |t| PASTE_TIME.saturating_sub(t.elapsed()));
        // Nothing to wait for when the clipboard was not touched or is the user's again.
        if last && !pasting.is_zero() && KEPT.try_lock().map_or(true, |k| k.copied.is_some()) {
            std::thread::sleep(pasting);
        }
        if HOLDERS.fetch_sub(1, Ordering::SeqCst) != 1 {
            return;
        }
        // Not for ever: a stopped run may have left a thread behind that waits for another app. It clears up itself.
        let until = Instant::now() + Duration::from_secs(1);
        loop {
            match KEPT.try_lock() {
                Err(TryLockError::WouldBlock) if Instant::now() < until => std::thread::sleep(Duration::from_millis(10)),
                Err(TryLockError::WouldBlock) => return,
                r => {
                    let mut k = r.unwrap_or_else(|e| match e {
                        TryLockError::Poisoned(p) => p.into_inner(),
                        TryLockError::WouldBlock => kept(),
                    });
                    // Another run may have begun in between; it gives it back then.
                    if HOLDERS.load(Ordering::SeqCst) == 0 {
                        if let Err(e) = k.finish() {
                            (self.note)(&format!("what was on the clipboard before the run could not be put back: {e}"));
                        }
                    }
                    return;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(what: &[(u32, &[u8])]) {
        let open = Open::acquire().expect("open");
        open.clear().expect("clear");
        what.iter().for_each(|(f, b)| open.put(*f, b).expect("put"));
    }
    fn now() -> Vec<(u32, Vec<u8>)> {
        copied(MAX_KEPT).unwrap_or_else(|e| panic!("{e}")).0
    }
    fn control() -> RunControl {
        RunControl::new()
    }

    /// One test: there is only one clipboard.
    #[test]
    #[ignore = "changes the clipboard; run explicitly with --ignored"]
    fn a_run_gives_back_what_the_user_had_copied() {
        static NOTES: AtomicUsize = AtomicUsize::new(0);
        let keep = || Keep::new(|_| _ = NOTES.fetch_add(1, Ordering::SeqCst));
        // SAFETY: constant names.
        let named = |n| unsafe { RegisterClipboardFormatW(n) };
        let (html, rtf, own) = (named(w!("HTML Format")), named(w!("Rich Text Format")), named(w!("AutoFlow test format")));
        let (text, dib, files) = (u32::from(CF_UNICODETEXT.0), u32::from(CF_DIB.0), u32::from(CF_HDROP.0));
        let words: Vec<u8> = "사진 ✓\0".encode_utf16().flat_map(u16::to_le_bytes).collect();
        // A 1×1 picture with 32 bits: the header, then the pixel.
        let picture: Vec<u8> = [40i32, 1, 1, 1 | 32 << 16, 0, 4, 0, 0, 0, 0, 0x0011_2233].iter().flat_map(|v| v.to_le_bytes()).collect();
        let mut list = [20i32, 0, 0, 0, 1].iter().flat_map(|v| v.to_le_bytes()).collect::<Vec<u8>>();
        list.extend("C:\\a.txt\0\0".encode_utf16().flat_map(u16::to_le_bytes));

        // Everything that can be kept, over two changes of the run.
        for user in
            [vec![(text, &words[..]), (html, b"<b>x</b>"), (rtf, b"{\\rtf1 x}")], vec![(dib, &picture[..])], vec![(files, &list[..])]]
        {
            put(&user);
            let before = now();
            assert!(user.iter().all(|(f, b)| before.iter().any(|(g, c)| f == g && c.starts_with(b))), "{before:?}");
            {
                let k = keep();
                k.set_text("one", &control()).expect("set");
                k.set_text("two", &control()).expect("set");
                assert_eq!(get_text().expect("text"), "two");
            }
            assert_eq!(now(), before);
        }

        // An empty clipboard is empty again.
        put(&[]);
        {
            let k = keep();
            k.set_text("one", &control()).expect("set");
        }
        assert!(now().is_empty());

        // The user copied something during the run.
        set_text("user").expect("set");
        {
            let k = keep();
            k.set_text("run", &control()).expect("set");
            set_text("user again").expect("set");
        }
        assert_eq!(get_text().expect("text"), "user again");
        // … and the run changed it once more: that newer copy is what comes back.
        {
            let k = keep();
            k.set_text("run", &control()).expect("set");
            set_text("user third").expect("set");
            k.set_text("run", &control()).expect("set");
        }
        assert_eq!(get_text().expect("text"), "user third");

        // Two runs at once: the second must not take the first one's text for the user's.
        {
            let (a, b) = (keep(), keep());
            a.set_text("a", &control()).expect("set");
            b.set_text("b", &control()).expect("set");
            drop(a);
            assert_eq!(get_text().expect("text"), "b");
        }
        assert_eq!(get_text().expect("text"), "user third");

        // What an app copies after the run's Ctrl+C is the run's; a run that changed nothing gives nothing back.
        {
            let k = keep();
            k.before_copy_keys(&control()).expect("keys");
            set_text("copied by the run").expect("set");
        }
        assert_eq!(get_text().expect("text"), "user third");
        drop(keep());
        assert_eq!(get_text().expect("text"), "user third");

        // Not while an app may still be fetching what was pasted.
        {
            let mut k = keep();
            k.set_text("pasted", &control()).expect("set");
            k.after_input();
            let reader = std::thread::spawn(|| {
                std::thread::sleep(PASTE_TIME / 4);
                get_text().expect("text")
            });
            drop(k);
            assert_eq!(reader.join().expect("read"), "pasted");
        }
        assert_eq!(get_text().expect("text"), "user third");

        // Too large, or nothing that could be given back: left alone, and said.
        assert!(copied(4).is_err());
        assert_eq!(NOTES.load(Ordering::SeqCst), 0);
        put(&[(own, b"layers")]);
        {
            let k = keep();
            k.set_text("run", &control()).expect("set");
        }
        assert_eq!((get_text().expect("text").as_str(), NOTES.load(Ordering::SeqCst)), ("run", 1));

        // Nothing stays behind.
        assert!(kept().copied.is_none() && HOLDERS.load(Ordering::SeqCst) == 0);
    }
}
