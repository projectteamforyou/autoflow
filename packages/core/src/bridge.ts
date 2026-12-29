/**
 * Native bridge contract shared by the web app and the native shells.
 *
 * - Windows: Tauri 2 commands (`invoke(name, args)`) + events (`listen(BRIDGE_EVENT)`).
 * - Android: Capacitor plugin "AutoFlowNative" (`Plugins.AutoFlowNative[name](args)`) + listener BRIDGE_EVENT.
 * - Web: no native bridge; the app uses SandboxBackend (Practice Canvas).
 *
 * Every native executor runs flows itself (Rust / Kotlin) so runs survive the UI being hidden;
 * it streams the same RunEvent objects the TypeScript engine emits.
 */
import type { Flow, Hotkey, Platform } from "./schema.js";
import type { RunEvent, RunResult, ScreenInfo } from "./engine.js";
import type { InputProfile } from "./input-profile.js";
import type { RecordedEvent } from "./record.js";
import type { DisplayInfo, Rect } from "./displays.js";
import type { GestureSettings } from "./gesture.js";

/** What started a run on its own (the UI follows and records it like its own runs). "notification": Android only. */
export type TriggerSource = "hotkey" | "gesture" | "schedule" | "appEvent" | "deviceEvent" | "keyforge" | "notification";

/** One mouse gesture recognition (Windows). Only the strokes, never the drawn path. */
export interface GestureReport {
  outcome: "fired" | "unmatched" | "cancelled" | "skipped";
  flowId?: string;
  /** Arrows of the drawn strokes ("↓→"); empty when nothing was drawn. */
  gesture: string;
  /** Executable under the pointer. */
  app?: string;
  reason?: "excluded" | "fullscreen" | "elevated";
}

export const BRIDGE_EVENT = "autoflow://event" as const;

export type BridgeEvent =
  /** `dropped`: events of this run before this one that were left out, because more came than the page can take. */
  | { kind: "run"; runId: string; event: RunEvent; dropped?: number }
  | { kind: "runEnded"; runId: string; result: RunResult }
  | { kind: "hotkey"; action: "start" | "pause" | "stop" | "halt" | /** Windows: the recording key (`triggers_sync.recordKey`). */ "record"; flowId?: string }
  | { kind: "recording"; event: RecordedEvent }
  /** Android: the recording was finished over the other app; `record_stop` has it. */
  | { kind: "recordingEnded" }
  | { kind: "permission"; permission: NativePermission; granted: boolean }
  | { kind: "profileActivated"; profileId: string | null }
  | { kind: "pointPicked"; x: number; y: number; screen: ScreenInfo; displayId?: string; /** All places of a pick of several (`many`). */ points?: { x: number; y: number }[] }
  /** Monitors were added, removed, moved or rescaled (Stage panel, display chips). */
  | { kind: "displays"; displays: DisplayInfo[] }
  /** Windows: the window preferences changed (also from the tray's "Always on top"). */
  | { kind: "windowPrefs"; prefs: WindowPrefs }
  /** A trigger (hotkey, gesture, schedule, app/device event, Keyforge, notification) started a run. */
  | { kind: "triggerRun"; runId: string; flowId: string; source: TriggerSource | "manual"; /** Android: the start bar offers another run over the other app. */ waiting?: boolean }
  /**
   * Someone asked for a flow outside the app: the tray (Windows), a desktop or launcher shortcut, the Quick Settings tile
   * (Android). The page starts it as its own Run button does, with the same questions.
   */
  | { kind: "runRequest"; flowId: string }
  /** Windows: hotkeys, gestures, schedules and key mappings were suspended or resumed from the tray. */
  | { kind: "suspended"; on: boolean }
  /** Windows: a mouse gesture was recognized, missed, cancelled or skipped (Settings → Mouse gestures). */
  | { kind: "gesture"; report: GestureReport };

/** Windows: what the close button does, minimize to tray, always on top (stored by the app). */
export interface WindowPrefs {
  closeAction: "tray" | "quit";
  minimizeToTray: boolean;
  alwaysOnTop: boolean;
  /** Since 1.6: what the user had copied is put back when a run that used the clipboard ends. */
  restoreClipboard?: boolean;
}

/** Windows: texts of the tray menu, dialogs and notices in the app's language, with their `{placeholders}` (`halt`: `{hotkey}`). */
export interface TrayLabels {
  show: string;
  hide: string;
  alwaysOnTop: string;
  halt: string;
  quit: string;
  stillRunning: string;
  stillRunningBody: string;
  /** Since 1.5.8; an older app ignores what follows. */
  haltName: string;
  approveRisk: string;
  approveScreen: string;
  approveDisplay: string;
  failed: string;
  notStarted: string;
  someNotStarted: string;
  unknownFlow: string;
  stillPaused: string;
  notApproved: string;
  keyTaken: string;
  keyUsedBy: string;
  keyUsedTwice: string;
  recordingFull: string;
  recordingFullBody: string;
  /** Since 1.6. `run`: the submenu with the favourites. */
  run?: string;
  suspend?: string;
  /** What risky steps use, by permission key ("perm.input"). */
  permissions: Record<string, string>;
}

