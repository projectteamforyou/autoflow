//! Flows that are started from outside the window: the favourites in the tray menu, and `AutoFlow.exe --run <flow id>` of
//! a desktop shortcut.
//!
//! Neither starts a run here. Any program can start AutoFlow with `--run`, and the Run button asks questions (approval of
//! risky steps, a changed screen, inputs): the page is told which flow was asked for and does what its button does.
//!
//! Pure logic (no Tauri types).

use serde::Deserialize;
use std::collections::HashSet;
use std::ffi::OsStr;
use std::time::{Duration, Instant};

/// The argument that asks for a flow.
pub const RUN_ARG: &str = "--run";
/// Most flows in the tray menu.
const MAX_FLOWS: usize = 10;
/// Longest name in the menu, in characters.
const MAX_NAME: usize = 60;
/// Most requests that wait for the page.
const MAX_WAITING: usize = 10;
/// A page that comes up later than this starts nothing any more: nobody expects it by then.
const STALE: Duration = Duration::from_secs(120);

/// A flow in the tray menu.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct QuickFlow {
    /// Flow id.
    pub id: String,
    /// Its name.
    pub name: String,
}

/// The form of a flow id (schema.ts).
pub fn is_flow_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Characters that show nothing or turn the text around (a right-to-left mark hides an ending).
pub fn is_invisible(c: char) -> bool {
    c.is_control() || matches!(c, '\u{200B}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2069}' | '\u{FEFF}')
}

/// The flows as they go into the menu: known ids once each, names that fit.
pub fn tidy(flows: Vec<QuickFlow>) -> Vec<QuickFlow> {
    let mut seen = HashSet::new();
    let shown = |name: &str| {
        let name: String = name.chars().map(|c| if is_invisible(c) { ' ' } else { c }).collect();
        let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
        if name.chars().count() > MAX_NAME {
            name.chars().take(MAX_NAME - 1).chain(['…']).collect()
        } else {
            name
        }
    };
    flows
        .into_iter()
        .filter(|f| is_flow_id(&f.id) && seen.insert(f.id.clone()))
        .map(|f| QuickFlow { name: Some(shown(&f.name)).filter(|n| !n.is_empty()).unwrap_or_else(|| f.id.clone()), id: f.id })
        .take(MAX_FLOWS)
        .collect()
}

/// The flow that a command line asks for; everything else on it means nothing.
pub fn run_argument<A: AsRef<OsStr>>(args: impl IntoIterator<Item = A>) -> Option<String> {
    let mut args = args.into_iter().skip(1).skip_while(|a| a.as_ref() != RUN_ARG);
    args.next()?;
    args.next()?.as_ref().to_str().filter(|id| is_flow_id(id)).map(str::to_owned)
}

/// Requests that no page has heard of yet.
#[derive(Debug, Default)]
pub struct Requests {
    /// The page has asked for the requests so far, so it listens for the next.
    listening: bool,
    waiting: Vec<(String, Instant)>,
}

impl Requests {
    /// A flow was asked for: true when the page can be told now, else it waits.
    pub fn ask(&mut self, flow_id: &str) -> bool {
        if self.listening {
            return true;
        }
        // Clicked again because nothing seemed to happen: still one run.
        self.waiting.retain(|(id, _)| id != flow_id);
        if self.waiting.len() == MAX_WAITING {
            self.waiting.remove(0);
        }
        self.waiting.push((flow_id.to_owned(), Instant::now()));
        false
    }

    /// `run_requests`: the page listens from now on. Every request is answered once.
    pub fn take(&mut self) -> Vec<String> {
        self.take_at(Instant::now())
    }

    fn take_at(&mut self, now: Instant) -> Vec<String> {
        self.listening = true;
        std::mem::take(&mut self.waiting)
            .into_iter()
            .filter(|(_, at)| now.saturating_duration_since(*at) < STALE)
            .map(|(id, _)| id)
            .collect()
    }

    /// The page is being loaded (again).
    pub fn page_gone(&mut self) {
        self.listening = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flow(id: &str, name: &str) -> QuickFlow {
        QuickFlow { id: id.into(), name: name.into() }
    }

    #[test]
    fn only_a_flow_id_is_taken_from_a_command_line() {
        let of = |args: &[&str]| run_argument(args);
        assert_eq!(of(&["AutoFlow.exe", "--run", "f_1a-B"]).as_deref(), Some("f_1a-B"));
        assert_eq!(of(&["AutoFlow.exe", "--autostart", "--run", "f_1", "--run", "f_2"]).as_deref(), Some("f_1"));
        let long = "a".repeat(65);
        for bad in ["", "f 1", "../x", "f_1;calc", "https://x.example/f", "플로우", "f_1\n", &long] {
            assert_eq!(of(&["AutoFlow.exe", "--run", bad]), None, "{bad:?}");
        }
        assert_eq!(of(&["AutoFlow.exe", "--run"]), None);
        assert_eq!(of(&["AutoFlow.exe", "f_1"]), None);
        assert_eq!(of(&["--run", "f_1"]), None, "the program itself is no argument");
        assert_eq!(of(&["AutoFlow.exe", "--run=f_1"]), None);
        assert_eq!(of(&[]), None);
    }

    #[test]
    fn the_menu_gets_known_ids_and_names_that_fit() {
        let many = (0..20).map(|i| flow(&format!("f_{i}"), "x")).collect();
        assert_eq!(tidy(many).len(), 10);
        let got = tidy(vec![
            flow("a", " Mail\tand\nmore\u{202E} "),
            flow("a", "twice"),
            flow("bad id", "x"),
            flow("b", "\u{200B}"),
            flow("c", &"가".repeat(80)),
        ]);
        assert_eq!(got[..2], [flow("a", "Mail and more"), flow("b", "b")]);
        assert_eq!((got.len(), got[2].name.chars().count(), got[2].name.ends_with('…')), (3, 60, true));
    }

    #[test]
    fn a_request_is_answered_once_whether_the_page_is_there_or_not() {
        let mut r = Requests::default();
        assert!(!r.ask("a") && !r.ask("b") && !r.ask("a"));
        assert_eq!(r.take(), ["b", "a"]);
        assert!(r.take().is_empty());
        assert!(r.ask("c"), "told by an event");
        assert!(r.take().is_empty(), "and not a second time");
        r.page_gone();
        assert!(!r.ask("d"));
        assert_eq!(r.take(), ["d"]);
    }

    #[test]
    fn what_waited_too_long_or_is_too_much_is_dropped() {
        let mut r = Requests::default();
        r.ask("a");
        assert!(r.take_at(Instant::now() + STALE).is_empty());
        r.page_gone();
        (0..MAX_WAITING + 5).for_each(|i| _ = r.ask(&i.to_string()));
        let left = r.take();
        assert_eq!((left.len(), left[0].as_str()), (MAX_WAITING, "5"));
    }
}
