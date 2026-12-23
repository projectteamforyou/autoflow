import { SITE_URL } from "../lib/site";
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { createFlow, eventsToSteps, hotkeyToString, newId } from "@autoflow/core";
import { Shell } from "../components/Shell";
import { Icon } from "../components/Icon";
import { Switch } from "../components/ui";
import { createFromKind, createFromTable } from "../lib/actions";
import { TableDialog } from "../components/TableDialog";
import { useStore } from "../lib/store";
import { getLocale, useT } from "../i18n";
import { hasNativeBridge, invoke, onBridgeEvent, platform } from "../platform";
import { recordingRunLimit, trimStopHotkey } from "../lib/recording";
import { errorText } from "../lib/errorText";
import { requestAccessibility } from "../components/AccessibilityNeeded";

/** /new/:kind — creates a flow and opens it. "record" opens the native recorder or the canvas recorder. */
export function NewFlowPage() {
  const { kind = "click" } = useParams();
  const t = useT();
  const navigate = useNavigate();
  // The welcome tour opens a starter flow; it is not counted as the user's own first flow.
  const fromIntro = (useLocation().state as { fromIntro?: boolean } | null)?.fromIntro === true;
  // Keyed by kind: the same page instance is reused when only :kind changes (command palette).
  const once = useRef<string | null>(null);
  useEffect(() => {
    if (once.current === kind || kind === "record" || kind === "table") return;
    once.current = kind;
    createFromKind(kind, { fromIntro })
      .then((f) => navigate(`/flows/${f.id}`, { replace: true }))
      .catch((e: unknown) => {
        // A refused save (full storage, schema) — in words, not a bare "QuotaExceededError" or an empty toast.
        useStore.getState().toast("error", errorText(e));
        navigate("/flows", { replace: true });
      });
  }, [kind, navigate, fromIntro]);
  if (kind === "table") return <TableStart />;
  if (kind === "record") return hasNativeBridge ? <NativeRecorder /> : <RecordIntro />;
  return (
    <Shell title={<h1>{t("flows.new")}</h1>}>
      <div className="page"><p className="muted">{t("common.loading")}</p></div>
    </Shell>
  );
}

/** Name the new flow's loop gives each row (formFillFlow). */
const TABLE_ITEM = new Set(["row"]);

/** Paste a table, get a flow that fills in a form from it row by row. */
function TableStart() {
  const t = useT();
  const navigate = useNavigate();
  const saving = useRef(false);
  return (
    <Shell title={<h1>{t("home.quick.table")}</h1>}>
      <div className="page" />
      <TableDialog
        taken={TABLE_ITEM}
        canReadFiles={platform === "windows"}
        note={() => t("table.fill")}
        confirmLabel={t("table.create")}
        onClose={() => navigate("/", { replace: true })}
        onDone={(rows, columns, live) => {
          if (saving.current) return;
          saving.current = true;
          createFromTable(rows, columns, live)
            .then((f) => navigate(`/flows/${f.id}`, { replace: true }))
            .catch((e: unknown) => {
              saving.current = false;
              useStore.getState().toast("error", errorText(e));
            });
        }}
      />
    </Shell>
  );
}

function RecordIntro() {
  const t = useT();
  const navigate = useNavigate();
  return (
    <Shell title={<h2>{t("home.quick.record")}</h2>}>
      <div className="page" style={{ maxWidth: 680 }}>
        <div className="card pad-lg stack">
          <div className="tile-icon" style={{ background: "#EF4444" }}><Icon name="Radio" /></div>
          <h1>{t("record.webTitle")}</h1>
          <p className="muted">{t("record.webBody")}</p>
          <div className="row wrap">
            <button className="btn primary" onClick={() => navigate("/canvas")}><Icon name="Target" size={16} /> {t("record.openCanvas")}</button>
            <a className="btn" href={`${SITE_URL}/${getLocale()}/download/`} target="_blank" rel="noopener"><Icon name="Download" size={16} /> {t("home.getApps")}</a>
          </div>
        </div>
      </div>
    </Shell>
  );
}