/**
 * `"exactAlarm"` (Android "Alarms & reminders": exact times for schedules under 15 minutes and cron
 * times) is asked for by name — `permission_request`, `open_settings` — and is not part of the
 * `permissions_status` list of current apps.
 */
export type NativePermission = "accessibility" | "overlay" | "notifications" | "location" | "notificationListener" | "batteryOptimization" | "inputMonitoring" | "screenCapture" | "exactAlarm";

export interface PermissionStatus {
  permission: NativePermission;
  granted: boolean;
  /** Android: OEM battery restrictions etc. */
  detail?: string;
}

export interface DeviceInfo {
  platform: Platform;
  os: string;
  osVersion: string;
  appVersion: string;
  engineVersion: string;
  screens: (ScreenInfo & { x: number; y: number; primary: boolean })[];
  /** Android API level / Windows build number. */
  apiLevel?: number;
  manufacturer?: string;
  inputDevices: { id: string; name: string; kind: "keyboard" | "mouse" | "touch" | "gamepad" | "other"; vendorId?: number; productId?: number }[];
}

/** Command name → [args, result]. Names are identical on Tauri and Capacitor. */
export interface BridgeCommands {
  device_info: [Record<string, never>, DeviceInfo];
  permissions_status: [Record<string, never>, PermissionStatus[]];
  permission_request: [{ permission: NativePermission; /** Only what can be asked in a dialog; never opens Settings (Android, since 1.5.3). */ quiet?: boolean }, PermissionStatus];
  /** Starts a run in the native executor; events arrive as BridgeEvent{kind:"run"}. */
  run_start: [{ flow: Flow; inputs?: Record<string, unknown>; approvedRisk: boolean; approvedScreenChange: boolean; dryRun?: boolean; /** A temporary variant of a saved flow ("run from here"): the executor must not keep it for triggers or remember its approval. */ transient?: boolean; /** Android: a flow that taps waits at a small bar over the other apps until "Start" is tapped there; the answer says `waiting`. */ bar?: boolean; /** Flows this one reaches through "run flow" (the executor only knows flows with triggers otherwise). */ library?: Flow[] }, { runId: string; waiting?: boolean }];
  run_pause: [{ runId: string }, void];
  run_resume: [{ runId: string }, void];
  run_stop: [{ runId: string; reason?: string }, void];
  /** Runs under way now: the page may have been loaded again since they started (since 1.5.1). */
  runs_active: [Record<string, never>, { runs: { runId: string; flowId: string; startedAt: number; paused: boolean; /** Android: still at the start bar. */ waiting?: boolean }[] }];
  /**
   * Android: runs that ended while no page was there to hear of it (a schedule after a restart), newest last. `ack`
   * drops the ones the page has stored (since 1.5.4).
   */
  runs_finished: [{ ack?: string[] }, { runs: { runId: string; flowId: string; flowName: string; startedAt: number; endedAt: number; result: RunResult; events: RunEvent[] }[] }];
  /** Stops every run immediately (Halt). */
  halt_all: [Record<string, never>, void];
  /** Flows with hotkey/schedule/app/device triggers that the native side must watch. */
  /** `library`: flows that those call through "run flow" and that have no trigger of their own. */
  /** `gestures` (Windows): mouse gesture settings; `gesturesActive` says whether the gesture hook is watching. */
  /** `known`: every flow id of the library, so that the native side forgets deleted flows. */
  /** `recordKey` (Windows, since 1.6): starts and ends a recording from any app (event hotkey "record"). A key that cannot be had is in `failed` as flowId "record". */
  triggers_sync: [{ recordKey?: Hotkey; flows: Flow[]; emergencyStop: Hotkey; library?: Flow[]; gestures?: GestureSettings; known?: string[] }, { registered: string[]; failed: { flowId: string; reason: string }[]; gesturesActive?: boolean }];
  /**
   * `looks` (Windows): keep a small picture of what each click hit, so the step can find it again. `hint` (Windows): shown as
   * a notification while AutoFlow's window is out of the way, e.g. which key ends the recording.
   */
  record_start: [{ maskSensitive: boolean; looks?: boolean; hint?: { title: string; body: string } }, void];
  record_stop: [Record<string, never>, { events: RecordedEvent[]; screen: ScreenInfo; /** Android: touches that went past the recorder. */ missed?: number }];
  /**
   * Shows a full-screen crosshair; resolves with the picked point (also emitted as pointPicked). `many` (Android): up to
   * `max` places one after the other, all in `points`; x and y are the first one's.
   */
  pick_point: [{ many?: boolean; max?: number }, { x: number; y: number; screen: ScreenInfo; displayId?: string; points?: { x: number; y: number }[] }];
  /** Connected monitors in virtual-desktop px (Android: the built-in display only). */
  displays_list: [Record<string, never>, DisplayInfo[]];
  /** Flashes a big number on every monitor (transparent overlay windows) so users can tell them apart. */
  displays_identify: [{ durationMs?: number }, void];
  /** Moves the AutoFlow window (the "deck") onto a monitor, away from the stage. */
  deck_pin: [{ displayId: string }, void];
  /**
   * Captures a normalized region of a monitor as a Scene: its dHash and a small thumbnail
   * (data URL ≤ MAX_SCENE_THUMB_CHARS). Android rejects it (no screen-capture integration).
   */
  scene_capture: [{ displayId: string; region: Rect }, { hash: string; thumb: string; width: number; height: number }];
  /** `library`: flows that mappings start ("run flow"), e.g. manual flows never synced as triggers (Windows). */
  profiles_apply: [{ profiles: InputProfile[]; enabled: boolean; library?: Flow[] }, { active: string | null; warnings: string[] }];
  secret_set: [{ name: string; value: string }, void];
  secret_delete: [{ name: string }, void];
  secret_list: [Record<string, never>, string[]];
  /**
   * Opens OS settings pages (accessibility, battery, overlay…). `"exactAlarm"` is the Android
   * "Alarms & reminders" page for exact schedule triggers (Windows opens the app's settings page).
   */
  open_settings: [{ page: NativePermission | "app" }, void];
  autostart_set: [{ enabled: boolean }, void];
  /** Android only: saves a file through the share sheet (the WebView ignores `<a download>`). Not in shells before 1.2.5. */
  file_save: [{ name: string; mime: string; base64: string }, void];
  /** The current start-up registration (Windows: sign-in; Android: boot flows). Not in shells before 1.2.5. */
  autostart_get: [Record<string, never>, boolean];
  /** Windows only: the stored window preferences. */
  window_prefs_get: [Record<string, never>, WindowPrefs];
  /** Windows only: changes any of the preferences and/or the tray texts; answers the result. */
  window_prefs_set: [{ prefs: Partial<WindowPrefs> & { labels?: TrayLabels } }, WindowPrefs];
  /** Opens an https link in the system browser (the app WebView never navigates away). */
  open_external: [{ url: string }, void];
  /**
   * Stores a template image for `findImage` steps and image targets under `ref` (Windows + Android).
   * `ref` uses letters, digits, `_`, `-` and `.` only (≤ 200 chars, no leading dot); `dataUrl` is
   * `data:image/png;base64,…` — a PNG of at most 4 MB and 4096×4096 px. An existing image is replaced.
   */
  image_import: [{ ref: string; dataUrl: string }, void];
  /** Refs of the stored template images, sorted (Windows + Android). */
  image_list: [Record<string, never>, string[]];
  /**
   * Takes a picture of a part of the screen, in px of that monitor, and stores it like `image_import`. AutoFlow's own
   * window is out of the way meanwhile. An empty `ref` only answers the picture, without the limits of the store; a region
   * without width and height is the whole screen. Android needs screen capture (code "permission" without it; "user": ✕). Since 1.6.
   */
  image_capture: [{ ref: string; region: Rect; displayId?: string }, { width: number; height: number; dataUrl: string }];
  /** The flows offered outside the app (favourites first, at most 10): tray menu, launcher shortcuts, Quick Settings tile. Since 1.6. */
  quick_sync: [{ flows: { id: string; name: string }[] }, void];
  /**
   * Flows that were asked for while no page was there to hear `runRequest`; each is answered once. Windows sends
   * `runRequest` only after this was called, so ask when the listener is there. Since 1.6.
   */
  run_requests: [Record<string, never>, string[]];
  /** Puts a shortcut that runs this flow on the desktop (Windows) or the home screen (Android asks the user). Since 1.6. */
  flow_shortcut: [{ flowId: string; name: string }, void];
  /** Windows: hotkeys, gestures, schedules and key mappings do nothing while suspended; the emergency stop still works. Since 1.6. */
  suspend_set: [{ on: boolean }, void];
  suspend_get: [Record<string, never>, boolean];
  /** Windows: brings AutoFlow's window up, e.g. because a question has to be answered. Since 1.6. */
  window_show: [Record<string, never>, void];
  /** Deletes a stored template image; a ref that is not stored is not an error (Windows + Android). */
  image_delete: [{ ref: string }, void];
  /** Windows only: visible titled top-level windows, topmost first, de-duplicated (≤ 200), for window pickers. */
  windows_list: [Record<string, never>, { title: string; app: string }[]];
  /** Android only: launchable apps, for app pickers. */
  apps_list: [Record<string, never>, { label: string; package: string }[]];
}

export type BridgeCommand = keyof BridgeCommands;
export type BridgeArgs<C extends BridgeCommand> = BridgeCommands[C][0];
export type BridgeResult<C extends BridgeCommand> = BridgeCommands[C][1];
