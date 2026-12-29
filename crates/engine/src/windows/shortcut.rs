//! Shortcuts (`.lnk` files). Everything here is COM: call it inside [`super::shell::on_sta`].

use super::{from_wide, wide};
use ::windows::core::{Error, Interface, PCWSTR};
use ::windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, IPersistFile, CLSCTX_INPROC_SERVER, STGM_READ};
use ::windows::Win32::UI::Shell::{FOLDERID_Desktop, IShellLinkW, SHGetKnownFolderPath, ShellLink, KF_FLAG_DEFAULT, SLGP_RAWPATH};
use std::path::{Path, PathBuf};

/// What a shortcut starts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Shortcut {
    /// The program.
    pub target: String,
    /// Its arguments, as one text.
    pub args: String,
}

/// The user's desktop, also when it was moved (OneDrive, another drive).
///
/// # Errors
/// What Windows says.
pub fn desktop() -> Result<PathBuf, String> {
    // SAFETY: the text belongs to us after the call and is freed once.
    unsafe {
        let p =
            SHGetKnownFolderPath(&FOLDERID_Desktop, KF_FLAG_DEFAULT, None).map_err(|e| format!("the desktop folder was not found: {e}"))?;
        let path = p.to_string();
        CoTaskMemFree(Some(p.0.cast()));
        path.map(PathBuf::from).map_err(|e| format!("the desktop folder was not found: {e}"))
    }
}

fn path_text(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}

fn new_link() -> Result<IShellLinkW, Error> {
    // SAFETY: COM is initialised on this thread (see the module text).
    unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER) }
}

/// Writes a shortcut, replacing the file.
///
/// # Errors
/// What Windows says (no access, a full disk).
pub fn write(path: &Path, s: &Shortcut, description: &str) -> Result<(), String> {
    let run = || -> Result<(), Error> {
        let link = new_link()?;
        let (target, args, description, file) = (wide(&s.target), wide(&s.args), wide(description), path_text(path));
        let dir = Path::new(&s.target).parent().and_then(Path::to_str).map(wide);
        // SAFETY: all texts are NUL-terminated and outlive the calls.
        unsafe {
            link.SetPath(PCWSTR(target.as_ptr()))?;
            link.SetArguments(PCWSTR(args.as_ptr()))?;
            link.SetDescription(PCWSTR(description.as_ptr()))?;
            link.SetIconLocation(PCWSTR(target.as_ptr()), 0)?;
            if let Some(dir) = &dir {
                link.SetWorkingDirectory(PCWSTR(dir.as_ptr()))?;
            }
            link.cast::<IPersistFile>()?.Save(PCWSTR(file.as_ptr()), true)
        }
    };
    run().map_err(|e| format!("the shortcut could not be saved: {}", e.message()))
}

/// Reads a shortcut as it is written, without looking for a program that is gone. `None`: not a readable one.
pub fn read(path: &Path) -> Option<Shortcut> {
    let run = || -> Result<Shortcut, Error> {
        let link = new_link()?;
        let file = path_text(path);
        let (mut target, mut args) = (vec![0u16; 1024], vec![0u16; 4096]);
        // SAFETY: the text is NUL-terminated, the buffers are valid for the calls.
        unsafe {
            link.cast::<IPersistFile>()?.Load(PCWSTR(file.as_ptr()), STGM_READ)?;
            link.GetPath(&mut target, std::ptr::null_mut(), u32::try_from(SLGP_RAWPATH.0).unwrap_or(4))?;
            link.GetArguments(&mut args)?;
        }
        Ok(Shortcut { target: from_wide(&target), args: from_wide(&args) })
    };
    run().ok()
}
