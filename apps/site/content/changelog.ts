/**
 * Release notes shown on /<lang>/changelog/ in every locale (English only — one source of truth, no 12-way drift).
 * Newest first. `platforms` are the keys of Content.labels.platforms so the chips are translated.
 */
export type ChangelogPlatform = "windows" | "android" | "web";

export interface ChangelogEntry {
  version: string;
  /** ISO date of the release. */
  date: string;
  platforms: ChangelogPlatform[];
  items: string[];
}

export const CHANGELOG: ChangelogEntry[] = [
  {
    version: "1.5.0",
    date: "2026-12-23",
    platforms: ["windows", "android", "web"],
    items: [
      "Tables: open an Excel file (.xlsx) directly; dates, phone numbers and leading zeros come in as they look. On Windows, a flow can read a CSV file again at every run, so new rows are picked up without touching the flow; csv() does the same in expressions.",
      "See the variables of a running flow with their latest values in the run bar.",
      "Recording on Windows names each click after the button it hit, where Windows tells the name, so a recording can be read and edited later. Nothing is named while a password is entered.",
      "A click on a button or text that has not appeared yet waits up to 3 seconds for it, instead of failing at once (Windows and Android).",
      "Windows: a flow started by a hotkey waits until you let go of Ctrl, Alt or Shift, so its text no longer turns into shortcuts, and the Halt key keeps working meanwhile. Paths in quotes and with %USERPROFILE% work, and files and web answers in older text encodings are read correctly.",
      "Keyforge: one unfinished entry no longer costs the edits made after it, and Apply always includes the last change.",
      "The practice screen records swipes on a phone, and drags right after a double click.",
      "In the newest Chrome, the arrow keys in the command palette (Ctrl+K) stopped the whole screen. Fixed.",
      "Stop and the Halt key say so when they did not work, and an ended run no longer stays in the run bar.",
      "Leaving the page while the AI writes a draft keeps the draft. A backup that could not be saved on Android says why, and a notification posted again with the same words starts its flow again.",
      "The editor stays quick with flows of 500 steps and more, and on phones the step being edited and the add menu stay in view. Scrolling past the click board of the Easy editor no longer adds points.",
    ],
  },
  {
    version: "1.4.0",
    date: "2026-12-23",
    platforms: ["windows", "android", "web"],
    items: [
      "Repeat for each row of a table: copy cells in Excel or Google Sheets (or open a CSV file), paste them, and a flow types them row by row. New on the home screen and in the \"For each\" step, on every platform.",
      "Recording on Windows can find buttons by their look: with the new switch, each click keeps a small picture and still hits the button after it moved. If it is not on the screen, the click goes to the recorded place, or the step stops — your choice. Pictures are left out of anything you share.",
      "Pressing Run twice no longer starts the same macro twice, and when a scheduled flow ends during a longer one, the run bar goes back to the longer one with its Stop button.",
      "Time spent paused no longer counts towards \"stop after\" or a step's time limit.",
      "Schedules on Windows: \"every N hours\" goes on where it was when the app was closed, so a daily interval runs even if the PC is off at night. Times in the hour that is skipped or repeated when the clocks change run once.",
      "A flow called by another one keeps its own Stage monitor and scenes.",
      "Restoring a backup no longer overwrites newer Keyforge profiles; copies kept next to the original start with their hotkeys and schedules switched off; restoring an old version keeps the folder and the star.",
      "Sharing a flow asks before the rows of its table go along.",
      "Keyforge: the \"Device\" rule, which never worked, is gone; profiles that have it say so.",
    ],
  },
  {
    version: "1.3.9",
    date: "2026-12-23",
    platforms: ["windows", "android", "web"],
    items: [
      "Recording on Windows: Ctrl and Shift held during a click, drag or wheel turn are kept; the Win key on its own is recorded; pauses of a second or more between keys are kept; accents and AltGr characters are typed, not turned into key presses. The click on Stop is no longer part of the recording.",
      "Recording on Android: keyboards with suggestions and Korean keyboards record the text you typed, once; Search and Send are recorded as Enter; Home and Back swipes no longer leave a stray tap; two thumbs are two taps, not a swipe.",
      "Keyforge on Windows: a remapped symbol key such as ; or - no longer leaves the new key held down, and mappings of Shift+2 or Ctrl+/ work.",
      "One key can start and stop a flow (F6 / F6), and the same hotkey can be used in two different apps.",
      "A question with a long text always shows its Yes and No buttons on Android, and screen sharing no longer offers a single app, which made screen reading miss.",
      "Your work: a flow or key profile open in two tabs is no longer overwritten; leaving a page while recording saves the recording; one unfinished entry in Keyforge no longer costs the edits after it.",
      "Payments: a blocked payment window says so instead of \"card declined\"; PayPal payments that take days to clear are credited; a payment completed after the account was deleted is refunded.",
      "Practice Canvas: the stop and pause keys shown while a flow runs work, and running another flow from the command palette switches to it. Copilot errors are shown in your language.",
      "Downloads and sign-in no longer wait when our statistics are slow.",
    ],
  },
  {
    version: "1.3.8",
    date: "2026-12-22",
    platforms: ["windows", "android", "web"],
    items: [
      "Android recording: taps that follow each other quickly are recorded whole and reach the app underneath as one double tap; the second tap used to be missing from the recording.",
      "Phones: Practice Canvas and Stage have a much shorter top bar, so more of the practice screen is visible; speed, monitors and the debugger moved into one options sheet.",
      "Screen readers: steps in the editor are read as one button with its tools beside it, every page has a proper title, and headings follow in order.",
      "Exporting a flow that starts at a place now tells you that the file contains the exact location.",
      "One consistent wording for flows and one form of address in German, French, Russian, Vietnamese, Indonesian and Chinese; labels on Stage no longer get cut off in longer languages.",
    ],
  },
  {
    version: "1.3.7",
    date: "2026-12-22",
    platforms: ["windows", "android", "web"],
    items: [
      "Every part of AutoFlow was run and checked again. The links in our emails (verify your address, reset your password) and shared-flow links work again; they had silently done nothing. Atlas Community no longer crashes on templates without ratings.",
      "Your data: sync no longer creates false conflict copies or re-uploads unchanged profiles, and finishes on slow connections; two open tabs no longer overwrite each other; you are told when the device is full and something could not be saved; sharing a flow that starts at a place asks before it includes the exact coordinates.",
      "Recording and image search: long recordings are saved and play to the end; typed {{ }} stays text; image search finds exact copies it used to miss, such as pale lines on white or one icon among similar ones. Overnight times such as Friday 22:00 to 06:00 last until Saturday morning.",
      "Windows: Stop works while the target app is not responding; quitting never leaves Ctrl or another remapped key held down; your own mouse settings come back exactly; launched programs start in their own folder; hotkeys recover when Windows drops them.",
      "Android: stopping one run no longer stops all of them; daily schedules follow the time zone and clock changes; copying a file onto itself no longer destroys it; edited key mappings apply at once.",
      "Faster and easier: a library of 500 flows opens in under half the time; hotkey fields can be changed with a click; better contrast and screen-reader labels; the privacy policy and guides describe exactly what the app does, in 12 languages.",
    ],
  },
  {
    version: "1.3.6",
    date: "2026-12-21",
    platforms: ["windows", "android", "web"],
    items: [
      "Three rounds focused on why people give up in their first minutes. A greyed-out Run button now says why; Easy mode warns about empty text before running; a failed run's message has a Details button (and on Android a Turn on Accessibility button); hotkey fields stop listening when you click away; a start-up failure shows a Reload button.",
      "Android: if the Accessibility switch is greyed out (\"Restricted setting\" on Android 13+ for APK installs) the app explains how to unlock it; after you turn Accessibility on you are brought back to AutoFlow; the screen stays on while a run is going so taps keep landing; the setup dialog names the service exactly as Settings shows it.",
      "Windows: a broken WebView2 or a crash at start shows a message and writes crash.log instead of vanishing; clicks and keys aimed at an app running as administrator fail with a clear explanation instead of silently doing nothing; Start at sign-in is repaired after a reinstall to another folder; runs that click or read the screen move AutoFlow's window out of the way; settings saves retry when antivirus holds the file.",
      "Easy mode: long repeats (for example 10,000 times every 250 ms) are no longer cut off at 10 minutes, including flows saved with older versions; recording no longer merges a left and a right click into a double-click; condition errors suggest the fix (== instead of =, && instead of and). Shared flows that look for an image now remind you to choose it.",
      "Fewer server errors after a dropped database connection, anonymous usage counts no longer include automated browsers, and the site explains the Android 13+ restricted-setting step in every language.",
    ],
  },
  {
    version: "1.3.5",
    date: "2026-12-18",
    platforms: ["windows", "android", "web"],
    items: [
      "Three rounds of bug hunting across every part of AutoFlow. Your edits are no longer lost when the window closes right after a change (flows and Keyforge profiles); a large library (hundreds of flows) searches, tags, moves and restores in seconds instead of minutes.",
      "Recording: pauses before shortcuts like Ctrl+S are kept, long scrolls and a lost mouse release no longer produce broken or dangerous steps. Waits never run past their time limit; flows that reach your home network (router, nas.local, .lan) ask before running; a run that is paused releases held keys and presses them again on resume (Windows).",
      "Windows: AutoFlow can no longer hang on quit or freeze while stopping a recording; OCR works on 4K and ultra-wide areas; element search is faster on big windows; schedules made on Android (@daily and similar) run on Windows; a fixed-time schedule runs once when the clocks go back.",
      "Android: HTTP steps never follow redirects into your network; a run no longer waits forever when Accessibility is turned off; the keyboard or notification shade no longer counts as switching apps; password fields are always masked when recording; OCR memory is freed; flows that need Accessibility are flagged while it is off.",
      "Clearer messages for damaged, empty or newer-version files and a wrong sync passphrase; invalid schedules are flagged; time units in your language; the Practice Canvas and editor header no longer jump or squeeze on phones; the site's language menu fits phones and the privacy policy lists exactly what the app does.",
    ],
  },
  {
    version: "1.3.4",
    date: "2026-12-17",
    platforms: ["windows", "android", "web"],
    items: [
      "Android: a key whose press stopped a flow can no longer stay \u201cheld\u201d in the next app; one Back press never both closes a dialog and leaves the screen; two triggers firing at the same moment respect \u201cdon\u2019t run twice at once\u201d; the Accessibility explanation is shown again if the app was closed before it appeared.",
      "Keyforge: a key mapped to \u201crun flow\u201d always runs the latest version of that flow (an edited or deleted flow is updated at once). Windows: an app-specific hotkey can no longer stay taken in other apps after a slow update.",
      "Duration fields read \u201c1,500\u201d and \u201c10 000\u201d typed in milliseconds as thousands, not decimals. The Halt key needs Ctrl, Alt or Win (Shift alone is ordinary typing). Switching an empty flow to Easy keeps its stop and start hotkeys. Confirmations about risky steps or a changed screen start on Cancel, so a stray Enter never approves them.",
    ],
  },
  {
    version: "1.3.3",
    date: "2026-12-17",
    platforms: ["windows", "android", "web"],
    items: [
      "Android: when the screen was rebuilt (font size, theme or system overlay change), the old copy of the app kept running in the background — doubling work, memory and battery use. It is now closed properly.",
      "Anonymous usage counts (first open, first flow, first run, coming back, how long a visit lasts) to find where new users get stuck — daily totals only, with no name, account, IP or device identifier. The privacy policy describes them.",
    ],
  },
  {
    version: "1.3.2",
    date: "2026-12-14",
    platforms: ["windows", "android", "web"],
    items: [
      "Times can be typed in milliseconds or seconds: every duration field (waits, hold, timeouts, intervals, retries, cooldowns, Keyforge repeat) has an ms | s switch that is remembered on this device, and a hint shows the other unit (1500 ms = 1.5 s). Typed units work in either mode: “1.5s”, “2초”, “250ms”, “1m 30s”, “1분 30초”, and “1,5” with a comma.",
      "Multiple monitors: a click on the edge pixel of a monitor (a corner close button, the Start button on a second taskbar) no longer slips onto the neighbouring monitor when “human-like movement” is on; an Easy-mode point picked on a second monitor stays on that monitor even if the monitors are rearranged; a screen-pixel area can start left of or above the main monitor.",
      "Opening an unknown “new flow” link no longer creates a flow named after an internal text key.",
    ],
  },
  {
    version: "1.3.1",
    date: "2026-12-10",
    platforms: ["windows", "android", "web"],
    items: [
      "Mouse gestures: a sensitivity setting (Low, Normal, High) in Settings → Mouse gestures; the drawing pad in the flow editor uses the same sensitivity.",
      "Android: the app starts faster and can no longer freeze at launch while it restores triggers; hotkey start and pause actions now work, trigger-started runs appear in the run history, fast loops no longer slow the screen down, and swiping away a “Continue?” notification counts as No. Text recognition (OCR) now finds Google Play services correctly.",
      "Android: after you allow exact alarms or notification access in Settings, triggers are registered again right away; a notification permission denied twice opens the app’s notification settings instead of doing nothing.",
      "Windows: app-specific hotkeys no longer block the same keys in other apps; a gesture that is not recognized clicks where you pressed, not where the stroke ended; Ctrl+Alt+Esc stops runs even while drawing a gesture; turning gestures off mid-press never leaves a button stuck. Clicking the tray icon brings the window back, and the screen-change question shows the display scaling.",
      "Windows: Keyforge profiles are re-applied after a restart and when you edit, disable or delete one (mouse settings are restored); a key mapped to “run flow” works for any flow; picking a point no longer leaks the click to the window underneath; clicks land on the exact pixel on 4K and multi-monitor setups; a recording left open is stopped when you leave the page.",
      "Editor: changes made just before closing the window are saved; an empty name falls back to “New flow”; Back returns to the library when the editor was opened directly. Deleting a flow lists the flows that run it.",
      "Phones and narrow windows: segmented controls, the run status bar, badges and the flow canvas fit the screen; the + between steps is always visible on touch screens.",
      "Import: clear, translated reasons when a file is too large, not valid or a share code is wrong. Atlas: trying or adding the same template twice no longer creates duplicates, and community search waits until you stop typing.",
      "Payments: when the connection drops on the return page you get Retry instead of being signed out. The Halt hotkey must include a modifier (or be F1–F24) so it cannot block normal typing. Undo notices are no longer pushed away by other messages.",
    ],
  },
  {
    version: "1.3.0",
    date: "2026-12-03",
    platforms: ["windows", "web"],
    items: [
      "New trigger — mouse gestures (Windows): hold the right mouse button (or middle, X1, X2), draw a shape such as ↓→ and the flow bound to it runs. 4 or 8 directions, up to 8 strokes, optional Ctrl/Alt/Shift/Win, global or per app (an app gesture wins over a global one).",
      "Record a gesture by drawing it in the flow editor with the same recognizer the Windows app uses, or compose it with arrow buttons. Conflicting gestures are flagged while you edit and again when triggers are armed.",
      "A press that does not move is still a normal click, so the context menu opens as before; it is only held back when a gesture is recognized. Unmatched strokes, Esc while drawing and a long still press all give the click back.",
      "Settings → Mouse gestures: a master switch, an optional on-screen trail with the recognized gesture, skipping full-screen apps, an excluded-apps list (games, remote desktops and virtual machines by default) and the latest recognitions for troubleshooting. Raw mouse paths are never stored.",
      "Apps running as administrator cannot receive gestures from a normal AutoFlow; AutoFlow explains this instead of asking for elevation. The mouse hook is removed when AutoFlow quits.",
      "New Atlas template: “Close tab with a mouse gesture”. Runs started by a hotkey, schedule, app event or gesture now appear in the run history on Windows too.",
    ],
  },
  {
    version: "1.2.5",
    date: "2026-12-03",
    platforms: ["windows", "android", "web"],
    items: [
      "Clearer errors everywhere: sign-in, sign-up, payments, sync and settings now say what went wrong and what to do (no connection, wrong password, too many attempts, expired link, full storage…) in your language instead of technical codes.",
      "Payments: a cancelled or failed payment no longer switches your account to business use; unfinished orders can be cancelled from Orders, and a payment that the provider confirms a few seconds late is picked up automatically.",
      "Account: resend the verification email from Settings → Account; a password-reset link keeps working until the password is actually changed, and a rejected password asks again instead of sending you back to your inbox. Opening a verification link twice no longer shows an error.",
      "Number fields no longer jump or save half-typed values; an invalid input profile is no longer auto-saved; the page you opened from a shared link opens after the welcome tour; restoring a backup says which items were skipped; switching language offline keeps the current language and tells you why.",
      "Windows: if AutoFlow cannot start (for example a broken WebView2 runtime), a message explains how to fix it instead of nothing happening; without a tray icon, closing the window quits instead of hiding it; “Start with Windows” shows the real setting; update checks retry after being offline and repeat while AutoFlow runs in the tray.",
      "Android: Back goes to the previous screen (and closes an open dialog first) instead of leaving the app; backups, exports and run logs can be saved or shared; the app recovers when Android’s WebView stops, and shows how to update the WebView if it is too old; screens no longer sit under the status bar; a schedule can no longer fire twice after the exact-alarm permission changes.",
    ],
  },
  {
    version: "1.2.4",
    date: "2026-12-02",
    platforms: ["windows", "web"],
    items: [
      "Windows: choose what the close button (X) does in Settings → Window: keep AutoFlow running in the tray (hotkeys and schedules keep working) or quit it. The first time the window closes to the tray, a notice says where AutoFlow went.",
      "Windows: “Always on top” keeps the AutoFlow window above other windows; switch it with the pin button in the top bar, in Settings → Window or from the tray menu. It is remembered across restarts.",
      "Windows: optional minimize to the tray, a tray icon that shows or hides the window with one click, and a tray menu in your language.",
    ],
  },
  {
    version: "1.2.3",
    date: "2026-11-30",
    platforms: ["windows", "android", "web"],
    items: [
      "Android: schedules shorter than 15 minutes kept slipping one interval later whenever the app synced or restarted, so they might never run; they now keep their time. “Wi-Fi connected” no longer fires when the app starts while already on Wi-Fi, and a scheduled run without exact alarms is no longer cut short.",
      "Sync: one flow the server refuses (too large, over quota) no longer stops the whole sync; the other flows and deletions go through and the problem is reported.",
      "Variables: a list variable’s starting value is saved as a list (comma separated), so “for each” loops over it; switching a variable’s type drops a value the new type cannot hold; true/false variables get a Yes/No choice.",
      "The Safety badge counts the risky steps of flows a flow runs, matching the approval asked before running. Practice runs copy and move files; shared drag steps no longer carry local image references.",
      "Windows and Android apps: the first events of a quick run are no longer lost (a short flow could stay on “preflight” and never reach run history).",
      "Windows: finding a UI element stops at Stop and at the step’s time limit; image search without a region works on desktops wider than two 4K monitors; HTTP steps also block link-local addresses written as IPv4-mapped IPv6.",
      "Privacy policy: lists Resend, which sends account emails.",
    ],
  },
  {
    version: "1.2.2",
    date: "2026-11-28",
    platforms: ["android"],
    items: [
      "Android: scheduled, device-event and hotkey flows with risky steps (sending data, writing files, a secret leaving the keystore) now need your approval once, as on Windows. Run the flow from the app and approve it; later automatic runs go ahead. Until then an automatic run stops and a notification says so.",
      "Editing such a flow, or a flow it runs, asks for approval again. Renaming it or changing its trigger does not.",
      "“Run from here” and “Run only this step” on Android no longer replace the copy that schedules and hotkeys start.",
    ],
  },
  {
    version: "1.2.1",
    date: "2026-11-27",
    platforms: ["windows", "android", "web"],
    items: [
      "Safety: a flow that runs another flow now asks for approval when the called flow has risky steps (sending a secret, writing files). Before, a scheduled or hotkey run of the caller ran them without asking; on Windows, editing the called flow asks again.",
      "Scheduled and hotkey flows can run flows that have no trigger of their own (they failed with “flow not found”), and a called flow gets its own variables.",
      "Sync no longer deletes flows you restored with Undo after a bulk delete, sends deletes made while sync was locked, and keeps each device’s folders and favourites.",
      "Email verification, password reset and share links open the app again (they pointed at a page that did not exist).",
      "Editor: Ctrl+Enter and Ctrl+S no longer act behind an open dialog, hotkeys keep Shift (Ctrl+Shift+K), and HTTP headers, tags, launch arguments and negative numbers can be typed. Easy mode is only offered when it can keep everything in the flow.",
      "A copy of a flow whose trigger is switched off starts switched off too. Shared and exported flows no longer include scene preview images.",
      "Windows: quitting releases held keys and mouse buttons, “Identify monitors” no longer risks freezing the app, and a stopped run cannot leave a question box behind.",
      "Android: a step’s time limit stops a long press or swipe in progress, the run notification shows the first step and the paused state, and reference image import rejects damaged files.",
    ],
  },
  {
    version: "1.2.0",
    date: "2026-11-25",
    platforms: ["windows", "android", "web"],
    items: [
      "Editor: undo and redo for everything you do in a session, run a flow from any step or run just one step, collapse groups and loops, wrap a step in a group / loop / try, and a shortcuts sheet (press ?).",
      "Every step can have its own time limit and a full retry policy (fixed, linear or exponential back-off with a cap and jitter); “jump to step” now offers a list of steps instead of an id box.",
      "Library: folders, multi-select with bulk move / tag / export / delete, sort by last run, search inside steps, and drop a .json file to import.",
      "Triggers: switch a schedule or hotkey off without losing its setup, see hotkeys that two flows share, and see why a trigger could not be registered.",
      "Run history: each run is folded into its steps with durations and the slowest steps, with search, run again, export, and a link to the step that failed.",
      "Secrets manager in Settings for {{secret:name}} values (stored in the system keystore on Windows and Android), showing which flows use each secret and which are missing on this device.",
      "Reference images for Find image and image targets can be imported inside the Windows and Android apps; window and app fields offer a list to pick from.",
      "Windows: a step’s time limit now interrupts long waits (window, image search, OCR, HTTP, questions); scheduled and hotkey flows with steps that need approval run once you have approved them in the app; a trigger-started run that fails shows a notification.",
      "Android: scheduled flows start more reliably while the phone is idle, failed trigger runs notify you, and the run notification shows the current step.",
      "Backups use one format everywhere and restoring keeps folders, favourites and breakpoints. The app starts faster: each screen loads on demand.",
    ],
  },
  {
    version: "1.1.3",
    date: "2026-11-03",
    platforms: ["android"],
    items: [
      "Android can now read the screen: pixel checks, waiting for a colour, scene matching, finding a reference image and on-screen text (OCR) work through Android's screen-capture consent, which you grant once each time the app starts.",
      "Stop (from the app, the notification or a hotkey) now also cancels a long press or drag that is still in progress.",
      "OCR uses on-device text recognition from Google Play services (Latin, Korean, Japanese and Chinese).",
    ],
  },
  {
    version: "1.1.2",
    date: "2026-10-24",
    platforms: ["android", "web"],
    items: [
      "Android: the app now explains what the Accessibility service does — in a dialog inside the app, in 12 languages — before it ever sends you to Android Settings, and asks for an explicit Agree.",
      "Web app and site: every download button first asks whether you use AutoFlow personally (free) or for work (Business license), and licensed users download straight away.",
      "Site: the whole page follows your browser language, the language name is shown in the header, and short paragraphs no longer end on a single dangling word.",
    ],
  },
  {
    version: "1.1.2",
    date: "2026-10-20",
    platforms: ["windows"],
    items: [
      "Fixed: the window could open blank on first launch (Windows 10 and 11). If you installed 1.1.0 or 1.1.1, update to this build.",
      "Downloads always deliver the newest installer — a browser can no longer hand back an older file it had cached.",
    ],
  },
  {
    version: "1.1.1",
    date: "2026-10-20",
    platforms: ["windows", "android", "web"],
    items: [
      "Safety: flows stop within half a second even inside loops with no waits; expressions have a cost limit; range() rejects values above 2^53.",
      "Safety Score now also flags dynamic URLs, header variables, private-network addresses and file append/copy steps.",
      "Windows: pressed keys are released on stop; the Halt key ignores extra modifiers; glide and image searches stop immediately; UNC paths and HTTP redirects are blocked for file and http steps.",
      "Billing: payments are checked against the order and refunded automatically on a mismatch; a pending order can be re-checked from the app.",
      "Web app: live run log on the Practice Canvas, an update-ready notice in 12 languages, and session tokens bound to the API they came from.",
    ],
  },
  {
    version: "1.1.0",
    date: "2026-10-19",
    platforms: ["windows", "android", "web"],
    items: [
      "First public release: Easy and Pro editors, Practice Canvas, Atlas templates, Keyforge key remapping, Ledger run history, Halt key, Safety Score and run limits.",
      "Windows installer (signed), Android APK, and the installable web app — all free for personal use.",
    ],
  },
];
