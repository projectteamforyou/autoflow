import { useCallback, memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { LOCALES, hotkeyToString, walkSteps, type LocaleCode } from "@autoflow/core";
import { SuspendedNote } from "./Suspended";
import { Icon } from "./Icon";
import { Modal } from "./ui";
import { StudioPromoLink } from "./StudioPromo";
import { TrialChip } from "./TrialBanner";
import { EditionNote } from "./Edition";
import { useStore } from "../lib/store";
import { cancelPageDialogs, useDialogs, OTHER } from "../lib/dialog";
import { openModalCount, popModal, pushModal } from "../lib/modalStack";
import { blockImeSubmit, isImeKey } from "../lib/ime";
import { haltAll, liveCounters, liveVars, pauseRun, resumeRun, stopRun } from "../lib/runner";
import { formatNumber, setLocale, useLocale, useT } from "../i18n";
import { downloadBackup, startFlow } from "../lib/actions";
import { platform, shell } from "../platform";
import { hasWindowPrefs, setWindowPrefs, useWindowPrefs } from "../lib/windowPrefs";
import { errorText } from "../lib/errorText";
import { durationText } from "./DurationInput";
import { ShortcutsSheet } from "../pages/editor/Shortcuts";

/** `sub`: what a product name stands for. */
const NAV: { to: string; icon: string; key: string; end?: boolean; sub?: string }[] = [
  { to: "/", icon: "Home", key: "nav.home", end: true },
  { to: "/flows", icon: "Workflow", key: "nav.flows" },
  { to: "/canvas", icon: "Target", key: "nav.canvas", sub: "nav.canvas.sub" },
  { to: "/stage", icon: "MonitorPlay", key: "nav.stage", sub: "nav.stage.sub" },
  { to: "/keyforge", icon: "Keyboard", key: "nav.keyforge", sub: "nav.keyforge.sub" },
  { to: "/atlas", icon: "Map", key: "nav.atlas", sub: "nav.atlas.sub" },
  { to: "/ledger", icon: "History", key: "nav.ledger", sub: "nav.ledger.sub" },
];
const NAV2: typeof NAV = [
  { to: "/copilot", icon: "Sparkles", key: "nav.copilot", sub: "nav.copilot.sub" },
  { to: "/studio", icon: "Palette", key: "nav.studio", sub: "nav.studio.sub" },
  { to: "/fleet", icon: "Monitor", key: "nav.fleet", sub: "nav.fleet.sub" },
  { to: "/settings", icon: "Settings", key: "nav.settings" },
];

/** The menus are the same on every page: typing in a page must not draw their links again (each looks through the whole document). */
const Sidebar = memo(function Sidebar({ onCommand }: { onCommand: () => void }) {
  const t = useT();
  const flows = useStore((s) => s.flows.length);
  return (
    <aside className="sidebar" aria-label={t("a11y.mainNav")}>
      <NavLink to="/welcome?step=choose" className="brand" title={t("nav.chooseMode")}>
        <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" />
        <b>AutoFlow</b>
      </NavLink>
      {NAV.map((n) => (
        <NavLink key={n.to} to={n.to} end={n.end} className={({ isActive }) => `nav-link${isActive ? " active" : ""}`}>
          <Icon name={n.icon} />
          <span className="name">{t(n.key)}</span>
          {n.sub && <small className="sub">{t(n.sub)}</small>}
          {n.to === "/flows" && flows > 0 && <span className="count">{flows}</span>}
        </NavLink>
      ))}
      <div className="nav-section">{t("nav.tools")}</div>
      {NAV2.map((n) => (
        <NavLink key={n.to} to={n.to} className={({ isActive }) => `nav-link${isActive ? " active" : ""}`}>
          <Icon name={n.icon} />
          <span className="name">{t(n.key)}</span>
          {n.sub && <small className="sub">{t(n.sub)}</small>}
        </NavLink>
      ))}
      <div className="sidebar-foot">
        <EditionNote compact />
        <StudioPromoLink />
        <ModeSwitch />
        <PlatformChip />
        <button className="btn sm ghost cmd-open" onClick={onCommand}>
          <Icon name="Command" size={15} /> {t("cmd.open")} <kbd style={{ marginLeft: "auto", whiteSpace: "nowrap" }}>Ctrl K</kbd>
        </button>
      </div>
    </aside>
  );
});

const MobileNav = memo(function MobileNav({ open, onMore }: { open: boolean; onMore: () => void }) {
  const t = useT();
  return (
    <nav className="mobile-nav" aria-label={t("a11y.mainNav")}>
      {[NAV[0]!, NAV[1]!, NAV[2]!, NAV[5]!, NAV2[3]!].map((n) => (
        <NavLink key={n.to} to={n.to} end={"end" in n} className={({ isActive }) => (isActive ? "active" : "")}>
          <Icon name={n.icon} size={20} />
          {t(n.key)}
        </NavLink>
      ))}
      <button type="button" onClick={onMore} aria-haspopup="dialog" aria-expanded={open}>
        <Icon name="Menu" size={20} />
        {t("nav.more")}
      </button>
    </nav>
  );
});

/** How far down each visit to a page (history entry) was scrolled. */
const positions = new Map<string, number>();

/**
 * `dense`: a page with many top-bar controls (the flow editor) — tighter spacing and an icon-sized language
 * menu, so title, actions and the global controls stay on one row at common desktop widths (1280–1440 px).
 */
export function Shell({ children, flush, title, actions, dense }: { children: ReactNode; flush?: boolean; title?: ReactNode; actions?: ReactNode; dense?: boolean }) {
  const t = useT();
  const [cmd, setCmd] = useState(false);
  const [more, setMore] = useState(false);
  const [shortcuts, setShortcuts] = useState(false);
  // Back leads to where the list was left, not to its beginning.
  const { key, pathname } = useLocation();
  const visit = `${key} ${pathname}`; // an address typed by hand has the key "default" on every page
  useEffect(() => {
    const el = document.getElementById("main");
    const top = positions.get(visit);
    if (!el) return;
    let left = 30;
    let frame = 0;
    // Long lists grow while they are looked at: tried again until the place is there.
    const back = () => {
      el.scrollTo?.({ top, behavior: "instant" });
      if (Math.abs(el.scrollTop - (top ?? 0)) > 2 && --left > 0) frame = requestAnimationFrame(back);
    };
    if (top) back();
    const note = () => void positions.set(visit, el.scrollTop);
    el.addEventListener("scroll", note, { passive: true });
    const stop = () => cancelAnimationFrame(frame);
    for (const e of ["wheel", "touchstart", "keydown"]) el.addEventListener(e, stop, { passive: true });
    return () => {
      stop();
      el.removeEventListener("scroll", note);
      for (const e of ["wheel", "touchstart", "keydown"]) el.removeEventListener(e, stop);
    };
  }, [visit]);
  const openCommands = useCallback(() => setCmd(true), []);
  const openMore = useCallback(() => setMore(true), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key?.toLowerCase() === "k") {
        e.preventDefault();
        // Not on top of an open dialog: running a command from there would leave the dialog behind on another page.
        const free = openModalCount() === 0;
        setCmd((v) => !v && free);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // Toasts sit below the top bar, whose height depends on the page, language and width (it wraps on a phone).
  const bar = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const root = document.documentElement.style;
    const measure = () => root.setProperty("--af-topbar-bottom", `${Math.round(bar.current?.getBoundingClientRect().bottom ?? 0)}px`);
    measure();
    const ro = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    if (bar.current) ro?.observe(bar.current);
    return () => {
      ro?.disconnect();
      root.removeProperty("--af-topbar-bottom");
    };
  }, []);
  return (
    <div className="shell">
      {/* HashRouter would read "#main" as the route /main, so move focus by hand. */}
      <a href="#main" className="sr-only" onClick={(e) => { e.preventDefault(); document.getElementById("main")?.focus(); }}>{t("a11y.skip")}</a>
      <Sidebar onCommand={openCommands} />
      <div className="main">
        <header ref={bar} className={`topbar${dense ? " dense" : ""}`}>
          <div className="topbar-title row">{title}</div>
          {actions && <div className="topbar-actions">{actions}</div>}
          <TrialChip />
          <PinToggle />
          <div className="topbar-prefs">
            <LangMenu compact={dense} />
            <ThemeToggle />
          </div>
        </header>
        <SuspendedNote />
        <main id="main" tabIndex={-1} className={`content${flush ? " flush" : ""}`}>{children}</main>
      </div>
      <MobileNav open={more} onMore={openMore} />
      {more && <MoreSheet onClose={() => setMore(false)} />}
      {cmd && <CommandPalette onClose={() => setCmd(false)} onShortcuts={() => setShortcuts(true)} />}
      {shortcuts && <ShortcutsSheet pro onClose={() => setShortcuts(false)} />}
    </div>
  );
}

