import { Suspense, lazy, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { HashRouter, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { calledFlows, hotkeyToString } from "@autoflow/core";
import { useStore } from "../lib/store";
import { applyTheme, DialogHost, PulseBar, Toasts } from "../components/Shell";
import { keyFromEvent, withoutNumpad } from "../components/ui";
import { recorderOpen, rescueRecording } from "../lib/recording";
import { attachRunBridge, haltAll, pauseRun, resumeRun, stopRun } from "../lib/runner";
import { isTypingTarget } from "../pages/editor/Shortcuts";
import { invoke, hasNativeBridge, onBridgeEvent, platform } from "../platform";
import { startQuick } from "../lib/quick";
import { RECORD_KEY, armedFlows } from "../lib/triggers";
import { errorText } from "../lib/errorText";
import { t, useLocale } from "../i18n";
import { applyProfiles, profileLibrary, wasApplied } from "../lib/keyforgeApply";
import { Home } from "../pages/Home";
import { Library } from "../pages/Library";
import { Onboarding } from "../pages/Onboarding";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { useAccessibilityWatch } from "../components/AccessibilityNeeded";
import { loadPageChunk } from "../lib/lazyPage";
import { startWindowPrefs } from "../lib/windowPrefs";

// Home and the library open instantly; every other screen is its own chunk, fetched the first time it is
// opened (from disk in the desktop / Android shells, from the precache in the PWA). The start-up bundle was
// one 755 kB file that also carried the operator page, billing and the editors.
// A chunk that fails to load (old hashed file after an update, offline) reloads the page once; if it
// fails again the error reaches <ErrorBoundary> below (lib/lazyPage.ts).
const page = <K extends string>(load: () => Promise<Record<K, ComponentType>>, name: K) => lazy(() => loadPageChunk(name, load).then((m) => ({ default: m[name] })));
const EditorPage = page(() => import("../pages/editor/Editor"), "EditorPage");
const CanvasPage = page(() => import("../pages/Canvas"), "CanvasPage");
const LedgerPage = page(() => import("../pages/Ledger"), "LedgerPage");
const AtlasPage = page(() => import("../pages/Atlas"), "AtlasPage");
const KeyforgePage = page(() => import("../pages/Keyforge"), "KeyforgePage");
const CopilotPage = page(() => import("../pages/Copilot"), "CopilotPage");
const StudioPage = page(() => import("../pages/Studio"), "StudioPage");
const FleetPage = page(() => import("../pages/Fleet"), "FleetPage");
const SettingsPage = page(() => import("../pages/Settings"), "SettingsPage");
const NewFlowPage = page(() => import("../pages/NewFlow"), "NewFlowPage");
const ImportFlowPage = page(() => import("../pages/ImportFlow"), "ImportFlowPage");
const BillingReturnPage = page(() => import("../pages/Billing"), "BillingReturnPage");
const BusinessPage = page(() => import("../pages/Business"), "BusinessPage");
const AdminPage = page(() => import("../pages/Admin"), "AdminPage");
const StagePage = page(() => import("../pages/Stage"), "StagePage");

function Guard({ children }: { children: JSX.Element }) {
  const onboarded = useStore((s) => s.settings.onboarded);
  const loc = useLocation();
  // Deep links that must work on a first visit (shared flows, payment return, operator page) skip onboarding.
  // The page that was asked for is carried through onboarding, so e.g. a flow saved from a shared link opens after it.
  if (!onboarded && !/^\/(import|admin|billing|business)/.test(loc.pathname)) return <Navigate to="/welcome" replace state={{ next: loc.pathname + loc.search }} />;
  return children;
}

/** The last `triggers_sync` failure shown as a toast: the sync runs after every library edit, so the same error is shown once. */
let lastSyncError: string | null = null;

function Effects() {
  const settings = useStore((s) => s.settings);
  const flows = useStore((s) => s.flows);
  useEffect(() => applyTheme(settings.theme), [settings.theme]);
  // Windows app: window preferences and the tray texts in the app's language.
  useEffect(() => startWindowPrefs(), []);
  useEffect(() => {
    if (settings.reduceMotion) document.documentElement.setAttribute("data-motion", "reduce");
    else document.documentElement.removeAttribute("data-motion");
  }, [settings.reduceMotion]);
  // In-app Halt hotkey (the native shells also register it globally).
  useEffect(() => {
    const combo = hotkeyToString(settings.haltHotkey);
    const onKey = (e: KeyboardEvent) => {
      const h = keyFromEvent(e);
      const active = useStore.getState().active;
      if (!h || !active) return;
      const pressed = hotkeyToString(h);
      // Saved before number pad keys had their own names.
      const old = hotkeyToString(withoutNumpad(h));
      const is = (saved: string) => pressed === saved || old === saved;
      if (is(combo)) {
        e.preventDefault();
        haltAll();
        return;
      }
      // A run on the Practice Canvas: the flow's own stop and pause keys, as the run bar shows them (the native
      // shells register them for real runs). A plain letter typed into a text field stays text.
      if (active.where !== "canvas" || e.repeat || (h.key.length === 1 && !h.modifiers.some((m) => m !== "shift") && isTypingTarget(e.target))) return;
      const keys = useStore.getState().flows.find((f) => f.id === active.flowId)?.hotkeys;
      if (keys && is(hotkeyToString(keys.stop))) {
        e.preventDefault();
        stopRun(active.runId);
      } else if (keys?.pause && is(hotkeyToString(keys.pause)) && active.state !== "countdown") {
        e.preventDefault();
        if (active.state === "paused") resumeRun(active.runId);
        else pauseRun(active.runId);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [settings.haltHotkey]);
  // Keep native trigger registrations (hotkeys, schedules, device events) in sync with the library.
  // Paused triggers are simply left out, so the native side unregisters them; the flows stay unchanged.
  const paused = settings.pausedTriggers;
  // A file dropped outside a drop zone (Library, editor) must not make the window open it: in the
  // desktop app that replaces the whole UI with the file and there is no way back.
  useEffect(() => {
    const guard = (e: DragEvent) => {
      if (e.defaultPrevented || !e.dataTransfer || !Array.from(e.dataTransfer.types).includes("Files")) return;
      e.preventDefault();
      if (e.type === "dragover") e.dataTransfer.dropEffect = "none";
    };
    window.addEventListener("dragover", guard);
    window.addEventListener("drop", guard);
    return () => {
      window.removeEventListener("dragover", guard);
      window.removeEventListener("drop", guard);
    };
  }, []);
  const ready = useStore((s) => s.ready);
  // Android: hotkey / app triggers need the accessibility service; the badges and the editor say so when it is off.
  useAccessibilityWatch(ready);
  // Runs that triggers start natively show in the run bar and the Ledger like the app's own.
  useEffect(() => {
    if (!hasNativeBridge || !ready) return;
    attachRunBridge();
    void rescueRecording();
  }, [ready]);
  useEffect(() => {
    // Not before the library has loaded: an empty list would unregister every trigger for a moment.
    if (!hasNativeBridge || !ready) return;
    const id = setTimeout(() => {
      // Flows the armed ones call ("run flow") go along: a schedule that fires must be able to resolve them.
      const armed = armedFlows(flows, paused, platform);
      const called = calledFlows(armed, (id) => flows.find((f) => f.id === id));
      void invoke("triggers_sync", { flows: armed, emergencyStop: settings.haltHotkey, gestures: settings.gestures, known: flows.map((f) => f.id), ...(platform === "windows" && settings.recordHotkey ? { recordKey: settings.recordHotkey } : {}), ...(called.length ? { library: called } : {}) })
        .then((r) => {
          const st = useStore.getState();
          // Toast only what is newly failing (this runs after every library edit); the Library badge shows the reason for as long as it lasts.
          const before = st.triggerFailures;
          for (const f of r.failed) if (before[f.flowId] !== f.reason) st.toast("warning", `${f.flowId === RECORD_KEY ? t("settings.recordKey") : (flows.find((x) => x.id === f.flowId)?.name ?? f.flowId)}: ${f.reason}`);
          st.setTriggerFailures(r.failed);
          st.setGesturesActive(r.gesturesActive ?? false);
          lastSyncError = null;
        })
        .catch((e: unknown) => {
          // Triggers did not register: say so (once per distinct error) instead of leaving them silently dead.
          console.warn("triggers_sync failed", e);
          const msg = errorText(e);
          if (msg === lastSyncError) return;
          lastSyncError = msg;
          useStore.getState().toast("error", msg);
        });
    }, 800);
    return () => clearTimeout(id);
  }, [flows, paused, settings.haltHotkey, settings.recordHotkey, settings.gestures, ready]);
  const navigate = useNavigate();
  const go = useRef(navigate);
  go.current = navigate;
  useEffect(() => (ready ? startQuick((to) => go.current(to)) : undefined), [ready]);
  // The recording key, pressed in another app: the recorder page hears it itself while it is open.
  useEffect(() => onBridgeEvent((e) => void (e.kind === "hotkey" && e.action === "record" && !recorderOpen() && go.current("/new/record?now=1"))), []);
  // Keyforge: profiles the user applied on this device come back after a restart and follow every edit
  // (a deleted or disabled profile is switched off natively). Never applied here → nothing is sent.
  const profiles = useStore((s) => s.profiles);
  // The flows that "run flow" mappings start, by id + revision: editing or deleting one re-sends the library, so a
  // key never runs an old copy of a flow.
  const libraryKey = useMemo(() => profileLibrary(profiles, flows).map((f) => `${f.id}@${f.revision}`).sort().join(","), [profiles, flows]);
  useEffect(() => {
    if (!hasNativeBridge || !ready) return;
    let stale = false;
    const id = setTimeout(() => {
      void wasApplied().then((yes) => {
        if (!yes || stale) return;
        applyProfiles(profiles, useStore.getState().flows)
          .then((r) => {
            for (const w of r.warnings) console.warn("keyforge:", w);
          })
          .catch((e: unknown) => console.warn("profiles_apply failed", e));
      });
    }, 900);
    return () => {
      stale = true;
      clearTimeout(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profiles, libraryKey, ready]);
  return null;
}

/**
 * The screen's name in the tab and for a screen reader. Every screen was called "AutoFlow", and opening a flow said
 * nothing at all to someone who cannot see it.
 */
export function ScreenName() {
  const { pathname } = useLocation();
  const locale = useLocale();
  const first = useRef(true);
  const [name, setName] = useState("");
  useEffect(() => {
    let tries = 0;
    // The screen may still be loading.
    const id = setInterval(() => {
      const text = (document.querySelector(".topbar-title :is(h1, h2)") ?? document.querySelector(".onboard h1"))?.textContent?.trim();
      if (!text && ++tries < 50) return;
      clearInterval(id);
      document.title = text ? `${text} – AutoFlow` : "AutoFlow";
      // The first one is read with the page.
      if (!first.current && text) setName(text);
      first.current = false;
    }, 100);
    return () => clearInterval(id);
  }, [pathname, locale]);
  return <div className="sr-only" role="status">{name}</div>;
}

/** The routes inside the error boundary; the boundary resets when the path changes. */
function Screens() {
  const loc = useLocation();
  return (
    <ErrorBoundary resetKey={loc.pathname}>
      <Suspense fallback={<div className="page-loading" role="status" aria-busy="true" />}>
      <Routes>
        <Route path="/welcome" element={<Onboarding />} />
        <Route path="/import" element={<ImportFlowPage />} />
        <Route path="/" element={<Guard><Home /></Guard>} />
        <Route path="/flows" element={<Guard><Library /></Guard>} />
        <Route path="/flows/:id" element={<Guard><EditorPage /></Guard>} />
        <Route path="/new/:kind" element={<Guard><NewFlowPage /></Guard>} />
        <Route path="/canvas" element={<Guard><CanvasPage /></Guard>} />
        <Route path="/stage" element={<Guard><StagePage /></Guard>} />
        <Route path="/ledger" element={<Guard><LedgerPage /></Guard>} />
        <Route path="/ledger/:id" element={<Guard><LedgerPage /></Guard>} />
        <Route path="/atlas" element={<Guard><AtlasPage /></Guard>} />
        <Route path="/atlas/:id" element={<Guard><AtlasPage /></Guard>} />
        <Route path="/keyforge" element={<Guard><KeyforgePage /></Guard>} />
        <Route path="/keyforge/:id" element={<Guard><KeyforgePage /></Guard>} />
        <Route path="/copilot" element={<Guard><CopilotPage /></Guard>} />
        <Route path="/studio" element={<Guard><StudioPage /></Guard>} />
        <Route path="/fleet" element={<Guard><FleetPage /></Guard>} />
        <Route path="/settings" element={<Guard><SettingsPage /></Guard>} />
        <Route path="/billing/return" element={<BillingReturnPage />} />
        <Route path="/business" element={<Guard><BusinessPage /></Guard>} />
        <Route path="/admin" element={<Guard><AdminPage /></Guard>} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      </Suspense>
    </ErrorBoundary>
  );
}

export function App() {
  return (
    <HashRouter>
      <Effects />
      <Screens />
      <ScreenName />
      <PulseBar />
      <Toasts />
      <DialogHost />
    </HashRouter>
  );
}
