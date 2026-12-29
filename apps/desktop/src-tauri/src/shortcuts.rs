//! A shortcut on the desktop that runs a flow (`flow_shortcut`): `AutoFlow.exe --run <flow id>`.

use crate::platform::is_windows_device_name;
use crate::quick::{is_flow_id, is_invisible, RUN_ARG};
use std::path::{Path, PathBuf};

/// Longest file name without its ending and number, in characters.
const MAX_STEM: usize = 100;

/// What a shortcut starts: the program and its arguments.
pub type Starts = (String, String);

/// `name` as a file name.
fn stem(name: &str) -> String {
    let clean: String = name
        .chars()
        .filter(|c| !is_invisible(*c) || c.is_whitespace())
        .map(|c| if c.is_whitespace() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') { ' ' } else { c })
        .collect();
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    let short: String = clean.chars().take(MAX_STEM).collect();
    // Windows drops dots and spaces at the end by itself.
    let short = short.trim_end_matches(['.', ' ']);
    match short {
        "" => "AutoFlow".to_owned(),
        s if is_windows_device_name(s) => format!("{s}_"),
        s => s.to_owned(),
    }
}

/// The arguments that run a flow.
fn arguments(flow_id: &str) -> String {
    format!("{RUN_ARG} {flow_id}")
}

/// Whether a shortcut runs this flow with AutoFlow, from wherever it was installed at the time.
fn runs_flow(of: &Starts, exe: &str, flow_id: &str) -> bool {
    let file = |p: &str| p.rsplit(['\\', '/']).next().unwrap_or(p).to_lowercase();
    of.1.trim() == arguments(flow_id) && file(&of.0) == file(exe)
}

/// The files that belong to a desktop shortcut of a flow: the one to write, and older ones of the same flow to remove
/// (the flow had another name). Another shortcut of the same name stays.
fn plan(dir: &Path, exe: &str, flow_id: &str, name: &str, read: &dyn Fn(&Path) -> Option<Starts>) -> (PathBuf, Vec<PathBuf>) {
    let mut own: Vec<PathBuf> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x.eq_ignore_ascii_case("lnk")))
        .filter(|p| read(p).is_some_and(|s| runs_flow(&s, exe, flow_id)))
        .collect();
    own.sort();
    let stem = stem(name);
    let same = |a: &Path, b: &Path| {
        a.file_name().map(|n| n.to_string_lossy().to_lowercase()) == b.file_name().map(|n| n.to_string_lossy().to_lowercase())
    };
    let numbered = (2..1000).map(|n| format!("{stem} ({n}).lnk"));
    let path = std::iter::once(format!("{stem}.lnk"))
        .chain(numbered)
        .map(|n| dir.join(n))
        .find(|p| own.iter().any(|o| same(o, p)) || !p.exists())
        .unwrap_or_else(|| dir.join(format!("{stem} {flow_id}.lnk")));
    own.retain(|o| !same(o, &path));
    (path, own)
}

