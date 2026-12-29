import { useEffect, useMemo, useState } from "react";
import { goBack } from "../lib/back";
import { useGrowingList } from "../lib/growingList";
import { runErrorText, stepKind } from "../lib/runErrors";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import type { Flow, Phrase } from "@autoflow/core";
import { Shell } from "../components/Shell";
import { Icon } from "../components/Icon";
import { Empty, Seg, download } from "../components/ui";
import { RunStatus } from "./Home";
import { EventRow } from "../components/EventRow";
import { DETAILED_RUNS, MAX_RUNS, runEvents, useStore, type RunRecord } from "../lib/store";
import { confirmDialog } from "../lib/dialog";
import { startFlow } from "../lib/actions";
import { eventLine, foldRun, runLogText, spanStatus, stepLabels, stepSentences, type FoldedRun } from "../lib/runTrace";
import { getLocale, tp, formatDuration, formatNumber, formatRelative, useT } from "../i18n";

/** Step rows rendered at once; a long loop can produce thousands of spans. */
const MAX_ROWS = 400;

export function LedgerPage() {
  const t = useT();
  const { id } = useParams();
  const navigate = useNavigate();
  const runs = useStore((s) => s.runs);
  const flows = useStore((s) => s.flows);
  const ready = useStore((s) => s.runsLoaded);
  const clear = useStore((s) => s.clearRuns);
  const deleteRun = useStore((s) => s.deleteRun);
  const toast = useStore((s) => s.toast);
  // "?status=failed" (Home's "runs failed while you were away") opens the Ledger already filtered.
  const [sp] = useSearchParams();
  const s0 = sp.get("status");
  const [filter, setFilter] = useState<"all" | "completed" | "stopped" | "failed">(s0 === "completed" || s0 === "stopped" || s0 === "failed" ? s0 : "all");
  const [flowId, setFlowId] = useState("");
  // Flows that have runs, named as of their latest run (the flow itself may be renamed or deleted since).
  const ran = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of runs) if (!m.has(r.flowId)) m.set(r.flowId, r.flowName);
    return [...m].sort((a, b) => a[1].localeCompare(b[1], getLocale(), { numeric: true }));
  }, [runs]);
  // A chosen flow whose runs were all deleted (or expired) no longer filters: the picker hides with one flow left,
  // and the list would stay empty with no way to clear it.
  const shownFlow = ran.some(([fid]) => fid === flowId) ? flowId : "";
  const list = useMemo(() => runs.filter((r) => (filter === "all" || r.status === filter) && (!shownFlow || r.flowId === shownFlow)), [runs, filter, shownFlow]);
  const byId = useMemo(() => new Map(flows.map((f) => [f.id, f])), [flows]);
  const { shown, sentinel } = useGrowingList(list, `${filter}|${shownFlow}`);
  const run = id ? runs.find((r) => r.id === id) : undefined;

  // /ledger/<id> that no longer resolves (deleted, expired): say so and go back to the list.
  useEffect(() => {
    if (!ready || !id || run) return;
    toast("info", t("common.noResults"));
    navigate("/ledger", { replace: true });
  }, [ready, id, run, navigate, toast, t]);

  if (run) return <RunPage key={run.id} run={run} flow={flows.find((f) => f.id === run.flowId)} />;

  return (
    <Shell title={<h2>{t("nav.ledger")}</h2>} actions={runs.length ? <button className="btn sm ghost" onClick={async () => (await confirmDialog({ title: t("ledger.clearTitle"), body: t("ledger.clearBody"), tone: "danger", confirmLabel: t("ledger.clear") })) && clear()}><Icon name="Trash2" size={15} /> {t("ledger.clear")}</button> : null}>
      <div className="page">
        <div className="page-head">
          <div>
            <h1>{t("nav.ledger")}</h1>
            <p>{t("ledger.sub", { max: formatNumber(MAX_RUNS), detailed: formatNumber(DETAILED_RUNS) })}</p>
          </div>
          <div className="row wrap">
            {ran.length > 1 && (
              <select className="select" style={{ width: "auto", maxWidth: 240 }} value={shownFlow} onChange={(e) => setFlowId(e.target.value)} aria-label={t("ledger.allFlows")}>
                <option value="">{t("ledger.allFlows")}</option>
                {ran.map(([fid, name]) => <option key={fid} value={fid}>{name}</option>)}
              </select>
            )}
            <Seg value={filter} onChange={setFilter} label={t("ledger.status")} options={[{ value: "all", label: t("flows.all") }, { value: "completed", label: t("run.status.completed") }, { value: "stopped", label: t("run.status.stopped") }, { value: "failed", label: t("run.status.failed") }]} />
          </div>
        </div>
        {list.length === 0 ? (
          <div className="card"><Empty icon="History" title={!ready ? t("common.loading") : runs.length ? t("common.noResults") : t("ledger.empty")} body={runs.length || !ready ? undefined : t("ledger.emptyBody")} action={!runs.length && ready ? <button className="btn primary" onClick={() => navigate("/flows")}><Icon name="Workflow" size={16} /> {t("nav.flows")}</button> : undefined} /></div>
        ) : (
          <div className="card" style={{ padding: 0, overflowX: "auto" }}>
            <table className="table">
              <thead><tr><th>{t("ledger.status")}</th><th>{t("flows.col.name")}</th><th>{t("ledger.when")}</th><th>{t("ledger.duration")}</th><th>{t("ledger.actions")}</th><th>{t("ledger.where")}</th><th><span className="sr-only">{t("table.actions")}</span></th></tr></thead>
              <tbody>
                {shown.map((r) => {
                  const flow = byId.get(r.flowId);
                  return (
                    <tr
                      key={r.id}
                      onClick={() => navigate(`/ledger/${r.id}`)}
                      // Keyboard users open a run with Enter / Space like any link.
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                          e.preventDefault();
                          navigate(`/ledger/${r.id}`);
                        }
                      }}
                      style={{ cursor: "pointer" }}
                    >
                      <td><RunStatus status={r.status} />{r.partial && <span className="badge" style={{ marginLeft: 6 }} title={t("ledger.partialHint")}>{t("ledger.partial")}</span>}</td>
                      <td className="truncate" style={{ maxWidth: 280 }}>{r.flowName}{r.error && <div className="small err-text">{runErrorText(r.error.message).slice(0, 80)}</div>}</td>
                      <td className="small muted" title={new Date(r.startedAt).toLocaleString()}>{formatRelative(r.startedAt)}</td>
                      <td className="small">{formatDuration(r.durationMs)}</td>
                      <td className="small">{r.actions}</td>
                      <td><span className="badge">{r.where === "canvas" ? t("pulse.canvas") : t(`platform.${r.platform}`)}</span></td>
                      <td>
                        <div className="row end" style={{ gap: 4 }}>
                          {flow && (
                            <button className="btn ghost icon sm" title={t("ledger.runAgain")} aria-label={t("ledger.runAgain")} onClick={(e) => { e.stopPropagation(); void startFlow(flow, navigate); }}>
                              <Icon name="Play" size={14} />
                            </button>
                          )}
                          <button className="btn ghost icon sm" title={t("ledger.deleteRun")} aria-label={t("ledger.deleteRun")} onClick={(e) => { e.stopPropagation(); void deleteRun(r.id).then((run) => run && toast("info", t("ledger.runDeleted"), { label: t("common.undo"), run: () => void useStore.getState().restoreRun(run) })); }}>
                            <Icon name="Trash2" size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <div ref={sentinel} aria-hidden="true" style={{ height: 1 }} />
      </div>
    </Shell>
  );
}

/** The history in memory has no events: they are read when a run is opened. */
function RunPage({ run, flow }: { run: RunRecord; flow?: Flow }) {
  const [full, setFull] = useState<RunRecord | null>(run.stored ? null : run);
  useEffect(() => {
    let on = true;
    if (!run.stored) setFull(run);
    else
      void runEvents(run)
        .catch(() => [])
        .then((events) => {
          const { stored: _s, ...rest } = run;
          if (on) setFull({ ...rest, events });
        });
    return () => void (on = false);
  }, [run]);
  return full ? <RunDetail run={full} flow={flow} /> : <Shell title={<h1 className="truncate">{run.flowName}</h1>}><div className="page" aria-busy="true" /></Shell>;
}

function RunDetail({ run, flow }: { run: RunRecord; flow?: Flow }) {
  const t = useT();
  const navigate = useNavigate();
  const [tab, setTab] = useState<"steps" | "log">("steps");
  const [q, setQ] = useState("");
  const t0 = run.events[0]?.at ?? 0;
  const labels = useMemo(() => stepLabels(flow), [flow]);
  // Changed since: its steps may not be what they were then.
  const says = stepSentences(flow && Date.parse(flow.updatedAt) <= run.startedAt ? flow : undefined);
  const folded = useMemo(() => foldRun(run.events), [run.events]);
  // Successful step ends have no row of their own (see EventRow), so they are not search hits either.
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return run.events.filter((e) => !(e.type === "stepEnd" && e.ok) && (!needle || eventLine(e, labels).toLowerCase().includes(needle)));
  }, [run.events, labels, q]);
  const safe = run.flowName.replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 40) || "run";
  // ?step= makes the Pro editor select and reveal that step (ProEditor `revealStep`); Easy mode ignores it.
  const openStep = (stepId?: string) => flow && navigate(stepId ? `/flows/${flow.id}?step=${encodeURIComponent(stepId)}` : `/flows/${flow.id}`);
  return (
    <Shell
      title={<div className="row"><button className="btn ghost icon sm" onClick={() => goBack(navigate, "/ledger")} aria-label={t("common.back")}><Icon name="ArrowLeft" size={16} /></button><h1 className="truncate">{run.flowName}</h1></div>}
      actions={
        <div className="row">
          {flow && <button className="btn sm primary" onClick={() => void startFlow(flow, navigate)}><Icon name="Play" size={15} /> {t("ledger.runAgain")}</button>}
          {flow && <button className="btn sm" onClick={() => openStep()}><Icon name="Pen" size={15} /> {t("ledger.fix")}</button>}
          <button className="btn sm ghost" onClick={() => download(`run-${safe}-${run.id}.txt`, runLogText(run, labels), "text/plain")}><Icon name="FileText" size={15} /> {t("ledger.exportLog")}</button>
          <button className="btn sm ghost" onClick={() => download(`run-${safe}-${run.id}.json`, JSON.stringify(run, null, 2))}><Icon name="Download" size={15} /> {t("ledger.export")}</button>
        </div>
      }
    >
      <div className="page">
        <div className="grid cols-4">
          <div className="card"><div className="small muted">{t("ledger.status")}</div><RunStatus status={run.status} />{run.partial && <span className="badge" style={{ marginLeft: 6 }} title={t("ledger.partialHint")}>{t("ledger.partial")}</span>}</div>
          <div className="card"><div className="small muted">{t("ledger.duration")}</div><b>{formatDuration(run.durationMs)}</b></div>
          <div className="card"><div className="small muted">{t("ledger.where")}</div><b>{run.where === "canvas" ? t("pulse.canvas") : t(`platform.${run.platform}`)}</b></div>
          <div className="card"><div className="small muted">{t("ledger.actions")}</div><b>{run.actions}</b></div>
          <div className="card"><div className="small muted">{t("ledger.when")}</div><b>{new Intl.DateTimeFormat(getLocale(), { dateStyle: "medium", timeStyle: "short" }).format(run.startedAt)}</b> <span className="small muted">{formatRelative(run.startedAt)}</span></div>
          <div className="card"><div className="small muted">{t("stage.hud.rounds")}</div><b>{run.iterations}</b></div>
          {/* Older records have no step counter: count the step starts that are still in the log. */}
          <div className="card"><div className="small muted">{t("ledger.steps")}</div><b>{run.steps ?? `${run.dropped ? "≥ " : ""}${folded.spans.length}`}</b></div>
          <div className="card"><div className="small muted">{t("ledger.retries")}</div><b>{folded.retries}</b>{folded.timeouts > 0 && <span className="badge warn" style={{ marginLeft: 8 }}>{t("errcat.timeout")} · {folded.timeouts}</span>}</div>
        </div>
        {!flow && <div className="callout small"><Icon name="Info" size={16} /> {t("ledger.flowGone")}</div>}
        {!!run.dropped && <div className="callout warn small"><Icon name="Info" size={16} /> {t("ledger.dropped", { n: run.dropped })}</div>}
        {run.error && (
          <div className="callout err">
            <Icon name="OctagonX" />
            <div className="stack-sm">
              <b>{run.reason === "missed" ? t("run.missed.title") : run.reason === "interrupted" ? t("ledger.span.interrupted") : t(`errcat.${run.error.category}`)}</b>
              <span>{runErrorText(run.error.message)}</span>
              {run.error.stepId && <span className="small muted">{t("ledger.atStep", { id: nameStep({ stepId: run.error.stepId, stepType: folded.spans.find((s) => s.stepId === run.error!.stepId)?.stepType ?? "" }, labels, says, t, flow) })}</span>}
              {run.reason !== "interrupted" && <div className="small">{run.reason === "missed" ? t(run.platform === "windows" ? "run.missed.windows" : "run.missed.android", { setting: t("settings.autostart") }) : t(`errhelp.${run.error.category}`)}</div>}
              {flow && (
                <div className="row wrap">
                  <button className="btn sm" onClick={() => openStep(run.error?.stepId)}><Icon name="Pen" size={14} /> {t("ledger.fix")}</button>
                  <button className="btn sm ghost" onClick={() => navigate(`/canvas?flow=${flow.id}`)}><Icon name="Target" size={14} /> {t("editor.practice")}</button>
                </div>
              )}
            </div>
          </div>
        )}
        <Slowest folded={folded} labels={labels} says={says} onOpen={flow ? openStep : undefined} />
        <div className="card stack-sm">
          <div className="row wrap between">
            <h2 className="h3">{t("ledger.timeline")}</h2>
            <div className="row wrap">
              {tab === "log" && (
                <div className="input-group" style={{ width: 240 }}>
                  <Icon name="Search" size={15} />
                  <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("ledger.search")} aria-label={t("ledger.search")} />
                </div>
              )}
              <Seg value={tab} onChange={setTab} label={t("ledger.timeline")} options={[{ value: "steps", label: t("ledger.tab.steps"), icon: "ListOrdered" }, { value: "log", label: t("ledger.tab.log"), icon: "ScrollText" }]} />
            </div>
          </div>
          {tab === "steps" ? (
            <StepTrace folded={folded} labels={labels} says={says} t0={t0} onOpen={flow ? openStep : undefined} />
          ) : (
            <div className="stack-xs" style={{ maxHeight: 520, overflowY: "auto" }}>
              {shown.length === 0 && <p className="small muted">{t("common.noResults")}</p>}
              {shown.map((e, i) => <EventRow key={i} e={e} t0={t0} flow={flow} />)}
            </div>
          )}
        </div>
      </div>
    </Shell>
  );
}

