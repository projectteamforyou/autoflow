import { DurationInput } from "../../components/DurationInput";
import { useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { PLATFORMS, TRIGGER_CAPABILITIES, analyzeRiskWithCalls, describeDisplay, hotkeyToString, type Flow, type OnMissingDisplay, type Trigger, type VariableDef } from "@autoflow/core";
import { Icon } from "../../components/Icon";
import { Field, Group, HotkeyInput, Seg, Switch } from "../../components/ui";
import { DraftInput, DraftTextarea, parseNumberDraft, NumberInput } from "../../components/DraftInput";
import { formatDuration, tp, useT } from "../../i18n";
import { platform } from "../../platform";
import { startsHere } from "../../lib/triggers";
import { clip } from "../../lib/clip";
import { PAIR, VarNameInput } from "./fields";
import { AppInput } from "./NativePickers";
import { GestureEditor } from "./GestureEditor";
import { ScheduleEditor } from "./ScheduleEditor";
import { TableButton, tableLoops } from "./TableButton";
import { AccessibilityCallout } from "../../components/AccessibilityNeeded";
import { changeSpeed, hasJumps, repeatAll, repeatLimits, repeatOf, roughTime, type Repeat } from "../../lib/steps";
import { useStore } from "../../lib/store";
import { columnsOf, needsLines, parseLines, renameVariable, showLines, tablesIn } from "../../lib/table";
import { nextVariableName, parseListInitial, retypeVariable, showListInitial } from "../../lib/variables";

const TRIGGERS: Trigger["type"][] = ["manual", "hotkey", "gesture", "schedule", "appEvent", "deviceEvent", "location", "notification"];
const DEVICE_EVENTS = ["charging", "batteryLow", "wifiConnected", "wifiDisconnected", "bluetoothConnected", "headsetPlugged", "bootCompleted", "deviceConnected", "deviceDisconnected"] as const;

function defaultTrigger(type: Trigger["type"]): Trigger {
  switch (type) {
    case "manual": return { type };
    case "hotkey": return { type, hotkey: { key: "F6", modifiers: ["ctrl"] }, scope: "global" };
    case "schedule": return { type, cron: "0 9 * * *" };
    case "appEvent": return { type, event: "launched", app: "notepad.exe" };
    case "deviceEvent": return { type, event: "charging" };
    case "location": return { type, lat: 37.5665, lng: 126.978, radiusM: 300, on: "enter" };
    case "notification": return { type, app: "com.example.app" };
    case "gesture": return { type, button: "right", modifiers: [], directions: ["down", "right"], diagonals: false, scope: "global" };
  }
}

export function FlowSettings({ flow, onChange }: { flow: Flow; onChange: (f: Flow) => void }) {
  const t = useT();
  const navigate = useNavigate();
  const [badNames, setBadNames] = useState<ReadonlySet<number>>(() => new Set());
  const tr = flow.trigger;
  const library = useStore((s) => s.flows);
  const halt = hotkeyToString(useStore((s) => s.settings.haltHotkey));
  // Includes the flows this one calls: the same report the pre-run approval shows.
  const risk = analyzeRiskWithCalls(flow, (id) => library.find((f) => f.id === id));
  // A look at another kind of trigger and back keeps what was set up.
  const kept = useRef<Partial<Record<Trigger["type"], Trigger>>>({});
  const setTrigger = (trigger: Trigger) => {
    kept.current[flow.trigger.type] = flow.trigger;
    onChange({ ...flow, trigger });
  };
  const naming = useRef<{ at: number; was: string } | null>(null);
  const setLimits = (patch: Partial<Flow["limits"]>) => onChange({ ...flow, limits: { ...flow.limits, ...patch } });
  const tables = new Map(tablesIn(flow).map((x) => [x.name, x.rows]));
  const setVars = (variables: VariableDef[]) => onChange({ ...flow, variables });

  return (
    <div className="stack">
      <h2 className="h3"><Icon name="Settings" size={16} /> {t("editor.flowSettings")}</h2>
      {/* First of all: whoever fills a form from Excel each morning comes here for this alone. */}
      {tableLoops(flow).slice(0, 3).map((s) => (
        <Group key={s.id} label={t("table.cells")} hint={columnsOf(s).map((c) => c.title ?? c.name).join(", ")}>
          <TableButton step={s} flow={flow} onFlow={onChange} />
        </Group>
      ))}
      {flow.steps.length > 0 && <Playback flow={flow} onChange={onChange} />}
      <Field label={t("editor.description")}>
        <textarea className="textarea" rows={3} value={flow.description} maxLength={4000} onChange={(e) => onChange({ ...flow, description: e.target.value })} />
      </Field>
      <Field label={t("editor.tags")} hint={t("editor.tagsHint")}>
        <DraftInput className="input" value={flow.tags} show={(tags) => tags.join(", ")} parse={(text) => [...new Set(text.split(",").map((x) => clip(x.trim().replace(/^#+\s*/, ""), 32).trim()).filter(Boolean))].slice(0, 20)} onChange={(tags) => onChange({ ...flow, tags })} />
      </Field>

      <div className="divider" />
      <h2 className="h3"><Icon name="Zap" size={16} /> {t("editor.trigger")}</h2>
      <Field label={t("editor.when")}>
        <select className="select" value={tr.type} onChange={(e) => setTrigger(kept.current[e.target.value as Trigger["type"]] ?? defaultTrigger(e.target.value as Trigger["type"]))}>
          {TRIGGERS.map((ty) => {
            const c = TRIGGER_CAPABILITIES[ty][platform];
            return <option key={ty} value={ty}>{t(`triggerType.${ty}`)}{c.support !== "supported" ? ` (${t(`cap.${c.support}`)})` : ""}</option>;
          })}
        </select>
      </Field>
      {TRIGGER_CAPABILITIES[tr.type][platform].noteKey && <p className="hint">{t(TRIGGER_CAPABILITIES[tr.type][platform].noteKey!)}</p>}
      <AccessibilityCallout flow={flow} />
      {flow.trigger.type !== "manual" && startsHere(flow, platform) && risk.needsConfirm && <div className="callout warn small"><Icon name="ShieldCheck" size={16} /> <span>{t("triggers.needsApproval")}</span></div>}
      {tr.type === "hotkey" && (
        <div className="row wrap">
          <HotkeyInput value={tr.hotkey} onChange={(h) => h && setTrigger({ ...tr, hotkey: h })} />
          <select className="select" style={{ width: "auto" }} value={tr.scope} onChange={(e) => setTrigger({ ...tr, scope: e.target.value as "global" | "app" })}>
            <option value="global">{t("editor.scope.global")}</option>
            <option value="app">{t("editor.scope.app")}</option>
          </select>
          {tr.scope === "app" && <AppInput placeholder="app.exe" label={t("editor.app")} value={tr.app ?? ""} onChange={(v) => setTrigger({ ...tr, app: v || undefined })} />}
        </div>
      )}
      {tr.type === "gesture" && <GestureEditor flow={flow} trigger={tr} onChange={setTrigger} />}
      {tr.type === "schedule" && <ScheduleEditor trigger={tr} onChange={setTrigger} />}
      {tr.type === "appEvent" && (
        <div className="grid cols-2">
          <select className="select" value={tr.event} onChange={(e) => setTrigger({ ...tr, event: e.target.value as "launched" })}>
            {["launched", "closed", "focused"].map((x) => <option key={x} value={x}>{t(`trigger.app.${x}`, { app: "…" })}</option>)}
          </select>
          <AppInput label={t("editor.app")} value={tr.app} onChange={(app) => setTrigger({ ...tr, app })} />
        </div>
      )}
      {tr.type === "deviceEvent" && (
        <select className="select" value={tr.event} onChange={(e) => setTrigger({ ...tr, event: e.target.value as (typeof DEVICE_EVENTS)[number] })}>
          {DEVICE_EVENTS.map((x) => <option key={x} value={x}>{t(`trigger.device.${x}`)}{platform === "windows" && x !== "charging" && x !== "batteryLow" ? ` (${t("cap.unsupported")})` : ""}</option>)}
        </select>
      )}
      {tr.type === "location" && (
        <>
          <div className="grid cols-2">
            <Field label={t("editor.lat")}><NumberInput className="input" min={-90} max={90} step={0.0001} value={tr.lat} onChange={(lat) => setTrigger({ ...tr, lat })} /></Field>
            <Field label={t("editor.lng")}><NumberInput className="input" min={-180} max={180} step={0.0001} value={tr.lng} onChange={(lng) => setTrigger({ ...tr, lng })} /></Field>
            <Field label={t("editor.radius")}><NumberInput className="input" min={50} max={50_000} value={tr.radiusM} onChange={(radiusM) => setTrigger({ ...tr, radiusM })} /></Field>
            <Field label={t("editor.on")}>
              <select className="select" value={tr.on} onChange={(e) => setTrigger({ ...tr, on: e.target.value as "enter" | "exit" })}>
                <option value="enter">{t("trigger.location.enter", { r: tr.radiusM })}</option>
                <option value="exit">{t("trigger.location.exit", { r: tr.radiusM })}</option>
              </select>
            </Field>
          </div>
          <p className="hint">{t("editor.locationPrivacy")}</p>
        </>
      )}
      {tr.type === "notification" && (
        <div className="grid cols-2">
          <Field label={t("editor.app")}><AppInput label={t("editor.app")} value={tr.app} onChange={(app) => setTrigger({ ...tr, app })} /></Field>
          <Field label={t("editor.contains")}><input className="input" value={tr.contains ?? ""} maxLength={200} onChange={(e) => setTrigger({ ...tr, contains: e.target.value || undefined })} /></Field>
        </div>
      )}

      <div className="divider" />
      <h2 className="h3"><Icon name="Shield" size={16} /> {t("editor.guardrails")}</h2>
      <Group label={t("easy.stopHotkey")} hint={t("easy.stopHotkeyHint", { halt })}>
        <HotkeyInput value={flow.hotkeys.stop} onChange={(h) => h && onChange({ ...flow, hotkeys: { ...flow.hotkeys, stop: h } })} />
      </Group>
      <Group label={t("easy.startHotkey")}>
        <HotkeyInput value={flow.hotkeys.start} allowClear onChange={(h) => onChange({ ...flow, hotkeys: { ...flow.hotkeys, start: h } })} />
      </Group>
      <Group label={t("editor.pauseHotkey")}>
        <HotkeyInput value={flow.hotkeys.pause} allowClear onChange={(h) => onChange({ ...flow, hotkeys: { ...flow.hotkeys, pause: h } })} />
      </Group>
      <Field label={t("editor.maxDuration")} hint={formatDuration(flow.limits.maxDurationMs)}>
        <div className="input-group">
          <NumberInput className="input" integer min={1} max={10080} value={Math.round(flow.limits.maxDurationMs / 60_000) || 1} onChange={(v) => setLimits({ maxDurationMs: v * 60_000 })} />
          <span className="small muted">{t("common.minutes")}</span>
        </div>
      </Field>
      <div className="grid cols-2">
        <Field label={t("editor.maxActions")}><NumberInput className="input" integer min={1} max={100_000_000} value={flow.limits.maxActions} onChange={(v) => setLimits({ maxActions: v })} /></Field>
        <Field label={t("editor.maxIterations")}><NumberInput className="input" integer min={1} max={100_000_000} value={flow.limits.maxIterations} onChange={(v) => setLimits({ maxIterations: v })} /></Field>
        <Field label={t("editor.countdown")}>
          <div className="input-group"><NumberInput className="input" min={0} max={60} value={flow.limits.countdownMs / 1000} onChange={(v) => setLimits({ countdownMs: Math.round(v * 1000) })} /><span className="small muted">{t("duration.unit.s")}</span></div>
        </Field>
        <Field label={t("editor.cooldown")}>
          <div className="input-group"><NumberInput className="input" min={0} max={86_400} value={flow.limits.cooldownMs / 1000} onChange={(v) => setLimits({ cooldownMs: Math.round(v * 1000) })} /><span className="small muted">{t("duration.unit.s")}</span></div>
        </Field>
        {/* Optional watchdog on executed steps of any type; empty = no limit (the field stays unset). */}
        <Field label={t("editor.maxSteps")}>
          <DraftInput<number | null> className="input" type="number" min={1} max={1_000_000_000} placeholder="—" value={flow.limits.maxSteps ?? null} show={(v) => (v === null ? "" : String(v))} parse={(text) => (text.trim() === "" ? null : parseNumberDraft(text, 1, 1_000_000_000, true))} onChange={(v) => setLimits({ maxSteps: v ?? undefined })} />
        </Field>
      </div>
      <div className="row between">
        <span className="label">{t("editor.preventOverlap")}</span>
        <Switch checked={flow.limits.preventOverlap} onChange={(v) => setLimits({ preventOverlap: v })} label={t("editor.preventOverlap")} />
      </div>
      <div className="row between">
        <span className="label">{t("editor.humanize")}</span>
        {/* Off removes the block. On starts with small visible values (all-zero would do nothing). The seed stays unset. */}
        <Switch checked={!!flow.humanize} onChange={(v) => onChange({ ...flow, humanize: v ? { offsetPx: 2, delayMs: 40 } : undefined })} label={t("editor.humanize")} />
      </div>
      {flow.humanize && (
        <>
          <div className="grid" style={PAIR}>
            <Field label={t("editor.humanizeOffset")}>
              <div className="input-group"><NumberInput className="input" integer min={0} max={50} value={flow.humanize.offsetPx} onChange={(v) => onChange({ ...flow, humanize: { ...flow.humanize!, offsetPx: v } })} /><span className="small muted">px</span></div>
            </Field>
            <Field label={t("editor.humanizeDelay")}>
              <DurationInput max={5000} step={10} value={flow.humanize.delayMs} onChange={(v) => onChange({ ...flow, humanize: { ...flow.humanize!, delayMs: v } })} aria-label={t("editor.humanizeDelay")} />
            </Field>
          </div>
          <p className="hint">{t("editor.humanizeHint")}</p>
        </>
      )}
      <div className={`callout ${risk.level === "high" ? "err" : risk.level === "medium" ? "warn" : "info"} small`}>
        <Icon name="ShieldCheck" size={16} />
        <div>
          <b>{t("safety.score", { n: risk.score })}</b> — {t(`safety.${risk.level}`)}
          {risk.permissions.length > 0 && <div className="muted">{risk.permissions.map((p) => t(p)).join(" · ")}</div>}
        </div>
      </div>

      <div className="divider" />
      <h2 className="h3"><Icon name="MonitorPlay" size={16} /> {t("stage.title")}</h2>
      <p className="small muted">{flow.stage ? t("stage.current", { display: tp(describeDisplay(flow.stage.display)) }) : t("stage.none")}</p>
      <Field label={t("stage.onMissing")}>
        <select className="select" value={flow.onMissingDisplay ?? ""} onChange={(e) => onChange({ ...flow, onMissingDisplay: (e.target.value || undefined) as OnMissingDisplay | undefined })}>
          <option value="">{t("stage.onMissing.default")}</option>
          {(["ask", "fail", "primary"] as const).map((m) => <option key={m} value={m}>{t(`stage.onMissing.${m}`)}</option>)}
        </select>
      </Field>
      {(flow.scenes?.length ?? 0) > 0 && <p className="small muted">{t("scene.count", { n: flow.scenes!.length })}</p>}
      <button className="btn sm" onClick={() => navigate(`/stage?flow=${flow.id}`)}><Icon name="MonitorPlay" size={14} /> {t("stage.open")}</button>

      <div className="divider" />
      <h2 className="h3"><Icon name="Variable" size={16} /> {t("editor.variables")}</h2>
      {flow.variables.map((v, i) => (
        <div key={i} className="card stack-sm" style={{ padding: 10, background: "var(--af-bg-2)" }}>
          <div
            className="row"
            // The steps follow once the name is finished: half-typed ones could be other variables' names.
            onFocus={(e) => e.target.tagName === "INPUT" && (naming.current = { at: i, was: v.name })}
            onBlur={(e) => {
              if (e.target.tagName !== "INPUT") return;
              const n = naming.current;
              naming.current = null;
              const now = n && flow.variables[n.at]?.name;
              if (!n || !now || now === n.was || flow.variables.filter((x) => x.name === now || x.name === n.was).length !== 1) return;
              onChange({ ...flow, steps: renameVariable(flow.steps, n.was, now) });
            }}
          >
            <VarNameInput required value={v.name} onChange={(name) => setVars(flow.variables.map((x, j) => (j === i ? { ...x, name: name! } : x)))} label={t("editor.varName")} onValid={(ok) => setBadNames((cur) => (cur.has(i) !== ok ? cur : new Set(ok ? [...cur].filter((x) => x !== i) : [...cur, i])))} />
            <select className="select" style={{ width: 110 }} value={v.type} disabled={tables.has(v.name)} onChange={(e) => setVars(flow.variables.map((x, j) => (j === i ? retypeVariable(x, e.target.value as VariableDef["type"]) : x)))} aria-label={t("editor.varType")}>
              {(["string", "number", "boolean", "list"] as const).map((ty) => <option key={ty} value={ty}>{t(`editor.varType.${ty}`)}</option>)}
            </select>
            <button className="btn ghost icon sm" onClick={() => { naming.current = null; setBadNames(new Set()); setVars(flow.variables.filter((_, j) => j !== i)); }} aria-label={t("common.remove")}><Icon name="Trash2" size={14} /></button>
          </div>
          {badNames.has(i) ? <small className="hint" role="alert" style={{ color: "var(--af-danger)" }}>{t("editor.badVarName")}</small> : flow.variables.some((x, j) => j < i && x.name === v.name) && <small className="hint" role="alert" style={{ color: "var(--af-danger)" }}>{t("editor.dupVarName", { name: v.name })}</small>}
          {v.type === "number" ? (
            // "-5" and "1.5" are typed one character at a time: nothing is stored until the text is a number.
            <DraftInput className="input" inputMode="decimal" placeholder={t("editor.initial")} value={typeof v.initial === "number" ? v.initial : Number(v.initial ?? 0) || 0} show={String} parse={(text) => parseNumberDraft(text, -Number.MAX_VALUE, Number.MAX_VALUE, false)} onChange={(n) => setVars(flow.variables.map((x, j) => (j === i ? { ...x, initial: n } : x)))} />
          ) : v.type === "boolean" ? (
            <select className="select" value={v.initial === true || v.initial === "true" ? "true" : "false"} onChange={(e) => setVars(flow.variables.map((x, j) => (j === i ? { ...x, initial: e.target.value === "true" } : x)))} aria-label={t("editor.initial")}>
              <option value="false">{t("common.no")}</option>
              <option value="true">{t("common.yes")}</option>
            </select>
          ) : tables.has(v.name) ? (
            <p className="small muted"><Icon name="Table" size={14} /> {t("editor.tableVar", { n: tables.get(v.name)!, step: t("step.forEach") })}</p>
          ) : needsLines(v) ? (
            // Items with commas of their own: the field below would cut them up.
            <Field label={t("editor.listLines")}><DraftTextarea className="input mono table-paste" value={v.initial} show={showLines} parse={parseLines} onChange={(list) => setVars(flow.variables.map((x, j) => (j === i ? { ...x, initial: list } : x)))} /></Field>
          ) : v.type === "list" ? (
            // Stored as an array: the executors use a list variable's initial value as it is.
            <DraftInput className="input" placeholder={`${t("editor.initial")} — ${t("editor.tagsHint")}`} aria-label={t("editor.initial")} value={v.initial} show={showListInitial} parse={parseListInitial} onChange={(list) => setVars(flow.variables.map((x, j) => (j === i ? { ...x, initial: list } : x)))} />
          ) : (
            <input className="input" placeholder={t("editor.initial")} value={v.initial === undefined ? "" : String(v.initial)} maxLength={10_000} aria-label={t("editor.initial")} onChange={(e) => setVars(flow.variables.map((x, j) => (j === i ? { ...x, initial: e.target.value } : x)))} />
          )}
          {/* Asked for before a run, a table came back cut at its commas. */}
          {!tables.has(v.name) && <input className="input" placeholder={t("editor.promptPlaceholder")} value={v.prompt ?? ""} maxLength={200} aria-label={t("editor.promptPlaceholder")} onChange={(e) => setVars(flow.variables.map((x, j) => (j === i ? { ...x, prompt: e.target.value || undefined } : x)))} />}
        </div>
      ))}
      <button className="btn sm" onClick={() => setVars([...flow.variables, { name: nextVariableName(flow.variables), type: "string" }])}><Icon name="Plus" size={14} /> {t("editor.addVariable")}</button>

      <div className="divider" />
      <h2 className="h3"><Icon name="Monitor" size={16} /> {t("editor.targets")}</h2>
      <div className="row wrap">
        {PLATFORMS.map((p) => (
          <button key={p} aria-pressed={flow.targets.includes(p)} className={`btn sm${flow.targets.includes(p) ? " primary" : ""}`} onClick={() => {
            const next = flow.targets.includes(p) ? flow.targets.filter((x) => x !== p) : [...flow.targets, p];
            if (next.length) onChange({ ...flow, targets: next });
          }}>
            <Icon name={p === "windows" ? "Monitor" : p === "android" ? "Smartphone" : "Globe"} size={14} /> {t(`platform.${p}`)}
          </button>
        ))}
      </div>
    </div>
  );
}

/** A recording that should run ten times, or faster: without this every step had to be moved into a "Repeat" by hand. */
function Playback({ flow, onChange }: { flow: Flow; onChange: (f: Flow) => void }) {
  const t = useT();
  const r = repeatOf(flow.steps);
  const jumps = r.mode === "once" && hasJumps(flow.steps);
  // Remembered while the settings are open: a look at "until I stop it" does not cost the number.
  const [count, setCount] = useState(r.mode === "count" ? r.count : 10);
  // What one pass was allowed: steps that wait for something take as long as they take.
  const perPass = useRef(flow.limits.maxDurationMs / (r.mode === "count" ? r.count : 1));
  const repeat = (next: Repeat) => {
    const steps = repeatAll(flow.steps, next);
    onChange({ ...flow, steps, limits: repeatLimits(flow.limits, steps, flow.variables, perPass.current) });
  };
  const body = r.mode === "once" ? flow.steps : (flow.steps[0] as { body: Flow["steps"] }).body;
  const once = roughTime(body, flow.variables);
  return (
    <>
      <Group label={t("play.repeat")} hint={jumps ? t("play.jumps") : r.mode === "forever" ? t("play.until", { time: formatDuration(flow.limits.maxDurationMs) }) : undefined}>
        <Seg
          value={r.mode}
          label={t("play.repeat")}
          onChange={(m) => !jumps && m !== r.mode && repeat(m === "count" ? { mode: "count", count } : { mode: m })}
          options={[{ value: "once", label: t("play.once") }, { value: "count", label: t("easy.repeat.count") }, { value: "forever", label: t("easy.repeat.until") }]}
        />
      </Group>
      {r.mode === "count" && (
        <Field label={t("easy.times")}>
          <NumberInput className="input" integer min={1} max={10_000_000} value={r.count} onChange={(v) => { setCount(v); repeat({ mode: "count", count: v }); }} style={{ maxWidth: 220 }} />
        </Field>
      )}
      {once > 0 && (
        <Group label={t("play.speed")} hint={t("play.speedHint", { time: formatDuration(once) })}>
          <div className="row wrap">
            {[0.5, 1.5, 2, 4].map((f) => <button key={f} type="button" className="btn sm" aria-label={t("play.times", { n: f })} onClick={() => onChange({ ...flow, steps: changeSpeed(flow.steps, f) })}>{f}×</button>)}
          </div>
        </Group>
      )}
      <div className="divider" />
    </>
  );
}
