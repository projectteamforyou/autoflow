import { DurationInput } from "../components/DurationInput";
import { applyProfiles, useKeyforgeState, type KeyforgeState } from "../lib/keyforgeApply";
import { clearPendingProfile, parkPendingProfile } from "../lib/pendingEdit";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { InputProfileSchema, createProfile, findConflicts, hotkeyToString, newId, sourceKey, stableStringify, type InputOutput, type InputProfile, type InputSource, type Mapping, type MappingConflict, type ProfileRule } from "@autoflow/core";
import { Shell } from "../components/Shell";
import { Icon } from "../components/Icon";
import { Empty, Field, HotkeyInput, Range, Seg, Switch, download, keyFromEvent, pickFile } from "../components/ui";
import { useStore } from "../lib/store";
import { confirmDialog, promptDialog } from "../lib/dialog";
import { getLocale, useT } from "../i18n";
import { hasNativeBridge } from "../platform";
import { errorText } from "../lib/errorText";
import { AppInput } from "./editor/NativePickers";

const PROFILE_FORMAT = "autoflow.profile";

export function KeyforgePage() {
  const t = useT();
  const { id } = useParams();
  const navigate = useNavigate();
  const profiles = useStore((s) => s.profiles);
  const save = useStore((s) => s.saveProfile);
  const profile = profiles.find((p) => p.id === id);
  const here = useKeyforgeState();
  const waiting = hasNativeBridge && here.applied === false;

  const create = async () => {
    const p = createProfile(t("keyforge.newProfile"), newId("p"));
    if (!profiles.length) p.priority = 0;
    await save(p);
    navigate(`/keyforge/${p.id}`);
  };

  const open = async () => {
    const file = await pickFile(".json,application/json");
    if (!file) return;
    const { toast } = useStore.getState();
    try {
      if (file.size > 2_000_000) return toast("error", t("import.tooLarge"));
      const data = JSON.parse(await file.text()) as { format?: unknown; profile?: unknown };
      const r = InputProfileSchema.safeParse(data?.format === PROFILE_FORMAT ? data.profile : data);
      if (!r.success) return toast("error", t("keyforge.importBad"));
      const now = new Date().toISOString();
      // Off at first: it can start apps and type texts, and it would remap keys the moment it is here.
      // Entries of their own (two of one id would be edited together), and none that leads to a layer it does not have.
      const layerIds = new Set(r.data.layers.map((l) => l.id));
      const layers = r.data.layers.map((l) => ({ ...l, mappings: l.mappings.filter((m) => m.to.kind !== "layer" || layerIds.has(m.to.layerId)).map((m) => ({ ...m, id: newId("m") })) }));
      const p = { ...r.data, layers, textExpansions: r.data.textExpansions.map((x) => ({ ...x, id: newId("x") })), id: newId("p"), enabled: false, createdAt: now, updatedAt: now };
      await save(p);
      toast("info", t("keyforge.imported", { name: p.name }));
      navigate(`/keyforge/${p.id}`);
    } catch (e) {
      toast("error", e instanceof SyntaxError ? t("keyforge.importBad") : errorText(e));
    }
  };

  const apply = async () => {
    try {
      const { profiles, flows } = useStore.getState();
      const r = await applyProfiles(profiles, flows);
      useStore.getState().toast("success", t("keyforge.applied", { name: profiles.find((p) => p.id === r.active)?.name ?? "—" }));
      for (const w of r.warnings) useStore.getState().toast("warning", w);
    } catch (e) {
      useStore.getState().toast("error", errorText(e));
    }
  };

  if (profile) return <ProfileEditor key={profile.id} profile={profile} onApply={apply} />;

  return (
    <Shell title={<h2>{t("nav.keyforge")}</h2>} actions={<div className="row"><button className="btn sm" onClick={() => void open()}><Icon name="Upload" size={15} /> {t("keyforge.import")}</button><button className="btn sm primary" onClick={create}><Icon name="Plus" size={15} /> {t("keyforge.create")}</button></div>}>
      <div className="page">
        <div className="page-head">
          <div>
            <h1>{t("keyforge.title")}</h1>
            <p>{t("keyforge.sub")}</p>
          </div>
        </div>
        {!hasNativeBridge && (
          <div className="callout info small"><Icon name="Info" size={16} /> {t("keyforge.webNote")}</div>
        )}
        {waiting && profiles.some((p) => p.enabled) && <NotApplied onApply={apply} />}
        {profiles.length === 0 ? (
          <div className="card">
            <Empty icon="Keyboard" title={t("keyforge.empty")} body={t("keyforge.emptyBody")} action={<button className="btn primary" onClick={create}><Icon name="Plus" size={16} /> {t("keyforge.create")}</button>} />
          </div>
        ) : (
          <div className="grid auto">
            {profiles.map((p) => {
              const conflicts = findConflicts(p);
              return (
                <div key={p.id} className="card hover flow-card" onClick={() => navigate(`/keyforge/${p.id}`)} role="link" tabIndex={0} onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) navigate(`/keyforge/${p.id}`); }}>
                  <div className="row">
                    <div className="tile-icon" style={{ background: "linear-gradient(135deg,#EC4899,#7C5CFF)" }}><Icon name="Keyboard" /></div>
                    <div className="grow" style={{ minWidth: 0 }}>
                      <b className="truncate" style={{ display: "block" }}>{p.name}</b>
                      <span className="small muted">{p.rules.length ? p.rules.map((r) => ruleLabel(r, t)).join(" · ") : t("keyforge.default")}</span>
                    </div>
                    <ProfileState profile={p} here={here} />
                  </div>
                  <div className="meta">
                    <span className="badge">{t("keyforge.mappingsN", { n: p.layers.reduce((a, l) => a + l.mappings.length, 0) })}</span>
                    {p.textExpansions.length > 0 && <span className="badge">{t("keyforge.expansionsN", { n: p.textExpansions.length })}</span>}
                    {profiles.length > 1 && <span className="badge">{t("keyforge.priorityN", { n: p.priority })}</span>}
                    {conflicts.length > 0 && <span className="badge warn">{t("keyforge.conflictsN", { n: conflicts.length })}</span>}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Shell>
  );
}

/** Whether a profile changes keys right now. "On" alone was also shown for profiles that nobody had applied yet. */
function ProfileState({ profile: p, here }: { profile: InputProfile; here: KeyforgeState }) {
  const t = useT();
  if (!p.enabled) return <span className="badge">{t("common.off")}</span>;
  if (!hasNativeBridge || here.applied === null) return <span className="badge ok">{t("common.on")}</span>;
  if (!here.applied) return <span className="badge warn">{t("keyforge.state.waiting")}</span>;
  return here.active === p.id ? <span className="badge ok"><Icon name="Check" size={12} /> {t("keyforge.state.active")}</span> : <span className="badge" title={t("keyforge.state.idleHint")}>{t("keyforge.state.idle")}</span>;
}

function NotApplied({ onApply }: { onApply: () => void }) {
  const t = useT();
  return (
    <div className="callout warn" role="status" style={{ alignItems: "center", flexWrap: "wrap" }}>
      <Icon name="Info" size={16} />
      <span className="grow small" style={{ flexBasis: 200, minWidth: 0 }}>{t("keyforge.notApplied")}</span>
      <button className="btn sm primary" onClick={onApply}><Icon name="Zap" size={15} /> {t("keyforge.apply")}</button>
    </div>
  );
}

function ruleLabel(r: ProfileRule, t: (k: string, p?: Record<string, string | number>) => string): string {
  if (r.kind === "app") return r.app;
  if (r.kind === "device") return r.name;
  return `${r.from}–${r.to}`;
}

const KB_ROWS: { k: string; w?: string; label?: string }[][] = [
  [{ k: "Escape", label: "Esc" }, { k: "F1" }, { k: "F2" }, { k: "F3" }, { k: "F4" }, { k: "F5" }, { k: "F6" }, { k: "F7" }, { k: "F8" }, { k: "F9" }, { k: "F10" }, { k: "F11" }, { k: "F12" }],
  [{ k: "`" }, { k: "1" }, { k: "2" }, { k: "3" }, { k: "4" }, { k: "5" }, { k: "6" }, { k: "7" }, { k: "8" }, { k: "9" }, { k: "0" }, { k: "-" }, { k: "=" }, { k: "Backspace", w: "w2", label: "⌫" }],
  [{ k: "Tab", w: "w15" }, ..."QWERTYUIOP".split("").map((k) => ({ k })), { k: "[" }, { k: "]" }, { k: "\\", w: "w15" }],
  [{ k: "CapsLock", w: "w2", label: "Caps" }, ..."ASDFGHJKL".split("").map((k) => ({ k })), { k: ";" }, { k: "'" }, { k: "Enter", w: "w2" }],
  [{ k: "Shift", w: "w25" }, ..."ZXCVBNM".split("").map((k) => ({ k })), { k: "," }, { k: "." }, { k: "/" }, { k: "Shift", w: "w25" }],
  [{ k: "Control", w: "w15", label: "Ctrl" }, { k: "Meta", w: "w15", label: "Win" }, { k: "Alt", w: "w15" }, { k: "Space", w: "w6" }, { k: "AltGraph", w: "w15", label: "Alt" }, { k: "ContextMenu", w: "w15", label: "Menu" }, { k: "Control", w: "w15", label: "Ctrl" }],
];

/** The block right of the letters and the number pad; the Korean and Japanese keys sit beside the space bar there. */
const KB_NAV: typeof KB_ROWS = [
  [{ k: "Insert", label: "Ins" }, { k: "Home" }, { k: "PageUp", label: "PgUp" }],
  [{ k: "Delete", label: "Del" }, { k: "End" }, { k: "PageDown", label: "PgDn" }],
  [{ k: "" }, { k: "ArrowUp", label: "↑" }, { k: "" }],
  [{ k: "ArrowLeft", label: "←" }, { k: "ArrowDown", label: "↓" }, { k: "ArrowRight", label: "→" }],
  [{ k: "HangulMode", label: "한/영" }, { k: "HanjaMode", label: "한자" }],
];
const KB_PAD: typeof KB_ROWS = [
  [{ k: "NumLock", label: "Num" }, { k: "NumpadDivide", label: "/" }, { k: "NumpadMultiply", label: "*" }, { k: "NumpadSubtract", label: "-" }],
  ["7", "8", "9"].map((n) => ({ k: `Numpad${n}`, label: n })).concat({ k: "NumpadAdd", label: "+" }),
  ["4", "5", "6"].map((n) => ({ k: `Numpad${n}`, label: n })).concat({ k: "", label: "" }),
  ["1", "2", "3"].map((n) => ({ k: `Numpad${n}`, label: n })).concat({ k: "", label: "" }),
  [{ k: "Numpad0", label: "0", w: "w2" }, { k: "NumpadDecimal", label: "." }, { k: "" }],
];

/** ";sig1", ";sig2" …: the first that is neither taken nor in the way of another. */
function freeAbbreviation(p: InputProfile): string {
  for (let n = p.textExpansions.length + 1; ; n++) {
    const a = `;${n < 10 ? "sig" : n < 100 ? "sg" : "s"}${n}`;
    if (!p.textExpansions.some((x) => x.abbreviation && (a.includes(x.abbreviation) || x.abbreviation.includes(a)))) return a;
  }
}

/** The first layer of every profile is stored with an English name. */
const layerName = (l: { id: string; name: string }, t: (k: string) => string): string => (l.id === "base" && l.name === "Base" ? t("keyforge.baseLayer") : l.name);

/** A profile without its save time, as it is stored. */
function contentOf(p: InputProfile): string {
  const r = InputProfileSchema.safeParse(p);
  return stableStringify({ ...(r.success ? r.data : p), updatedAt: "" });
}

/**
 * The profile with what the schema refuses taken back: an entry as it was in `saved`, or left out when it is new.
 * The rules only mean something together (a profile without its time rule is active all day): all as they were.
 * Itself when all is fine, null when it is not about entries.
 */
export function withoutInvalid(p: InputProfile, saved?: InputProfile): InputProfile | null {
  let cur = p;
  for (let tries = 0; tries < 50; tries++) {
    const r = InputProfileSchema.safeParse(cur);
    if (r.success) return cur;
    const path = r.error.issues[0]!.path;
    // The innermost list entry the issue is in: textExpansions.3, rules.0, layers.0.mappings.2
    let at = -1;
    for (let i = 0; i < path.length; i++) if (typeof path[i] === "number" && path[i - 1] !== "layers") at = i;
    if (at < 0) return null;
    const next = structuredClone(cur);
    let list: unknown = next;
    for (const k of path.slice(0, at)) list = (list as Record<string | number, unknown>)[k];
    if (!Array.isArray(list)) return null;
    if (path[0] === "rules" && saved && cur.rules !== saved.rules) {
      cur = { ...next, rules: saved.rules };
      continue;
    }
    const entry = list[path[at] as number] as { id?: string };
    const before = [...(saved?.textExpansions ?? []), ...(saved?.layers.flatMap((l) => l.mappings) ?? [])].find((x) => x.id === entry.id);
    if (before && JSON.stringify(before) !== JSON.stringify(entry)) list.splice(path[at] as number, 1, structuredClone(before));
    else list.splice(path[at] as number, 1);
    cur = next;
  }
  return null;
}

/** What is missing, in words: "textExpansions.0.abbreviation: String must contain at least 2 character(s)" helped nobody. */
function invalidText(p: InputProfile, path: (string | number)[], t: (k: string, p?: Record<string, string | number>) => string): string | null {
  const [list, at, field] = path;
  if (list === "textExpansions" && field === "abbreviation") return t("keyforge.invalid.abbr", { abbr: p.textExpansions[Number(at)]?.abbreviation || "—" });
  if (list === "rules") return t(p.rules[Number(at)]?.kind === "app" ? "keyforge.rule.appMissing" : "keyforge.invalid.time");
  return null;
}

function ProfileEditor({ profile, onApply }: { profile: InputProfile; onApply: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const save = useStore((s) => s.saveProfile);
  const del = useStore((s) => s.deleteProfile);
  const flows = useStore((s) => s.flows);
  const [p, setP] = useState(profile);
  const [layerId, setLayerId] = useState(profile.layers[0]!.id);
  const [tab, setTab] = useState<"keys" | "mouse" | "text" | "rules">("keys");
  const [pressed, setPressed] = useState<string | null>(null);
  const [testOut, setTestOut] = useState<string>("");
  /** The mapping just added: its key field listens at once, so "click Caps, press Ctrl" is all there is to it. */
  const fresh = useRef<string | null>(null);
  const here = useKeyforgeState();
  const waiting = hasNativeBridge && here.applied === false;
  const layer = p.layers.find((l) => l.id === layerId) ?? p.layers[0]!;
  const flowHotkeys = flows.flatMap((f) => [...(f.trigger.type === "hotkey" ? [{ flowId: f.id, hotkey: f.trigger.hotkey }] : []), ...(f.hotkeys.start ? [{ flowId: f.id, hotkey: f.hotkeys.start }] : [])]);
  const conflicts = useMemo(() => findConflicts(p, flowHotkeys), [p, flowHotkeys]);

  // Debounced autosave; the latest edit is flushed on unmount so leaving quickly never loses it.
  const pRef = useRef(p);
  const dirtyRef = useRef(false);
  const deletedRef = useRef(false);
  // An edit the schema rejects (a 1-letter abbreviation, an empty time) is kept here and not saved,
  // with a visible reason, instead of failing silently and losing every edit made after it.
  const invalid = useMemo(() => {
    const r = InputProfileSchema.safeParse(p);
    if (r.success) return null;
    return invalidText(p, r.error.issues[0]!.path, t) ?? `${r.error.issues[0]!.path.join(".")}: ${r.error.issues[0]!.message}`;
  }, [p, t]);
  // What this editor saved last, to tell its own saves from those of another tab or a sync.
  const own = useRef(contentOf(profile));
  useEffect(() => {
    const now = contentOf(profile);
    if (now === own.current) return;
    own.current = now;
    if (dirtyRef.current) useStore.getState().toast("warning", t("keyforge.changedElsewhere"));
    else setP(profile);
  }, [profile, t]);
  const savedRef = useRef(profile);
  savedRef.current = profile;
  const invalidRef = useRef(invalid);
  invalidRef.current = invalid;
  const saveQuietly = (next: InputProfile) => {
    own.current = contentOf(next);
    return save(next).then(
      // A newer edit made while this save ran keeps its parked copy until its own save.
      () => { if (!dirtyRef.current) clearPendingProfile(next.id); },
      (e) => useStore.getState().toast("error", t("editor.notSaved", { issue: errorText(e) })),
    );
  };
  useEffect(() => {
    pRef.current = p;
    // Opening a profile is not an edit: saving it unchanged would only bump updatedAt (and re-upload it on sync).
    if (p === profile) return;
    dirtyRef.current = true;
    if (invalid) return;
    const id = setTimeout(() => {
      dirtyRef.current = false;
      void saveQuietly(p);
    }, 500);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p, save, invalid]);
  // Closing the tab/window, reloading or the app going to the background inside the 500 ms debounce: flush
  // now, and park a synchronous copy because Chromium drops IndexedDB writes started during unload
  // (lib/pendingEdit.ts; the next start saves it).
  useEffect(() => {
    const flush = () => {
      if (!dirtyRef.current || deletedRef.current) return;
      // One unfinished entry must not cost everything edited after it (it stays here, still to be finished).
      const good = withoutInvalid(pRef.current, savedRef.current);
      if (!good) return;
      parkPendingProfile(good);
      dirtyRef.current = good !== pRef.current;
      void saveQuietly(good);
    };
    const onHidden = () => document.visibilityState === "hidden" && flush();
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onHidden);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [save]);
  useEffect(
    () => () => {
      if (!dirtyRef.current || deletedRef.current) return;
      // One unfinished entry (a 1-letter abbreviation) must not cost everything edited after it.
      const good = withoutInvalid(pRef.current, savedRef.current);
      if (good) void saveQuietly(good);
      if (good !== pRef.current) useStore.getState().toast("warning", t(good ? "keyforge.leftInvalid" : "editor.leftUnsaved", { name: pRef.current.name.trim() || "?", issue: invalidRef.current ?? "" }));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [save],
  );

  /** Apply pressed within the half second before an edit is saved: that edit is part of it. */
  const applyNow = async () => {
    if (dirtyRef.current && !invalidRef.current) {
      dirtyRef.current = false;
      await saveQuietly(pRef.current);
    }
    onApply();
  };

  const setLayer = (mappings: Mapping[]) => setP({ ...p, layers: p.layers.map((l) => (l.id === layer.id ? { ...l, mappings } : l)) });
  const mappedKeys = new Set(layer.mappings.filter((m) => m.from.kind === "key" && m.from.modifiers.length === 0).map((m) => (m.from as { key: string }).key.toUpperCase()));

  // Live tester: shows what a key press would produce under this layer.
  useEffect(() => {
    if (tab !== "keys") return;
    const down = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
      const h = keyFromEvent(e);
      if (!h) return;
      setPressed(h.key.toUpperCase());
      const m = layer.mappings.find((x) => x.enabled && x.from.kind === "key" && sourceKey(x.from) === sourceKey({ kind: "key", key: h.key, modifiers: h.modifiers }));
      setTestOut(`${hotkeyToString(h)} → ${m ? outputLabel(m.to, t, flows, p.layers.map((l) => ({ id: l.id, name: layerName(l, t) }))) : t("keyforge.passThrough")}`);
    };
    const up = () => setPressed(null);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, [tab, layer, t, flows, p.layers]);

  const removeLayer = async () => {
    if (layer.mappings.length && !(await confirmDialog({ title: t("keyforge.removeLayer"), body: `${layer.name} · ${t("keyforge.mappingsN", { n: layer.mappings.length })}`, tone: "danger", confirmLabel: t("common.delete") }))) return;
    // Mappings that switched to this layer go too: they would point at nothing.
    const layers = pRef.current.layers.filter((l) => l.id !== layer.id).map((l) => ({ ...l, mappings: l.mappings.filter((m) => m.to.kind !== "layer" || m.to.layerId !== layer.id) }));
    setP({ ...pRef.current, layers });
    setLayerId(layers[0]!.id);
  };
  /** A key that is already mapped leads to its row; another entry for it would only be "mapped twice". */
  const pick = (from: InputSource) => {
    const known = layer.mappings.find((m) => sourceKey(m.from) === sourceKey(from));
    if (!known) return addMapping(from);
    const row = document.getElementById(`map-${known.id}`);
    row?.scrollIntoView?.({ block: "center" });
    row?.querySelector("select")?.focus({ preventScroll: true });
  };
  const addMapping = (from: InputSource) => {
    fresh.current = newId("m");
    setLayer([...layer.mappings, { id: fresh.current, from, to: { kind: "key", key: "Escape", modifiers: [] }, repeat: "none", repeatMs: 100, enabled: true }]);
  };

  return (
    <Shell
      title={
        <div className="row grow">
          <h1 className="sr-only">{p.name}</h1>
          <button className="btn ghost icon sm" onClick={async () => {
            // An invalid profile is not saved: say so before the edits are lost.
            if (invalid && dirtyRef.current && !(await confirmDialog({ title: t("editor.leaveUnsaved.title"), body: t("editor.leaveUnsaved.body", { name: p.name }), confirmLabel: t("editor.leaveUnsaved.leave"), cancelLabel: t("editor.leaveUnsaved.stay"), tone: "danger" }))) return;
            navigate("/keyforge");
          }} aria-label={t("common.back")}><Icon name="ArrowLeft" size={16} /></button>
          <input className="input" style={{ maxWidth: 280, height: 32 }} value={p.name} onChange={(e) => setP({ ...p, name: e.target.value.slice(0, 80) })} onBlur={() => { if (!p.name.trim()) setP({ ...p, name: t("keyforge.newProfile") }); }} aria-label={t("editor.name")} />
          <Switch checked={p.enabled} onChange={(v) => setP({ ...p, enabled: v })} label={t("keyforge.use")} />
          {!conflicts.length && !invalid && <span className="wide-only"><ProfileState profile={p} here={here} /></span>}
        </div>
      }
      actions={
        <div className="row">
          {conflicts.length > 0 && <span className="badge warn">{t("keyforge.conflictsN", { n: conflicts.length })}</span>}
          {invalid && <span className="badge err" title={invalid}>{t("editor.notSaved", { issue: invalid })}</span>}
          <button className="btn sm ghost" disabled={!!invalid} title={t("flows.export")} aria-label={t("flows.export")} onClick={() => download(`${p.name.replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 60) || "keyforge"}.json`, JSON.stringify({ format: PROFILE_FORMAT, version: 1, profile: pRef.current }, null, 2))}><Icon name="Download" size={15} /></button>
          <button className="btn sm ghost" disabled={!!invalid} title={t("flows.duplicate")} aria-label={t("flows.duplicate")} onClick={async () => {
            const copy = { ...structuredClone(pRef.current), id: newId("p"), name: t("flow.copyName", { name: p.name }).slice(0, 80), enabled: false };
            await useStore.getState().saveProfile(copy);
            navigate(`/keyforge/${copy.id}`);
          }}><Icon name="Copy" size={15} /></button>
          <button className="btn sm ghost" onClick={async () => { if (await confirmDialog({ title: t("keyforge.deleteTitle"), tone: "danger", confirmLabel: t("common.delete") })) { deletedRef.current = true; await del(p.id); navigate("/keyforge"); } }} title={t("common.delete")} aria-label={t("common.delete")}><Icon name="Trash2" size={15} /></button>
        </div>
      }
    >
      <div className="page">
        <div className="row wrap between">
          <Seg value={tab} onChange={setTab} options={[{ value: "keys", label: t("keyforge.tab.keys"), icon: "Keyboard" }, { value: "mouse", label: t("keyforge.tab.mouse"), icon: "MousePointer2" }, { value: "text", label: t("keyforge.tab.text"), icon: "Type" }, { value: "rules", label: t("keyforge.tab.rules"), icon: "Layers" }]} />
          {(tab === "keys" || tab === "mouse") && (
            <div className="row">
              <span className="label">{t("keyforge.layer")}</span>
              <select className="select" style={{ width: "auto" }} value={layer.id} onChange={(e) => setLayerId(e.target.value)} aria-label={t("keyforge.layer")}>
                {p.layers.map((l) => <option key={l.id} value={l.id}>{layerName(l, t)}</option>)}
              </select>
              <button className="btn ghost icon sm" title={t("keyforge.renameLayer")} aria-label={t("keyforge.renameLayer")} onClick={async () => {
                const name = await promptDialog({ title: t("keyforge.renameLayer"), input: { label: t("editor.name"), value: layerName(layer, t) } });
                if (name?.trim()) setP({ ...pRef.current, layers: pRef.current.layers.map((l) => (l.id === layer.id ? { ...l, name: name.trim().slice(0, 60) } : l)) });
              }}><Icon name="Pen" size={14} /></button>
              <button className="btn sm" onClick={() => { const id = newId("l"); setP({ ...p, layers: [...p.layers, { id, name: `${t("keyforge.layer")} ${p.layers.length + 1}`, mappings: [] }] }); setLayerId(id); }} disabled={p.layers.length >= 16} title={t("keyforge.addLayer")} aria-label={t("keyforge.addLayer")}><Icon name="Plus" size={14} /></button>
              {p.layers.length > 1 && <button className="btn ghost icon sm" onClick={() => void removeLayer()} title={t("keyforge.removeLayer")} aria-label={t("keyforge.removeLayer")}><Icon name="Trash2" size={14} /></button>}
            </div>
          )}
        </div>

        {waiting && p.enabled && !invalid && <NotApplied onApply={() => void applyNow()} />}
        {conflicts.length > 0 && (
          <div className="callout warn small">
            <Icon name="ShieldAlert" size={16} />
            <ul className="bullets">{conflicts.map((c, i) => <li key={i}>{t(`keyforge.conflict.${c.kind}`, { detail: conflictDetail(c, p, flows, t) })}</li>)}</ul>
          </div>
        )}

        {tab === "keys" && (
          <>
            <div className="card stack">
              <div className="row between wrap">
                <h2 className="h3">{t("keyforge.keyboard")}</h2>
                <span className="small muted">{t("keyforge.tester")}: <b className="mono">{testOut || t("keyforge.pressAny")}</b></span>
              </div>
              <div className="kb" aria-hidden="true">
                {[KB_ROWS, KB_NAV, KB_PAD].map((block, b) => (
                  <div key={b} className={`kb-block${b ? " side" : ""}`}>
                {block.map((row, i) => (
                  <div key={i} className="kb-row">
                    {row.map((k, j) => (
                      !k.k ? <div key={j} className="kb-key none" /> :
                      <div key={j} className={`kb-key ${k.w ?? ""}${mappedKeys.has(k.k.toUpperCase()) ? " mapped" : ""}${pressed === k.k.toUpperCase() ? " pressed" : ""}`} onClick={() => pick({ kind: "key", key: k.k!, modifiers: [] })} style={{ cursor: "pointer" }}>
                        {k.label ?? k.k}
                      </div>
                    ))}
                  </div>
                ))}
                  </div>
                ))}
              </div>
              <p className="hint">{t("keyforge.keyboardHint")}</p>
            </div>
            <MappingTable mappings={layer.mappings.filter((m) => m.from.kind === "key")} all={layer.mappings} onChange={setLayer} flows={flows.map((f) => ({ id: f.id, name: f.name }))} layers={p.layers.map((l) => ({ id: l.id, name: layerName(l, t) }))} fresh={fresh} />
            <AddKeyMapping onAdd={pick} />
          </>
        )}

        {tab === "mouse" && (
          <>
            <div className="grid cols-2">
              <div className="card stack">
                <h2 className="h3">{t("keyforge.buttons")}</h2>
                <MouseDiagram mappings={layer.mappings} onPick={(button) => pick({ kind: "mouse", button, gesture: "single" })} />
                {/* The picture is for the mouse; these are also for the keyboard and a screen reader. */}
                <div className="row wrap" role="group" aria-label={t("keyforge.buttons")}>
                  {(["left", "right", "middle", "x1", "x2"] as const).map((b) => (
                    <button key={b} className="btn sm" onClick={() => pick({ kind: "mouse", button: b, gesture: "single" })}><Icon name="MousePointerClick" size={14} /> {t(`button.${b}`)}</button>
                  ))}
                </div>
                <div className="row wrap">
                  {(["up", "down", "left", "right"] as const).map((d) => (
                    <button key={d} className="btn sm" onClick={() => pick({ kind: "wheel", direction: d })}><Icon name="ArrowDownUp" size={14} /> {t(`keyforge.wheel.${d}`)}</button>
                  ))}
                </div>
              </div>
              <div className="card stack">
                <h2 className="h3">{t("keyforge.mouseSettings")}</h2>
                <p className="hint">{t("keyforge.mouseSettingsHint")}</p>
                <div className="row between"><span className="label">{t("keyforge.swap")}</span><Switch checked={!!p.mouse.swapButtons} onChange={(v) => setP({ ...p, mouse: { ...p.mouse, swapButtons: v } })} label={t("keyforge.swap")} /></div>
                <div className="row between"><span className="label">{t("keyforge.precision")}</span><Switch checked={!!p.mouse.enhancePrecision} onChange={(v) => setP({ ...p, mouse: { ...p.mouse, enhancePrecision: v } })} label={t("keyforge.precision")} /></div>
                <div className="row between"><span className="label">{t("keyforge.invertWheel")}</span><Switch checked={!!p.mouse.invertWheel} onChange={(v) => setP({ ...p, mouse: { ...p.mouse, invertWheel: v } })} label={t("keyforge.invertWheel")} /></div>
                <Field label={`${t("keyforge.pointerSpeed")} · ${p.mouse.pointerSpeed ?? 10}`}><Range min={1} max={20} value={p.mouse.pointerSpeed ?? 10} onChange={(v) => setP({ ...p, mouse: { ...p.mouse, pointerSpeed: v } })} /></Field>
                <Field label={`${t("keyforge.doubleClick")} · ${p.mouse.doubleClickMs ?? 500} ms`}><Range min={100} max={900} step={10} value={p.mouse.doubleClickMs ?? 500} onChange={(v) => setP({ ...p, mouse: { ...p.mouse, doubleClickMs: v } })} /></Field>
                <Field label={`${t("keyforge.wheelLines")} · ${p.mouse.wheelLines ?? 3}`}><Range min={1} max={20} value={p.mouse.wheelLines ?? 3} onChange={(v) => setP({ ...p, mouse: { ...p.mouse, wheelLines: v } })} /></Field>
                <div className="callout small"><Icon name="Cpu" size={16} /> {t("keyforge.vendorNote")}</div>
              </div>
            </div>
            <MappingTable mappings={layer.mappings.filter((m) => m.from.kind !== "key")} all={layer.mappings} onChange={setLayer} flows={flows.map((f) => ({ id: f.id, name: f.name }))} layers={p.layers.map((l) => ({ id: l.id, name: layerName(l, t) }))} fresh={fresh} />
          </>
        )}

        {tab === "text" && (
          <div className="card stack">
            <h2 className="h3">{t("keyforge.expansions")}</h2>
            <p className="hint">{t("keyforge.expansionsHint")}</p>
            {p.textExpansions.map((x, i) => (
              <div key={x.id} className="row wrap">
                <input className="input mono" style={{ maxWidth: 160 }} value={x.abbreviation} onChange={(e) => setP({ ...p, textExpansions: p.textExpansions.map((y, j) => (j === i ? { ...y, abbreviation: e.target.value.slice(0, 40) } : y)) })} aria-label={t("keyforge.abbr")} />
                <Icon name="ChevronRight" size={14} />
                <textarea className="input grow" style={{ flex: "1 1 200px", minWidth: 0, height: "auto", minHeight: 40, padding: "9px 12px", resize: "vertical" }} rows={Math.min(6, x.text.split("\n").length)} value={x.text} onChange={(e) => setP({ ...p, textExpansions: p.textExpansions.map((y, j) => (j === i ? { ...y, text: e.target.value } : y)) })} aria-label={t("keyforge.expandsTo")}></textarea>
                <button className="btn ghost icon sm" onClick={() => setP({ ...p, textExpansions: p.textExpansions.filter((_, j) => j !== i) })} aria-label={t("common.remove")}><Icon name="Trash2" size={14} /></button>
              </div>
            ))}
            <button className="btn sm" style={{ justifySelf: "start" }} onClick={() => setP({ ...p, textExpansions: [...p.textExpansions, { id: newId("x"), abbreviation: freeAbbreviation(p), text: "", apps: [] }] })}><Icon name="Plus" size={14} /> {t("keyforge.addExpansion")}</button>
          </div>
        )}

        {tab === "rules" && (
          <div className="card stack">
            <h2 className="h3">{t("keyforge.when")}</h2>
            <p className="hint">{t("keyforge.rulesHint")}</p>
            <Field label={t("keyforge.priority")} hint={t("keyforge.priorityHint")}>
              <input className="input" type="number" min={0} max={1000} value={p.priority} onChange={(e) => setP({ ...p, priority: Math.max(0, Math.min(1000, Number(e.target.value) || 0)) })} style={{ maxWidth: 160 }} />
            </Field>
            {p.rules.map((r, i) => (
              <div key={i} className="row wrap">
                <span className="badge">{t(`keyforge.rule.${r.kind}`)}</span>
                {r.kind === "app" && <div className="stack-xs" style={{ flex: "0 1 340px", minWidth: 0 }}><AppInput placeholder="chrome.exe" label={t("keyforge.rule.app")} value={r.app} onChange={(app) => setP({ ...p, rules: p.rules.map((x, j) => (j === i ? { ...r, app } : x)) })} />{!r.app.trim() && <small className="hint" role="alert" style={{ color: "var(--af-danger)" }}>{t("keyforge.rule.appMissing")}</small>}</div>}
                {/* Offered until 1.3.9, but no version can tell devices apart: such a profile never became active. */}
                {r.kind === "device" && <span className="small grow" style={{ color: "var(--af-danger)" }}>{t("keyforge.rule.deviceOff", { name: r.name })}</span>}
                {r.kind === "time" && (
                  <>
                    <input className="input" type="time" value={r.from} onChange={(e) => setP({ ...p, rules: p.rules.map((x, j) => (j === i ? { ...r, from: e.target.value } : x)) })} style={{ width: 130 }} aria-label={`${t("keyforge.rule.time")} 1`} />
                    <input className="input" type="time" value={r.to} onChange={(e) => setP({ ...p, rules: p.rules.map((x, j) => (j === i ? { ...r, to: e.target.value } : x)) })} style={{ width: 130 }} aria-label={`${t("keyforge.rule.time")} 2`} />
                    <DayPicker days={r.days} onChange={(days) => setP({ ...p, rules: p.rules.map((x, j) => (j === i ? { ...r, days } : x)) })} />
                  </>
                )}
                <button className="btn ghost icon sm" onClick={() => setP({ ...p, rules: p.rules.filter((_, j) => j !== i) })} aria-label={t("common.remove")}><Icon name="Trash2" size={14} /></button>
              </div>
            ))}
            <div className="row wrap">
              <button className="btn sm" onClick={() => setP({ ...p, rules: [...p.rules, { kind: "app", app: "" }] })}><Icon name="Plus" size={14} /> {t("keyforge.rule.app")}</button>
              <button className="btn sm" onClick={() => setP({ ...p, rules: [...p.rules, { kind: "time", from: "09:00", to: "18:00", days: [1, 2, 3, 4, 5] }] })}><Icon name="Plus" size={14} /> {t("keyforge.rule.time")}</button>
            </div>
          </div>
        )}
      </div>
    </Shell>
  );
}

/** What is mapped twice / clashes, in words: the core reports an internal key ("mouse:left:single") or a flow id. */
function conflictDetail(c: MappingConflict, p: InputProfile, flows: Named[], t: (k: string, p?: Record<string, string | number>) => string): string {
  if (c.kind === "flowHotkey") return flows.find((f) => f.id === c.detail)?.name ?? c.detail;
  if (c.kind === "reserved" || c.kind === "hidden") return c.detail;
  const m = p.layers.find((l) => l.id === c.layerId)?.mappings.find((x) => x.id === c.mappingIds[0]);
  return m ? sourceLabel(m.from, t) : c.detail.replace(/^text:/, "");
}

type Named = { id: string; name: string };
function outputLabel(o: InputOutput, t: (k: string, p?: Record<string, string | number>) => string, flows: Named[], layers: Named[]): string {
  switch (o.kind) {
    case "key": return hotkeyToString({ key: o.key, modifiers: o.modifiers });
    case "mouse": return t(`button.${o.button}`);
    case "text": return `“${o.text.slice(0, 30)}”`;
    case "launch": return `▶ ${o.app}`;
    case "flow": return `⚡ ${flows.find((f) => f.id === o.flowId)?.name ?? t("keyforge.flowGone")}`;
    case "media": return t(`keyforge.media.${o.action}`);
    case "layer": return `${layers.find((l) => l.id === o.layerId)?.name ?? t("keyforge.layer")} (${t(`keyforge.${o.mode}`)})`;
    case "disabled": return t("keyforge.disabled");
  }
}

function sourceLabel(s: InputSource, t: (k: string) => string): string {
  if (s.kind === "key") return hotkeyToString({ key: s.key, modifiers: s.modifiers });
  if (s.kind === "mouse") return `${t(`button.${s.button}`)} · ${t(`keyforge.gesture.${s.gesture}`)}`;
  return t(`keyforge.wheel.${s.direction}`);
}

function MappingTable({ mappings, all, onChange, flows, layers, fresh }: { fresh: { current: string | null }; mappings: Mapping[]; all: Mapping[]; onChange: (m: Mapping[]) => void; flows: { id: string; name: string }[]; layers: { id: string; name: string }[] }) {
  const t = useT();
  // Only the row that appears now listens, not the same row when the table is shown again.
  useEffect(() => void (fresh.current = null));
  if (!mappings.length) return null;
  const upd = (id: string, patch: Partial<Mapping>) => onChange(all.map((m) => (m.id === id ? ({ ...m, ...patch } as Mapping) : m)));
  return (
    <div className="card" style={{ padding: 0, overflowX: "auto" }}>
      <table className="table">
        <thead><tr><th>{t("keyforge.from")}</th><th>{t("keyforge.to")}</th><th>{t("keyforge.repeat")}</th><td /></tr></thead>
        <tbody>
          {mappings.map((m) => (
            <tr key={m.id} id={`map-${m.id}`} style={{ opacity: m.enabled ? 1 : 0.5 }}>
              <td>
                <span className="keycap">{sourceLabel(m.from, t)}</span>
                {m.from.kind === "mouse" && (
                  <select className="select" style={{ width: "auto", height: 28, marginLeft: 6 }} value={m.from.gesture} onChange={(e) => upd(m.id, { from: { ...m.from, gesture: e.target.value } as InputSource })} aria-label={t("keyforge.from")}>
                    {["single", "double", "hold"].map((g) => <option key={g} value={g}>{t(`keyforge.gesture.${g}`)}</option>)}
                  </select>
                )}
              </td>
              <td>
                <div className="row wrap">
                  <select className="select" style={{ width: "auto", height: 30 }} value={m.to.kind} onChange={(e) => {
                    const k = e.target.value as InputOutput["kind"];
                    const to: InputOutput = k === "key" ? { kind: "key", key: "Escape", modifiers: [] } : k === "mouse" ? { kind: "mouse", button: "left" } : k === "text" ? { kind: "text", text: "" } : k === "launch" ? { kind: "launch", app: "notepad.exe" } : k === "flow" ? { kind: "flow", flowId: flows[0]?.id ?? "f_unset" } : k === "media" ? { kind: "media", action: "playPause" } : k === "layer" ? { kind: "layer", layerId: layers[0]!.id, mode: "hold" } : { kind: "disabled" };
                    upd(m.id, { to });
                  }} aria-label={t("keyforge.to")}>
                    {["key", "mouse", "text", "launch", "flow", "media", "layer", "disabled"].map((k) => <option key={k} value={k}>{t(`keyforge.out.${k}`)}</option>)}
                  </select>
                  {m.to.kind === "key" && <HotkeyInput listen={fresh.current === m.id} value={{ key: m.to.key, modifiers: m.to.modifiers }} onChange={(h) => h && upd(m.id, { to: { kind: "key", key: h.key, modifiers: h.modifiers } })} />}
                  {m.to.kind === "mouse" && (
                    <select className="select" style={{ width: "auto", height: 30 }} value={m.to.button} onChange={(e) => upd(m.id, { to: { kind: "mouse", button: e.target.value as "left" } })} aria-label={t("keyforge.out.mouse")}>
                      {["left", "right", "middle", "x1", "x2"].map((b) => <option key={b} value={b}>{t(`button.${b}`)}</option>)}
                    </select>
                  )}
                  {m.to.kind === "text" && <input className="input" style={{ minWidth: 200 }} value={m.to.text} onChange={(e) => upd(m.id, { to: { kind: "text", text: e.target.value } })} aria-label={t("keyforge.out.text")} />}
                  {m.to.kind === "launch" && <input className="input mono" value={m.to.app} onChange={(e) => upd(m.id, { to: { kind: "launch", app: e.target.value } })} aria-label={t("keyforge.out.launch")} />}
                  {m.to.kind === "flow" && (
                    <select className="select" style={{ width: "auto", height: 30 }} value={m.to.flowId} onChange={(e) => upd(m.id, { to: { kind: "flow", flowId: e.target.value } })} aria-label={t("keyforge.out.flow")}>
                      {/* Without this entry the list showed the first flow although nothing would run. */}
                      {!flows.some((f) => m.to.kind === "flow" && f.id === m.to.flowId) && <option value={m.to.flowId}>{t("keyforge.flowGone")}</option>}
                      {flows.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                    </select>
                  )}
                  {m.to.kind === "media" && (
                    <select className="select" style={{ width: "auto", height: 30 }} value={m.to.action} onChange={(e) => upd(m.id, { to: { kind: "media", action: e.target.value as "playPause" } })} aria-label={t("keyforge.out.media")}>
                      {["playPause", "next", "previous", "volumeUp", "volumeDown", "mute"].map((a) => <option key={a} value={a}>{t(`keyforge.media.${a}`)}</option>)}
                    </select>
                  )}
                  {m.to.kind === "layer" && (
                    <>
                      <select className="select" style={{ width: "auto", height: 30 }} value={m.to.layerId} onChange={(e) => upd(m.id, { to: { ...(m.to as Extract<InputOutput, { kind: "layer" }>), layerId: e.target.value } })} aria-label={t("keyforge.out.layer")}>
                        {layers.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                      </select>
                      <select className="select" style={{ width: "auto", height: 30 }} value={m.to.mode} onChange={(e) => upd(m.id, { to: { ...(m.to as Extract<InputOutput, { kind: "layer" }>), mode: e.target.value as "hold" } })} aria-label={t("keyforge.out.layer")}>
                        {(m.from.kind !== "wheel" || m.to.mode === "hold") && <option value="hold">{t("keyforge.hold")}</option>}
                        <option value="toggle">{t("keyforge.toggle")}</option>
                      </select>
                    </>
                  )}
                </div>
              </td>
              <td>
                <select className="select" style={{ width: "auto", height: 30 }} value={m.repeat} onChange={(e) => upd(m.id, { repeat: e.target.value as Mapping["repeat"] })} aria-label={t("keyforge.repeat")}>
                  {["none", "whileHeld", "toggle"].map((r) => <option key={r} value={r}>{t(`keyforge.rep.${r}`)}</option>)}
                </select>
                {m.repeat !== "none" && <span style={{ display: "inline-flex", width: 130, marginLeft: 6, verticalAlign: "middle" }}><DurationInput hint={false} min={10} max={60_000} step={10} value={m.repeatMs} onChange={(repeatMs) => upd(m.id, { repeatMs })} style={{ height: 30 }} aria-label={t("keyforge.repeat")} /></span>}
              </td>
              <td>
                <div className="row end">
                  <Switch checked={m.enabled} onChange={(v) => upd(m.id, { enabled: v })} label={t("common.on")} />
                  <button className="btn ghost icon sm" onClick={() => onChange(all.filter((x) => x.id !== m.id))} aria-label={t("common.remove")}><Icon name="Trash2" size={14} /></button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Weekdays of a time rule, Sunday = 0. A new rule starts with Monday–Friday, so the days must be visible. */
function DayPicker({ days, onChange }: { days: number[]; onChange: (days: number[]) => void }) {
  const t = useT();
  const name = (d: number, weekday: "short" | "long") => new Intl.DateTimeFormat(getLocale(), { weekday, timeZone: "UTC" }).format(Date.UTC(2023, 0, 1 + d));
  return (
    <div className="seg" role="group" aria-label={t("keyforge.days")} style={{ flexWrap: "wrap" }}>
      {[1, 2, 3, 4, 5, 6, 0].map((d) => {
        const on = days.includes(d);
        return (
          // The last day stays on: a rule without days could never match.
          <button key={d} type="button" aria-pressed={on} aria-label={name(d, "long")} disabled={on && days.length === 1} style={{ padding: "6px 9px" }} onClick={() => onChange(on ? days.filter((x) => x !== d) : [...days, d].sort())}>
            {name(d, "short")}
          </button>
        );
      })}
    </div>
  );
}

function AddKeyMapping({ onAdd }: { onAdd: (s: InputSource) => void }) {
  const t = useT();
  return (
    <div className="row">
      <span className="label">{t("keyforge.addCombo")}</span>
      <HotkeyInput empty={t("keyforge.pressKeys")} onChange={(h) => h && onAdd({ kind: "key", key: h.key, modifiers: h.modifiers })} />
    </div>
  );
}

function MouseDiagram({ mappings, onPick }: { mappings: Mapping[]; onPick: (b: "left" | "right" | "middle" | "x1" | "x2") => void }) {
  const t = useT();
  const has = (b: string) => mappings.some((m) => m.from.kind === "mouse" && m.from.button === b);
  return (
    <svg className="mouse-svg" viewBox="0 0 200 280" style={{ width: 180, margin: "0 auto", display: "block" }} role="img" aria-label={t("keyforge.buttons")}>
      <rect x="30" y="10" width="140" height="260" rx="70" fill="var(--af-surface-2)" stroke="var(--af-border-strong)" strokeWidth="2" />
      <path className={`zone${has("left") ? " mapped" : ""}`} d="M100 12 L100 110 L32 110 L32 80 A68 68 0 0 1 100 12 Z" fill="transparent" stroke="var(--af-border-strong)" onClick={() => onPick("left")}><title>{t("button.left")}</title></path>
      <path className={`zone${has("right") ? " mapped" : ""}`} d="M100 12 L100 110 L168 110 L168 80 A68 68 0 0 0 100 12 Z" fill="transparent" stroke="var(--af-border-strong)" onClick={() => onPick("right")}><title>{t("button.right")}</title></path>
      <rect className={`zone${has("middle") ? " mapped" : ""}`} x="90" y="40" width="20" height="44" rx="10" fill="var(--af-bg-2)" stroke="var(--af-border-strong)" onClick={() => onPick("middle")}><title>{t("button.middle")}</title></rect>
      <rect className={`zone${has("x2") ? " mapped" : ""}`} x="24" y="130" width="14" height="34" rx="6" fill="var(--af-bg-2)" stroke="var(--af-border-strong)" onClick={() => onPick("x2")}><title>{t("button.x2")}</title></rect>
      <rect className={`zone${has("x1") ? " mapped" : ""}`} x="24" y="170" width="14" height="34" rx="6" fill="var(--af-bg-2)" stroke="var(--af-border-strong)" onClick={() => onPick("x1")}><title>{t("button.x1")}</title></rect>
    </svg>
  );
}