/// Puts the shortcut into `dir`.
///
/// # Errors
/// For something that is not a flow id, and when the file cannot be written.
pub fn create(
    dir: &Path,
    exe: &str,
    flow_id: &str,
    name: &str,
    read: &dyn Fn(&Path) -> Option<Starts>,
    write: &dyn Fn(&Path, &Starts, &str) -> Result<(), String>,
) -> Result<PathBuf, String> {
    if !is_flow_id(flow_id) {
        return Err("this is not the id of a flow".into());
    }
    let (path, old) = plan(dir, exe, flow_id, name, read);
    write(&path, &(exe.to_owned(), arguments(flow_id)), &stem(name))?;
    for file in old {
        if let Err(e) = std::fs::remove_file(&file) {
            crate::crash::note(&format!("an old shortcut stays: {e}"));
        }
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("autoflow-lnk-{name}-{}", std::process::id()));
        let _removed = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("folder");
        dir
    }

    fn files(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> =
            std::fs::read_dir(dir).expect("list").flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        v.sort();
        v
    }

    /// Text files stand for shortcuts.
    fn read(p: &Path) -> Option<Starts> {
        std::fs::read_to_string(p).ok()?.split_once('\n').map(|(a, b)| (a.to_owned(), b.to_owned()))
    }
    fn write(p: &Path, s: &Starts, _: &str) -> Result<(), String> {
        std::fs::write(p, format!("{}\n{}", s.0, s.1)).map_err(|e| e.to_string())
    }

    #[test]
    fn names_become_file_names() {
        for (name, file) in [
            ("Mail", "Mail"),
            ("a/b\\c: d?*\"<>|", "a b c d"),
            (" 아침  보고\t", "아침 보고"),
            ("...", "AutoFlow"),
            ("", "AutoFlow"),
            ("con", "con_"),
            ("NUL.txt", "NUL.txt_"),
            ("v1.", "v1"),
            ("Mail\u{202E}gpj.exe", "Mailgpj.exe"),
        ] {
            assert_eq!(stem(name), file, "{name:?}");
        }
        assert_eq!(stem(&"🙂".repeat(300)).chars().count(), MAX_STEM);
    }

    #[test]
    fn the_same_flow_is_replaced_and_others_stay() {
        let dir = temp_dir("replace");
        let exe = "C:\\Apps\\AutoFlow.exe";
        let make = |id: &str, name: &str| create(&dir, exe, id, name, &read, &write).expect("made");
        make("f_1", "Mail");
        make("f_1", "Mail");
        assert_eq!(files(&dir), ["Mail.lnk"]);
        // Another flow, and another program's shortcut, of that name.
        make("f_2", "Mail");
        write(&dir.join("Game.lnk"), &("C:\\game.exe".into(), "--run f_3".into()), "").expect("written");
        make("f_3", "Game");
        make("f_2", "Mail");
        assert_eq!(files(&dir), ["Game (2).lnk", "Game.lnk", "Mail (2).lnk", "Mail.lnk"]);
        assert_eq!(read(&dir.join("Game.lnk")).expect("there").0, "C:\\game.exe");
        // Renamed, and AutoFlow installed elsewhere since.
        let moved = create(&dir, "D:\\New\\autoflow.exe", "f_1", "Post", &read, &write).expect("made");
        assert_eq!(files(&dir), ["Game (2).lnk", "Game.lnk", "Mail (2).lnk", "Post.lnk"]);
        assert_eq!(read(&moved), Some(("D:\\New\\autoflow.exe".into(), "--run f_1".into())));
        let _removed = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn nothing_but_a_flow_id_gets_into_a_shortcut() {
        let dir = temp_dir("bad");
        for bad in ["", "f 1", "f_1 & calc", "\"x", "--run\n"] {
            assert!(create(&dir, "AutoFlow.exe", bad, "x", &read, &write).is_err(), "{bad:?}");
        }
        assert!(files(&dir).is_empty());
        // The old one stays when the new one cannot be written.
        create(&dir, "AutoFlow.exe", "f_1", "a", &read, &write).expect("made");
        let full = |_: &Path, _: &Starts, _: &str| Err("full".to_owned());
        assert!(create(&dir, "AutoFlow.exe", "f_1", "b", &read, &full).is_err());
        assert_eq!(files(&dir), ["a.lnk"]);
        let _removed = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn a_real_shortcut_says_what_it_starts() {
        use autoflow_engine::windows::{shell, shortcut};
        let dir = temp_dir("real");
        let exe = std::env::current_exe().expect("exe").to_string_lossy().into_owned();
        shell::on_sta(|| {
            assert!(shortcut::desktop().expect("desktop").is_absolute());
            let make =
                |id: &str, name: &str| create(&dir, &exe, id, name, &crate::platform::read_shortcut, &crate::platform::write_shortcut);
            let first = make("f_1", "보고서: 1").expect("made");
            assert_eq!(crate::platform::read_shortcut(&first), Some((exe.clone(), "--run f_1".into())));
            make("f_1", "보고서 2").expect("made");
            std::fs::write(dir.join("broken.lnk"), b"no shortcut").expect("written");
            make("f_2", "broken").expect("made");
        })
        .expect("ran");
        assert_eq!(files(&dir), ["broken (2).lnk", "broken.lnk", "보고서 2.lnk"]);
        let _removed = std::fs::remove_dir_all(&dir);
    }
}
