import { useEffect, useRef, useState } from "react";
import { hotkeyToString, type Hotkey } from "@autoflow/core";
import { useT } from "../i18n";
import { errorText } from "../lib/errorText";
import { tryInvoke } from "../lib/native";
import { claimRecorder, recordedSteps, type Recorded } from "../lib/recording";
import { useSuspended } from "../lib/quick";
import { useStore } from "../lib/store";
import { RECORD_KEY } from "../lib/triggers";
import { invoke, onBridgeEvent, platform } from "../platform";
import { requestAccessibility } from "./AccessibilityNeeded";
import { Icon } from "./Icon";
import { Switch } from "./ui";

/**
 * Records what the person does in other apps. `onDone` gets what was caught; `leaving`: the recorder went off the
 * screen meanwhile. Nothing caught is said here.
 */
export function Recorder({ onDone, startNow, bare }: { /** Inside a dialog that has its own frame and title. */ bare?: boolean; onDone: (rec: Recorded, leaving: boolean) => void | Promise<void>; startNow?: boolean }) {
  const t = useT();
  const toast = useStore((s) => s.toast);
  const [mask, setMask] = useState(true);
  const [looks, setLooks] = useState(false);
  const [recording, setRecording] = useState(false);
  const [count, setCount] = useState(0);

  const haltHotkey = useStore((s) => s.settings.haltHotkey);
  const recordHotkey = useStore((s) => s.settings.recordHotkey);
  // Another app may have the key, and while suspended only the emergency stop works.
  const recordKeyOff = useStore((s) => !!s.triggerFailures[RECORD_KEY]);
  const suspended = useSuspended();
  const stopKeys = [haltHotkey, ...(platform === "windows" && recordHotkey && !recordKeyOff && !suspended ? [recordHotkey] : [])].map(hotkeyToString).join(" / ");
  // One stop at a time: the Stop button and the hotkey can arrive together.
  const stopping = useRef(false);

  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  startingRef.current = starting;
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
      // Android: the bar over the other apps still waits to record.
      if (platform === "android" && startingRef.current) void tryInvoke("record_stop", {});
    };
  }, []);
  const start = async () => {
    setStarting(true);
    try {
      await invoke("record_start", { maskSensitive: mask, ...(platform === "windows" ? { looks, hint: { title: t("record.recording"), body: t("record.stopHotkey", { hotkey: stopKeys }) } } : {}) });
      // Left while it was starting: nothing on screen would say that keys and clicks are being recorded.
      if (!here.current) return void (await invoke("record_stop", {}));
      setCount(0);
      setRecording(true);
    } catch (e) {
      // Android records through the accessibility service: say so in the user's language, with the way to turn it on
      // (the app's own rejection is an English sentence with code "permission").
      const code = platform === "android" ? (e as { code?: unknown } | null)?.code : undefined;
      if (code === "user") return; // ✕ on the bar
      if (code === "permission") toast("error", t("record.a11yOff"), { label: t("triggers.a11y.turnOn"), run: () => void requestAccessibility() });
      else toast("error", errorText(e));
    } finally {
      setStarting(false);
    }
  };
  const stop = async (byHotkey?: Hotkey, leaving = false) => {
    if (stopping.current) return;
    stopping.current = true;
    try {
      const rec = await recordedSteps(await invoke("record_stop", {}), byHotkey);
      if (!rec.steps.length) return leaving ? undefined : toast("info", t("canvas.recordEmpty"));
      await onDone(rec, leaving);
      // Ended by the key in another app: AutoFlow's window may still be in the tray or behind that app.
      if (byHotkey && !leaving) void tryInvoke("window_show", {});
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      stopping.current = false;
      setRecording(false);
    }
  };
  const stopRef = useRef(stop);
  stopRef.current = stop;
  const recordingRef = useRef(recording);
  recordingRef.current = recording;

  // Leaving the page mid-recording: stop the native recorder, or every later recording would fail with "a recording
  // is already in progress" — and save what it caught, as the Stop button does.
  useEffect(
    () => () => {
      if (recordingRef.current && !stopping.current) void stopRef.current(undefined, true);
    },
    [],
  );

  // While recording: count the events, and let the emergency-stop hotkey (bridge event "hotkey" / "halt",
  // also sent by the tray's Halt item) end the recording — it used to do nothing here.
  const startRef = useRef(start);
  startRef.current = start;
  const autoStart = useRef(startNow === true);
  useEffect(() => {
    const release = claimRecorder();
    if (autoStart.current) void startRef.current();
    autoStart.current = false;
    return release;
  }, []);
  useEffect(() => {
    if (!recording)
      return onBridgeEvent((e) => void (e.kind === "hotkey" && e.action === "record" && !startingRef.current && void startRef.current()));
    return onBridgeEvent((e) => {
      if (e.kind === "recording") setCount((c) => c + 1);
      // Finished over the other app: no second Stop here.
      else if (e.kind === "recordingEnded") void stopRef.current();
      else if (e.kind === "hotkey" && (e.action === "halt" || e.action === "record")) void stopRef.current(useStore.getState().settings[e.action === "halt" ? "haltHotkey" : "recordHotkey"]);
    });
  }, [recording]);

  return (
        <div className={bare ? "stack" : "card pad-lg stack"}>
          {!bare && <div className="tile-icon" style={{ background: "#EF4444" }}><Icon name="Radio" /></div>}
          {bare ? recording && <b role="status">{t("record.recording")}</b> : <h1>{recording ? t("record.recording") : t("record.title")}</h1>}
          <p className="muted">{recording ? t("record.recordingBody", { n: count }) : t(platform !== "android" ? "record.body" : starting ? "record.android.waiting" : "record.android.body")}</p>
          {recording && platform === "android" && <p className="small muted" role="status">{t("record.android.finish")}</p>}
          {recording && platform !== "android" && <p className="small muted" role="status"><Icon name="Keyboard" size={14} /> {t("record.stopHotkey", { hotkey: stopKeys })}</p>}
          <div className="callout warn small"><Icon name="Lock" size={16} /> {t("record.privacy")}</div>
          {/* Android masks password fields always (the only sensitive fields there): the switch would do nothing. */}
          {platform !== "android" && !recording && <div className="row between"><span className="label">{t("record.mask")}</span><Switch checked={mask} onChange={setMask} label={t("record.mask")} /></div>}
          {platform === "windows" && !recording && <p className="hint">{t("record.aside", { hotkey: stopKeys })}</p>}
          {platform === "windows" && !recording && (
            <div className="stack-xs">
              <div className="row between"><span className="label">{t("record.looks")}</span><Switch checked={looks} onChange={setLooks} label={t("record.looks")} /></div>
              <p className="hint">{t("record.looksHint")}</p>
            </div>
          )}
          {recording ? (
            <button className="btn danger lg" onClick={() => void stop()}><Icon name="Square" size={16} /> {t("canvas.stopRecording")}</button>
          ) : (
            <button className="btn primary lg" disabled={starting} onClick={() => void start()}><Icon name="Radio" size={16} /> {t("record.start")}</button>
          )}
          {starting && platform === "android" && <button className="btn" onClick={() => void tryInvoke("record_stop", {})}>{t("common.cancel")}</button>}
        </div>
  );
}
