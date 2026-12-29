/**
 * Settings → Mouse gestures: the master switch, the on-screen trail, full-screen apps, the apps
 * where gestures never start, and the latest recognitions (diagnostics, kept in memory only).
 */
import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { DEFAULT_GESTURE_EXCLUDED_APPS, GESTURE_SENSITIVITIES, type GestureSensitivity } from "@autoflow/core";
import { Icon } from "../components/Icon";
import { Switch } from "../components/ui";
import { formatRelative, useT } from "../i18n";
import { useStore } from "../lib/store";
import { platform } from "../platform";

export function GestureSettingsCard() {
  const t = useT();
  const g = useStore((s) => s.settings.gestures);
  const update = useStore((s) => s.updateSettings);
  const active = useStore((s) => s.gesturesActive);
  const log = useStore((s) => s.gestureLog);
  const flows = useStore((s) => s.flows);
  const [app, setApp] = useState("");
  const ref = useRef<HTMLElement>(null);
  const { hash } = useLocation();
  useEffect(() => {
    if (hash === "#gestures") ref.current?.scrollIntoView({ block: "start" });
  }, [hash]);

  // A phone has no mouse to draw with: a screen full of switches and .exe names stood between its own settings.
  const [open, setOpen] = useState(platform === "windows" || hash === "#gestures");
  const set = (patch: Partial<typeof g>) => void update({ gestures: { ...g, ...patch } });
  const addApp = () => {
    // "a.exe, b.exe" is two apps.
    const names = app.split(/[,;\n]/).map((x) => x.trim().slice(0, 260)).filter(Boolean);
    if (!names.length) return;
    const have = new Set(g.excludedApps.map((a) => a.toLowerCase()));
    const fresh = names.filter((n) => !have.has(n.toLowerCase()) && have.add(n.toLowerCase()));
    if (fresh.length) set({ excludedApps: [...g.excludedApps, ...fresh].slice(0, 100) });
    setApp("");
  };
  const usedBy = flows.filter((f) => f.trigger.type === "gesture").length;
  const flowName = (id?: string) => flows.find((f) => f.id === id)?.name ?? id ?? "";

  return (
    <section className="card stack" id="gestures" ref={ref}>
      <h3><Icon name="MousePointer2" size={16} /> {t("settings.gestures")}</h3>
      <p className="hint">{t("settings.gestures.sub")}</p>
      {platform !== "windows" && <div className="callout info"><Icon name="Info" size={16} /><span className="small">{t("settings.gestures.windowsOnly")}</span></div>}
      {platform !== "windows" && <button type="button" className="btn sm" style={{ justifySelf: "start" }} aria-expanded={open} onClick={() => setOpen(!open)}><Icon name={open ? "ChevronUp" : "ChevronDown"} size={14} /> {t("settings.gestures.forWindows")}</button>}
      {open && <>
      <div className="row between">
        <span className="label">
          {t("settings.gestures.enabled")}
          {platform === "windows" && (
            <small className="hint" style={{ display: "block" }}>
              {g.enabled ? (active ? t("settings.gestures.watching", { n: usedBy }) : usedBy ? t("settings.gestures.idleFailed") : t("settings.gestures.idle")) : t("settings.gestures.offHint")}
            </small>
          )}
        </span>
        <Switch checked={g.enabled} onChange={(enabled) => set({ enabled })} label={t("settings.gestures.enabled")} />
      </div>
      <div className="row between">
        <span className="label">{t("settings.gestures.trail")}</span>
        <Switch checked={g.trail} onChange={(trail) => set({ trail })} label={t("settings.gestures.trail")} />
      </div>
      <div className="row between">
        <span className="label">
          {t("settings.gestures.fullscreen")}
          <small className="hint" style={{ display: "block" }}>{t("settings.gestures.fullscreenHint")}</small>
        </span>
        <Switch checked={g.skipFullscreen} onChange={(skipFullscreen) => set({ skipFullscreen })} label={t("settings.gestures.fullscreen")} />
      </div>

      <label className="field">
        <span>{t("settings.gestures.sensitivity")}</span>
        <select className="select" value={g.sensitivity} onChange={(e) => set({ sensitivity: e.target.value as GestureSensitivity })}>
          {GESTURE_SENSITIVITIES.map((s) => (
            <option key={s} value={s}>{t(`settings.gestures.sensitivity.${s}`)}</option>
          ))}
        </select>
        <small className="hint">{t("settings.gestures.sensitivityHint")}</small>
      </label>

      <div className="field">
        <span>{t("settings.gestures.excluded")}</span>
        <div className="row wrap" style={{ gap: 6 }}>
          {g.excludedApps.map((a) => (
            <button key={a} type="button" className="badge chip" title={t("settings.gestures.removeApp", { app: a })} aria-label={t("settings.gestures.removeApp", { app: a })} onClick={() => set({ excludedApps: g.excludedApps.filter((x) => x !== a) })}>
              {a} <Icon name="X" size={11} />
            </button>
          ))}
          {g.excludedApps.length === 0 && <span className="small muted">{t("settings.gestures.noExcluded")}</span>}
        </div>
        <div className="row wrap" style={{ gap: 6 }}>
          <input
            className="input mono"
            style={{ flex: "1 1 160px", minWidth: 0 }}
            value={app}
            placeholder="game.exe"
            maxLength={260}
            aria-label={t("settings.gestures.addApp")}
            onChange={(e) => setApp(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                addApp();
              }
            }}
          />
          <button type="button" className="btn" onClick={addApp} disabled={!app.trim()}><Icon name="Plus" size={14} /> {t("settings.gestures.addApp")}</button>
          <button type="button" className="btn ghost" onClick={() => set({ excludedApps: [...DEFAULT_GESTURE_EXCLUDED_APPS] })}>{t("settings.gestures.resetApps")}</button>
        </div>
        <small className="hint">{t("settings.gestures.excludedHint")}</small>
      </div>

      <p className="hint"><Icon name="ShieldCheck" size={13} /> {t("settings.gestures.elevated")}</p>

      {platform === "windows" && (
        <div className="field">
          <span>{t("settings.gestures.recent")}</span>
          {log.length === 0 ? (
            <small className="hint">{t("settings.gestures.recentEmpty")}</small>
          ) : (
            <ul className="gesture-log" aria-live="polite">
              {log.map((r, i) => (
                <li key={`${r.at}-${i}`}>
                  <span className={`badge ${r.outcome === "fired" ? "ok" : r.outcome === "skipped" ? "warn" : ""}`}>{t(`settings.gestures.outcome.${r.outcome}`)}</span>
                  {r.gesture && <span className="gesture-arrows">{r.gesture}</span>}
                  <span className="muted">
                    {r.outcome === "fired" ? flowName(r.flowId) : r.reason ? t(`settings.gestures.reason.${r.reason}`) : ""}
                    {r.app ? ` · ${r.app}` : ""}
                  </span>
                  <span className="small muted" style={{ marginLeft: "auto", flexShrink: 0 }}>{formatRelative(r.at)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      </>}
    </section>
  );
}