function NativeRecorder() {
  const t = useT();
  const navigate = useNavigate();
  const save = useStore((s) => s.saveFlow);
  const toast = useStore((s) => s.toast);
  const [mask, setMask] = useState(true);
  const [looks, setLooks] = useState(false);
  const [recording, setRecording] = useState(false);
  const [count, setCount] = useState(0);

  const haltHotkey = useStore((s) => s.settings.haltHotkey);
  // One stop at a time: the Stop button and the hotkey can arrive together.
  const stopping = useRef(false);

  const [starting, setStarting] = useState(false);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  const start = async () => {
    setStarting(true);
    try {
      await invoke("record_start", { maskSensitive: mask, ...(platform === "windows" ? { looks } : {}) });
      // Left while it was starting: nothing on screen would say that keys and clicks are being recorded.
      if (!here.current) return void (await invoke("record_stop", {}));
      setCount(0);
      setRecording(true);
    } catch (e) {
      // Android records through the accessibility service: say so in the user's language, with the way to turn it on
      // (the app's own rejection is an English sentence with code "permission").
      if (platform === "android" && (e as { code?: unknown } | null)?.code === "permission") toast("error", t("record.a11yOff"), { label: t("triggers.a11y.turnOn"), run: () => void requestAccessibility() });
      else toast("error", errorText(e));
    } finally {
      setStarting(false);
    }
  };
  const stop = async (byHotkey = false, leaving = false) => {
    if (stopping.current) return;
    stopping.current = true;
    try {
      const r = await invoke("record_stop", {});
      // Stopped with the emergency-stop hotkey: that key press is not part of the macro.
      const events = byHotkey ? trimStopHotkey(r.events, haltHotkey) : r.events;
      // With several monitors, points are stored relative to the monitor they were recorded on.
      const displays = await invoke("displays_list", {}).catch(() => []);
      const multi = displays.length > 1;
      const steps = eventsToSteps(events, { maskedLabel: t("record.maskedStep"), ...(multi ? { displays } : { screen: { width: r.screen.width, height: r.screen.height } }) });
      if (!steps.length) return leaving ? undefined : toast("info", t("canvas.recordEmpty"));
      const f = await save(createFlow({ name: t("canvas.recordedName", { date: new Date().toLocaleString() }), id: newId("f"), mode: "pro", icon: "sparkles", color: "#EF4444", limits: { maxDurationMs: recordingRunLimit(events, useStore.getState().settings.maxDurationMs) }, steps, ...(multi ? { onMissingDisplay: "ask" as const } : { screen: r.screen }) }), { snapshot: false, created: true });
      if (leaving) toast("success", t("canvas.recordingSaved", { name: f.name }));
      else navigate(`/flows/${f.id}`, { replace: true });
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
      if (recordingRef.current && !stopping.current) void stopRef.current(false, true);
    },
    [],
  );

  // While recording: count the events, and let the emergency-stop hotkey (bridge event "hotkey" / "halt",
  // also sent by the tray's Halt item) end the recording — it used to do nothing here.
  useEffect(() => {
    if (!recording) return;
    return onBridgeEvent((e) => {
      if (e.kind === "recording") setCount((c) => c + 1);
      else if (e.kind === "hotkey" && e.action === "halt") void stopRef.current(true);
    });
  }, [recording]);

  return (
    <Shell title={<h2>{t("home.quick.record")}</h2>}>
      <div className="page" style={{ maxWidth: 680 }}>
        <div className="card pad-lg stack">
          <div className="tile-icon" style={{ background: "#EF4444" }}><Icon name="Radio" /></div>
          <h1>{recording ? t("record.recording") : t("record.title")}</h1>
          <p className="muted">{recording ? t("record.recordingBody", { n: count }) : t("record.body")}</p>
          {recording && <p className="small muted" role="status"><Icon name="Keyboard" size={14} /> {t("record.stopHotkey", { hotkey: hotkeyToString(haltHotkey) })}</p>}
          <div className="callout warn small"><Icon name="Lock" size={16} /> {t("record.privacy")}</div>
          {/* Android masks password fields always (the only sensitive fields there): the switch would do nothing. */}
          {platform !== "android" && <div className="row between"><span className="label">{t("record.mask")}</span><Switch checked={mask} onChange={setMask} label={t("record.mask")} /></div>}
          {platform === "windows" && (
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
        </div>
      </div>
    </Shell>
  );
}