/** Phone bottom nav shows five entries; the rest of NAV/NAV2 live in this sheet. */
const MOBILE_PRIMARY = new Set(["/", "/flows", "/canvas", "/atlas", "/settings"]);

function MoreSheet({ onClose }: { onClose: () => void }) {
  const t = useT();
  const location = useLocation();
  useEffect(() => onClose, [location.pathname]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Modal title={t("nav.more")} icon="Menu" onClose={onClose}>
      <div className="stack-xs">
        {[...NAV, ...NAV2].filter((n) => !MOBILE_PRIMARY.has(n.to)).map((n, i) => (
          <NavLink key={n.to} to={n.to} data-autofocus={i ? undefined : ""} className={({ isActive }) => `nav-link${isActive ? " active" : ""}`} onClick={onClose}>
            <Icon name={n.icon} />
            <span className="name">{t(n.key)}</span>
            {n.sub && <small className="sub">{t(n.sub)}</small>}
          </NavLink>
        ))}
      </div>
      {/* The bar of a phone has no room for them. */}
      <div className="row between more-prefs"><LangMenu /><ThemeToggle /></div>
    </Modal>
  );
}

/** Global Easy/Pro preference: new flows, the Home shortcuts and the default editor follow it. */
function ModeSwitch() {
  const t = useT();
  const mode = useStore((s) => s.settings.defaultMode);
  const update = useStore((s) => s.updateSettings);
  const toast = useStore((s) => s.toast);
  return (
    <div className="stack-xs">
      <span className="nav-section" style={{ margin: "0 2px" }}>{t("settings.defaultMode")}</span>
      <div className="seg" role="group" aria-label={t("settings.defaultMode")} style={{ width: "100%" }}>
        {(["easy", "pro"] as const).map((m) => (
          <button key={m} type="button" aria-pressed={mode === m} style={{ flex: 1, justifyContent: "center" }} onClick={() => { if (mode !== m) { void update({ defaultMode: m }); toast("info", t(`mode.switched.${m}`)); } }}>
            <Icon name={m === "easy" ? "Sparkles" : "Workflow"} size={14} /> {t(`mode.${m}`)}
          </button>
        ))}
      </div>
    </div>
  );
}