/** Where the time went: the five steps with the most own time (containers without their children). */
/** Its own name, or what it does; only its kind when the flow is gone. */
function nameStep(s: { stepId: string; stepType: string }, labels: ReadonlyMap<string, string>, says: ReadonlyMap<string, Phrase>, t: (k: string) => string, flow?: Flow): string {
  const label = labels.get(s.stepId);
  if (label) return s.stepType ? `${t(`step.${s.stepType}`)} · ${label}` : label;
  const sentence = says.get(s.stepId);
  return sentence ? tp(sentence) : stepKind(flow, s.stepId, s.stepType);
}

function Slowest({ folded, labels, says, onOpen }: { folded: FoldedRun; labels: Map<string, string>; says: ReadonlyMap<string, Phrase>; onOpen?: (stepId: string) => void }) {
  const t = useT();
  const top = folded.slowest.filter((s) => s.selfMs > 0 && s.stepType !== "wait").slice(0, 5);
  if (top.length < 2) return null; // a one-step run has no ranking to show
  const max = top[0]!.selfMs;
  return (
    <div className="card stack-sm">
      <h2 className="h3">{t("ledger.slowest")}</h2>
      <div className="stack-xs">
        {top.map((s) => (
          <div key={s.stepId} className="slow-step">
            <button className="btn ghost sm truncate" style={{ justifyContent: "flex-start" }} disabled={!onOpen} onClick={() => onOpen?.(s.stepId)} title={onOpen ? t("ledger.fix") : undefined}>
              <span className="truncate">{nameStep(s, labels, says, t)}</span>
            </button>
            <div className="bar" aria-hidden="true"><span style={{ width: `${Math.max(2, Math.round((s.selfMs / max) * 100))}%` }} /></div>
            <span className="small mono">{formatDuration(Math.round(s.selfMs))}</span>
            <span className="small muted">×{s.runs}</span>
            <span className="row" style={{ gap: 4 }}>
              {s.retries > 0 && <span className="badge warn">↻ {s.retries}</span>}
              {s.failures > 0 && <span className="badge err">✕ {s.failures}</span>}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** The run as nested step spans: one row per executed step with duration, status and retries. */
function StepTrace({ folded, labels, says, t0, onOpen }: { folded: FoldedRun; labels: Map<string, string>; says: ReadonlyMap<string, Phrase>; t0: number; onOpen?: (stepId: string) => void }) {
  const t = useT();
  const spans = folded.spans;
  if (!spans.length) return <p className="small muted">{t("common.noResults")}</p>;
  // A long run is shown from its end: that is where it stopped or failed.
  const rows = spans.length > MAX_ROWS ? spans.slice(-MAX_ROWS) : spans;
  const hidden = spans.length - rows.length + folded.trace.dropped;
  return (
    <div className="stack-xs" style={{ maxHeight: 520, overflowY: "auto" }}>
      {hidden > 0 && <p className="small muted">{t("ledger.moreSpans", { n: hidden })}</p>}
      {rows.map((s) => {
        const status = spanStatus(s);
        const bad = status === "failed" || status === "timeout";
        return (
          <div key={s.index} className={`event span${bad ? " err" : status === "interrupted" || s.retries.length ? " warn" : ""}`}>
            <time>+{((s.start - t0) / 1000).toFixed(2)}s</time>
            <div className="row wrap" style={{ gap: 6, paddingLeft: Math.min(s.depth, 8) * 14, minWidth: 0 }}>
              <span style={{ overflowWrap: "anywhere" }}>{nameStep(s, labels, says, t)}</span>
              {s.durationMs !== undefined && <span className="small muted mono">{formatDuration(Math.round(s.durationMs))}</span>}
              {status === "ok" ? <Icon name="Check" size={13} /> : <span className={`badge ${bad ? "err" : "warn"}`}>{status === "failed" ? t("run.status.failed") : status === "timeout" ? t("errcat.timeout") : status === "interrupted" ? t("ledger.span.interrupted") : t("run.status.running")}</span>}
              {s.attempts > 1 && <span className="badge warn">{t("ledger.span.attempts", { n: s.attempts })}</span>}
              {s.error && <span className="small" style={{ overflowWrap: "anywhere" }}>{runErrorText(s.error.message)}</span>}
              {bad && onOpen && <button className="btn ghost sm" onClick={() => onOpen(s.stepId)}><Icon name="Pen" size={13} /> {t("ledger.fix")}</button>}
            </div>
          </div>
        );
      })}
    </div>
  );
}