function PlatformChip() {
  const t = useT();
  const label = shell === "tauri" ? "Windows" : shell === "capacitor" ? "Android" : t("platform.browser");
  return (
    <NavLink to="/fleet" className="nav-link" style={{ fontSize: 12.5, flexWrap: "wrap", rowGap: 4 }}>
      <Icon name={platform === "windows" ? "Monitor" : platform === "android" ? "Smartphone" : "Globe"} size={16} />
      <span style={{ flex: "1 0 auto" }}>{label}</span>
      <span className={`badge ${shell === "browser" ? "primary" : "ok"}`}>{shell === "browser" ? t("platform.sandbox") : t("platform.native")}</span>
    </NavLink>
  );
}

function LangMenu({ compact }: { compact?: boolean }) {
  const t = useT();
  const loc = useLocale();
  // Compact: only the icon shows; the (transparent) select covers it, so a click or a key opens the usual list.
  return (
    <label className={compact ? "lang-compact" : "row"} style={compact ? undefined : { gap: 6 }} title={compact ? `${t("settings.language")}: ${LOCALES.find((l) => l.code === loc)?.name ?? loc}` : t("settings.language")}>
      <Icon name="Languages" size={16} />
      <select className="select" style={compact ? undefined : { height: 32, width: "auto", paddingRight: 8 }} value={loc} onChange={(e) => void setLocale(e.target.value as LocaleCode).then((ok) => ok || useStore.getState().toast("error", t("err.network")))} aria-label={t("settings.language")}>
        {LOCALES.map((l) => (
          <option key={l.code} value={l.code}>
            {l.name}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * Sets the theme on <html>; returns the clean-up. "System" is resolved here and follows the OS while the app is
 * open: the light-only rules of app.css (badges, notes) match `data-theme="light"`, so without the attribute they
 * kept their dark-theme colors on a light background.
 */
export function applyTheme(theme: "system" | "dark" | "light"): () => void {
  const os = window.matchMedia?.("(prefers-color-scheme: light)");
  const set = () => {
    const now = theme === "system" ? (os?.matches ? "light" : "dark") : theme;
    document.documentElement.setAttribute("data-theme", now);
    // Android draws the clock and battery over the page. Left alone they keep the color of the phone's theme at start.
    void window.Capacitor?.Plugins?.SystemBars?.setStyle?.({ style: now === "dark" ? "DARK" : "LIGHT" })?.catch(() => undefined);
  };
  set();
  if (theme !== "system" || !os?.addEventListener) return () => undefined;
  os.addEventListener("change", set);
  return () => os.removeEventListener("change", set);
}

/** Windows app: keep the window above other windows (the tray's "Always on top" does the same). */
function PinToggle() {
  const t = useT();
  const prefs = useWindowPrefs();
  if (!hasWindowPrefs || !prefs) return null;
  const on = prefs.alwaysOnTop;
  return (
    <button
      className={`btn ghost icon sm${on ? " active" : ""}`}
      onClick={() => void setWindowPrefs({ alwaysOnTop: !on }).catch((e: unknown) => useStore.getState().toast("error", errorText(e)))}
      title={on ? t("window.unpin") : t("window.pin")}
      aria-label={t("settings.alwaysOnTop")}
      aria-pressed={on}
    >
      <Icon name={on ? "Pin" : "PinOff"} size={16} />
    </button>
  );
}

function ThemeToggle() {
  const t = useT();
  const theme = useStore((s) => s.settings.theme);
  const update = useStore((s) => s.updateSettings);
  const next = theme === "dark" ? "light" : theme === "light" ? "system" : "dark";
  return (
    <button className="btn ghost icon sm" onClick={() => void update({ theme: next })} title={t(`settings.theme.${theme}`)} aria-label={t("settings.theme")}>
      <Icon name={theme === "dark" ? "Moon" : theme === "light" ? "Sun" : "Monitor"} size={16} />
    </button>
  );
}

const plain = (x: string): string => x.normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC").toLowerCase();

/** mm:ss (h:mm:ss past an hour) for the Pulse bar clock. */
function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const mm = String(Math.floor(s / 60) % 60).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Always-visible run state with Halt: what is running, where it is in the flow, for how long, and how to stop it. */
export function PulseBar() {
  const t = useT();
  const active = useStore((s) => s.active);
  const halt = useStore((s) => s.settings.haltHotkey);
  const flow = useStore((s) => (s.active ? s.flows.find((f) => f.id === s.active!.flowId) : undefined));
  const navigate = useNavigate();
  // Re-render twice a second while a run is active: the clock and the loop counter are not in the store.
  const [, tick] = useState(0);
  const [showVars, setShowVars] = useState(false);
  const runId = active?.runId;
  // Opened for one run: the values of the next one are not put on screen unasked.
  useEffect(() => setShowVars(false), [runId]);
  useEffect(() => {
    if (!runId) return;
    const id = setInterval(() => tick((n) => n + 1), 500);
    return () => clearInterval(id);
  }, [runId]);
  const steps = useMemo(() => {
    const m = new Map<string, string>();
    if (flow) walkSteps(flow.steps, (s) => void (s.label && m.set(s.id, s.label)));
    return m;
  }, [flow]);
  if (!active) return null;
  const paused = active.state === "paused";
  const counting = active.state === "countdown";
  // Step line: "Click · Submit button"; the type alone when the step has no label.
  const stepName = active.stepId ? [active.stepType ? t(`step.${active.stepType}`) : "", steps.get(active.stepId) ?? ""].filter(Boolean).join(" · ") : "";
  // Loop rounds come from the engine in this page (canvas runs); native runs do not report them.
  const round = liveCounters(active.runId)?.iterations ?? 0;
  // "312 of 1,000 · about 4 min left", from the pace so far. A pause stretches the estimate, so none is given then.
  const done = active.round && active.rounds ? active.round : 0;
  const pace = done > 2 ? (Date.now() - active.roundsSince!) / (done - 1) : 0;
  const left = pace && !paused ? pace * (active.rounds! - done + 1) : 0;
  const vars = liveVars(active.runId);
  const pauseKey = flow?.hotkeys.pause ? hotkeyToString(flow.hotkeys.pause) : undefined;
  const stopKey = flow ? hotkeyToString(flow.hotkeys.stop) : undefined;
  return (
    // aria-live off: the clock and step line change constantly and would be read out non-stop; run start/end is announced by toasts.
    <div className="pulse" role="status" aria-live="off">
      <span className={`beat${paused ? " paused" : counting ? " countdown" : ""}`} />
      <div className="grow" style={{ minWidth: 0 }}>
        <div className="row" style={{ gap: 8 }}>
          <span className="truncate" style={{ fontWeight: 650 }}>{active.flowName}</span>
          <time className="small mono muted" title={t("stage.hud.elapsed")}>{active.state === "waiting" ? "" : clock(Date.now() - active.startedAt)}</time>
        </div>
        <div className="small muted truncate">
          {counting ? t("pulse.countdown", { s: Math.ceil((active.countdownMs ?? 0) / 1000) }) : t(`pulse.state.${active.state}`)}
          {stepName && !counting ? ` · ${stepName}` : ""}
          {done ? ` · ${t("pulse.progress", { n: formatNumber(done), total: formatNumber(active.rounds!) })}${left >= 5000 ? ` · ${t("pulse.left", { time: durationText(left < 60_000 ? Math.ceil(left / 5000) * 5000 : Math.round(left / 60_000) * 60_000, "s", t) })}` : ""}` : round > 0 ? ` · ${t("pulse.round", { n: round })}` : ""} · {active.where === "canvas" ? t("pulse.canvas") : t("pulse.native")} · {t("pulse.actions", { n: active.actions })}
        </div>
      </div>
      {showVars && (
        <div className="pulse-vars card" id="pulse-vars" role="region" aria-label={t("pulse.vars")} tabIndex={0}>
          <b className="small">{t("pulse.vars")}</b>
          {vars.length ? <dl>{vars.map(([k, v]) => <div key={k}><dt className="mono">{k}</dt><dd className="mono" title={v}>{v === "" ? "—" : v}</dd></div>)}</dl> : <p className="small muted">{t("pulse.noVars")}</p>}
        </div>
      )}
      {(vars.length > 0 || showVars) && (
        <button className="btn ghost icon sm" onClick={() => setShowVars(!showVars)} aria-expanded={showVars} aria-controls="pulse-vars" title={t("pulse.vars")} aria-label={t("pulse.vars")}>
          <Icon name="Variable" size={16} />
        </button>
      )}
      {active.where === "canvas" && (
        <button className="btn ghost icon sm" onClick={() => navigate(`/canvas?flow=${encodeURIComponent(active.flowId)}`)} title={t("nav.canvas")} aria-label={t("nav.canvas")}>
          <Icon name="Eye" size={16} />
        </button>
      )}
      {flow && (
        <button className="btn ghost icon sm" onClick={() => navigate(`/flows/${flow.id}${active.stepId ? `?step=${encodeURIComponent(active.stepId)}` : ""}`)} title={t("ledger.fix")} aria-label={t("ledger.fix")}>
          <Icon name="Pen" size={16} />
        </button>
      )}
      <button className="btn sm" onClick={() => (paused ? resumeRun(active.runId) : pauseRun(active.runId))} disabled={counting || active.state === "waiting"} title={pauseKey}>
        <Icon name={paused ? "Play" : "Pause"} size={15} />
        {paused ? t("pulse.resume") : t("pulse.pause")}
        {pauseKey && <kbd className="pulse-key">{pauseKey}</kbd>}
      </button>
      <button className="btn sm" onClick={() => stopRun(active.runId)} title={stopKey}>
        <Icon name="Square" size={14} /> {t("pulse.stop")}
        {stopKey && <kbd className="pulse-key">{stopKey}</kbd>}
      </button>
      <button className="btn sm halt" onClick={haltAll} title={hotkeyToString(halt)}>
        <Icon name="OctagonX" size={15} /> {t("pulse.halt")}
      </button>
    </div>
  );
}

export function Toasts() {
  const t = useT();
  const toasts = useStore((s) => s.toasts);
  const dismiss = useStore((s) => s.dismissToast);
  const icon = { success: "Check", error: "OctagonX", warning: "ShieldAlert", info: "Info" } as const;
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((tt) => (
        <div key={tt.id} className={`toast ${tt.kind}`} role={tt.kind === "error" ? "alert" : "status"}>
          <Icon name={icon[tt.kind]} size={18} />
          <div className="grow">{tt.text}</div>
          {tt.action && (
            <button className="btn sm" onClick={() => { tt.action!.run(); dismiss(tt.id); }}>
              {tt.action.label}
            </button>
          )}
          <button className="btn ghost icon sm" onClick={() => dismiss(tt.id)} aria-label={t("common.dismiss")}>
            <Icon name="X" size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function DialogHost() {
  const t = useT();
  const stack = useDialogs((s) => s.stack);
  const close = useDialogs((s) => s.close);
  const { pathname } = useLocation();
  const shown = useRef(pathname);
  // A layout effect runs before the new page's own effects: a question that page asks on arrival is not closed.
  useLayoutEffect(() => {
    if (shown.current === pathname) return;
    shown.current = pathname;
    cancelPageDialogs();
  }, [pathname]);
  const top = stack[stack.length - 1];
  // Per question: one that opens on top (to discard what was typed?) must not cost what was typed below it.
  const [typed, setTyped] = useState<{ id: number; value: string }[]>([]);
  if (!top) return null;
  const value = typed.find((x) => x.id === top.id)?.value ?? top.input?.value ?? "";
  const setValue = (v: string) => setTyped((all) => [...all.filter((x) => x.id !== top.id && stack.some((d) => d.id === x.id)), { id: top.id, value: v }]);
  const submit = () => close(top.id, { ok: true, value });
  return (
    <Modal
      key={top.id}
      dirty={top.input?.type === "textarea" && value !== (top.input.value ?? "")}
      title={top.title}
      icon={top.tone === "danger" ? "ShieldAlert" : top.tone === "warning" ? "ShieldAlert" : undefined}
      onClose={() => close(top.id, { ok: false })}
      footer={
        <>
          <button className="btn" data-autofocus={top.tone === "warning" || top.tone === "danger" ? "" : undefined} onClick={() => close(top.id, { ok: false })}>{top.cancelLabel ?? t("common.cancel")}</button>
          {top.otherLabel && <button className="btn" onClick={() => close(top.id, { ok: true, value: OTHER })}>{top.otherLabel}</button>}
          <button className={`btn ${top.tone === "danger" ? "danger" : "primary"}`} onClick={submit}>{top.confirmLabel ?? t("common.ok")}</button>
        </>
      }
    >
      {top.body && <div className="muted" style={{ whiteSpace: "pre-line" }}>{top.body}</div>}
      {top.input && (
        <form onKeyDown={blockImeSubmit} onSubmit={(e) => { e.preventDefault(); submit(); }} className="field">
          <span>{top.input.label}</span>
          {top.input.type === "textarea" ? (
            <textarea className="textarea mono" value={value} onChange={(e) => setValue(e.target.value)} placeholder={top.input.placeholder} rows={6} />
          ) : (
            <input className="input" type={top.input.type ?? "text"} value={value} onChange={(e) => setValue(e.target.value)} placeholder={top.input.placeholder} autoComplete="off" />
          )}
        </form>
      )}
    </Modal>
  );
}

function CommandPalette({ onClose, onShortcuts }: { onClose: () => void; onShortcuts: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const flows = useStore((s) => s.flows);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const location = useLocation();
  useEffect(() => onClose, [location.pathname]); // eslint-disable-line react-hooks/exhaustive-deps
  const listId = useId();
  const list = useRef<HTMLUListElement>(null);
  // Counts as an open dialog (Android Back closes it) and gives the focus back to where it was.
  const [prev] = useState(() => document.activeElement as HTMLElement | null); // read before autoFocus moves it
  useEffect(() => {
    const id = pushModal();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !e.isComposing && onClose();
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      popModal(id);
      if (prev?.isConnected) prev.focus();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // The arrow keys can move past the visible part of the list.
  // void: Chrome answers with a promise since 2026, which React would take for a cleanup and stop the whole screen.
  useEffect(() => void list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" }), [sel]);
  const items = useMemo(() => {
    const newFlow = useStore.getState().settings.defaultMode === "pro" ? "/new/pro" : "/new/click";
    const base: { icon: string; label: string; also?: string; go: string | (() => void) }[] = [
      { icon: "Plus", label: t("flows.new"), go: newFlow },
      { icon: "MousePointerClick", label: t("home.quick.click"), go: "/new/click" },
      { icon: "Target", label: t("home.quick.multi"), go: "/new/multiClick" },
      { icon: "Keyboard", label: t("home.quick.keys"), go: "/new/keys" },
      { icon: "Radio", label: t("home.quick.record"), go: "/new/record" },
      { icon: "Table", label: t("home.quick.table"), go: "/new/table" },
      { icon: "Workflow", label: t("home.quick.pro"), go: "/new/pro" },
      ...[...NAV, ...NAV2].map((n) => ({ icon: n.icon, label: t(n.key), also: `${n.to.slice(1)} ${n.sub ? t(n.sub) : ""} ${n.to === "/settings" ? `language dark light mode appearance backup restore wipe ${["palette.settings.words", "settings.language", "settings.theme", "settings.halt", "settings.ledgerRetention", "settings.defaultMode"].map((k) => t(k)).join(" ")}` : ""}`, go: n.to })),
      { icon: "Trash2", label: t("trash.title"), also: "trash deleted restore", go: "/flows?trash" },
      { icon: "Keyboard", label: t("shortcuts.title"), also: "keyboard shortcuts keys", go: onShortcuts },
      { icon: "OctagonX", label: t("palette.halt"), go: () => haltAll() },
      { icon: "Upload", label: t("import.file"), also: "import restore", go: "/flows?import" },
      { icon: "Download", label: t("palette.backup"), go: () => downloadBackup() },
      // Same cycle as the top-bar button: dark → light → system.
      { icon: "Moon", label: t("palette.theme"), also: `theme dark light ${t("settings.theme.dark")} ${t("settings.theme.light")}`, go: () => { const st = useStore.getState(); const cur = st.settings.theme; void st.updateSettings({ theme: cur === "dark" ? "light" : cur === "light" ? "system" : "dark" }); } },
      ...[...new Set(flows.map((f) => f.folder).filter((x): x is string => !!x))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).map((x) => ({ icon: "Folder", label: t("palette.folder", { name: x }), go: `/flows?folder=${encodeURIComponent(x)}` })),
      ...flows.map((f) => ({ icon: f.icon, label: f.name, go: `/flows/${f.id}` })),
      ...flows.map((f) => ({ icon: "Play", label: t("palette.run", { name: f.name }), go: () => void startFlow(f, navigate) })),
    ];
    // Words in any order, without accents; pages answer to their English names, too.
    const words = plain(q).split(/\s+/).filter(Boolean);
    return words.length ? base.filter((i) => { const text = plain(`${i.label} ${i.also ?? ""}`); return words.every((w) => text.includes(w)); }) : base;
  }, [q, flows, t, navigate]);
  // Only the first 40 matches are rendered, so keyboard selection is clamped to those.
  const shown = useMemo(() => items.slice(0, 40), [items]);
  const go = (i: number) => {
    const it = shown[i];
    if (it) {
      if (typeof it.go === "function") it.go();
      else navigate(it.go);
      onClose();
    }
  };
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette-cmd" role="dialog" aria-modal="true" aria-label={t("cmd.open")}>
        <input
          autoFocus
          placeholder={t("cmd.placeholder")}
          value={q}
          onChange={(e) => { setQ(e.target.value); setSel(0); }}
          onKeyDown={(e) => {
            // Enter / arrows that belong to an IME composition (Korean, Japanese…) confirm or move inside it.
            if (isImeKey(e)) return;
            if (e.key === "ArrowDown") { e.preventDefault(); setSel((s) => Math.min(shown.length - 1, s + 1)); }
            if (e.key === "ArrowUp") { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
            // Handled here: the same key press would also reach the main button of a dialog that opens now, and close it.
            if (e.key === "Enter") { e.preventDefault(); go(sel); }
            // The field is the only stop of this dialog; Tab must not wander into the page behind it.
            if (e.key === "Tab") e.preventDefault();
          }}
          aria-label={t("cmd.placeholder")}
          role="combobox"
          aria-expanded
          aria-controls={listId}
          aria-activedescendant={shown[sel] ? `${listId}-${sel}` : undefined}
        />
        <ul role="listbox" ref={list} id={listId} aria-label={t("cmd.open")} tabIndex={-1}>
          {shown.map((it, i) => (
            <li key={`${it.label}-${i}`} id={`${listId}-${i}`} role="option" aria-selected={i === sel} onMouseMove={() => setSel(i)} onClick={() => go(i)}>
              <Icon name={it.icon} size={16} />
              <span className="truncate">{it.label}</span>
            </li>
          ))}
          {items.length === 0 && <li className="muted" role="presentation">{t("common.noResults")}</li>}
        </ul>
      </div>
    </div>
  );
}
