import { SITE_URL } from "../lib/site";
import { Link, useNavigate } from "react-router-dom";
import type { ReactNode } from "react";
import { TEMPLATES, describeTrigger } from "@autoflow/core";
import { Shell } from "../components/Shell";
import { Icon } from "../components/Icon";
import { StudioPromoCard } from "../components/StudioPromo";
import { TrialHero } from "../components/TrialBanner";
import { FlowIcon, HashLink, SafetyBadge } from "../components/ui";
import { TriggerBadge } from "../components/TriggerBadge";
import { useStore } from "../lib/store";
import { formatDuration, formatRelative, tp, useT } from "../i18n";
import { startFlow } from "../lib/actions";
import { dismissAway, installAwayTracking, useAwayFailures } from "../lib/awayFailures";
import type { RunRecord } from "../lib/store";

installAwayTracking();

const QUICK = [
  { kind: "click", icon: "MousePointerClick", color: "#7C5CFF" },
  { kind: "multiClick", icon: "Target", color: "#22C3A6" },
  { kind: "keys", icon: "Keyboard", color: "#3B82F6" },
  { kind: "record", icon: "Radio", color: "#EF4444" },
  { kind: "table", icon: "Table", color: "#0EA5E9" },
  { kind: "pro", icon: "Workflow", color: "#F59E0B" },
  { kind: "keyforge", icon: "KeyRound", color: "#EC4899" },
];

export function Home() {
  const t = useT();
  const navigate = useNavigate();
  const flows = useStore((s) => s.flows);
  const runs = useStore((s) => s.runs);
  const mode = useStore((s) => s.settings.defaultMode);
  const quick = mode === "pro" ? ["pro", "record", "table", "click", "multiClick", "keys", "keyforge"].map((k) => QUICK.find((q) => q.kind === k)!) : QUICK;
  const favorites = flows.filter((f) => f.favorite).slice(0, 6);
  const recent = flows.slice(0, 6);
  const picks = TEMPLATES.slice(0, 4);
  const hour = new Date().getHours();
  const greet = hour < 5 ? "home.greet.night" : hour < 12 ? "home.greet.morning" : hour < 18 ? "home.greet.afternoon" : "home.greet.evening";
  const week = runs.filter((r) => r.reason !== "missed" && r.startedAt > Date.now() - 7 * 86_400_000);
  const ok = week.filter((r) => r.status === "completed").length;
  // A run somebody stopped is neither: with it, the first flow anyone tried and stopped was "0 % success".
  const judged = week.filter((r) => r.status === "completed" || r.status === "failed").length;

  return (
    <Shell title={<h2>{t("nav.home")}</h2>}>
      <div className={`page home${flows.length ? " used" : ""}`}>
        <AwayFailures runs={runs} />
        <TrialHero />
        <section className="hero">
          <h1>
            {t(greet)} <span className="gradient-text">{t("home.headline")}</span>
          </h1>
          <p>{t(mode === "pro" ? "home.subPro" : "home.sub")}</p>
          <div className="quick">
            {quick.map((q) => (
              <button key={q.kind} onClick={() => navigate(q.kind === "keyforge" ? "/keyforge" : `/new/${q.kind}`)}>
                <div className="tile-icon" style={{ background: `linear-gradient(135deg, ${q.color}, ${q.color}aa)` }}>
                  <Icon name={q.icon} />
                </div>
                <div>
                  <b>{t(`home.quick.${q.kind === "multiClick" ? "multi" : q.kind}`)}</b>
                  <small style={{ display: "block" }}>{t(`home.quick.${q.kind === "multiClick" ? "multi" : q.kind}.desc`)}</small>
                </div>
              </button>
            ))}
          </div>
        </section>

        <div className="grid cols-4 stats">
          <Stat icon="Workflow" label={t("home.stat.flows")} value={String(flows.length)} />
          <Stat icon="Play" label={t("home.stat.runs7")} value={String(week.length)} />
          <Stat icon="BadgeCheck" label={t("home.stat.success")} value={judged ? `${Math.round((ok / judged) * 100)}%` : "—"} />
          <Stat icon="Timer" label={t("home.stat.time")} value={week.length ? formatDuration(week.reduce((a, r) => a + r.durationMs, 0)) : "—"} />
        </div>

        {favorites.length > 0 && (
          <section className="stack own favorites">
            <div className="row between">
              <h2>{t("home.favorites")}</h2>
            </div>
            <div className="grid auto">
              {favorites.map((f) => (
                <FlowCard key={f.id} id={f.id} />
              ))}
            </div>
          </section>
        )}

        <section className="stack own">
          <div className="row between">
            <h2>{t("home.recent")}</h2>
            <Link className="btn sm ghost" to="/flows">{t("common.viewAll")} <Icon name="ChevronRight" size={14} /></Link>
          </div>
          {recent.length ? (
            <div className="grid auto">
              {recent.map((f) => (
                <FlowCard key={f.id} id={f.id} />
              ))}
            </div>
          ) : (
            <div className="card">
              <div className="empty">
                <div className="tile-icon"><Icon name="Sparkles" size={26} /></div>
                <h3>{t("home.empty.title")}</h3>
                <p className="small">{t("home.empty.body")}</p>
                <div className="row wrap" style={{ justifyContent: "center" }}>
                  <button className="btn primary" onClick={() => navigate(mode === "pro" ? "/new/pro" : "/new/click")}><Icon name="Plus" size={16} /> {t(mode === "pro" ? "home.quick.pro" : "home.quick.click")}</button>
                  <button className="btn" onClick={() => navigate("/atlas")}><Icon name="Map" size={16} /> {t("nav.atlas")}</button>
                </div>
              </div>
            </div>
          )}
        </section>

        <section className="stack">
          <div className="row between">
            <h2>{t("home.atlasPicks")}</h2>
            <Link className="btn sm ghost" to="/atlas">{t("nav.atlas")} <Icon name="ChevronRight" size={14} /></Link>
          </div>
          <div className="grid cols-4">
            {picks.map((tpl) => (
              <Link key={tpl.id} to={`/atlas/${tpl.id}`} className="card hover flow-card">
                <div className="row">
                  <FlowIcon flow={tpl.flow} size={36} />
                  <b className="grow">{t(`tpl.${tpl.id}.name`)}</b>
                </div>
                <p className="small muted">{t(`tpl.${tpl.id}.desc`)}</p>
                <div className="meta">
                  <SafetyBadge flow={tpl.flow} />
                  <span className="badge">{t(`atlas.cat.${tpl.category}`)}</span>
                </div>
              </Link>
            ))}
          </div>
        </section>

        {runs.length > 0 && (
          <section className="stack">
            <div className="row between">
              <h2>{t("home.lastRuns")}</h2>
              <Link className="btn sm ghost" to="/ledger">{t("nav.ledger")} <Icon name="ChevronRight" size={14} /></Link>
            </div>
            {/* overflow + a name cell that takes the rest of the row (width 100%, max-width 0) and truncates: a long flow
                name used to widen the whole page past a phone screen, clipping every card on Home. */}
            <div className="card" style={{ padding: 0, overflowX: "auto" }}>
              <table className="table">
                <tbody>
                  {runs.slice(0, 5).map((r) => (
                    <tr key={r.id}>
                      <td><RunStatus status={r.status} /></td>
                      <td className="truncate" style={{ width: "100%", maxWidth: 0 }}><Link to={`/ledger/${r.id}`} style={{ color: "inherit" }}>{r.flowName}</Link></td>
                      <td className="muted small" style={{ whiteSpace: "nowrap" }}>{formatRelative(r.startedAt)}</td>
                      <td className="muted small" style={{ whiteSpace: "nowrap" }}>{formatDuration(r.durationMs)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
        <StudioPromoCard />
      </div>
    </Shell>
  );
}

/** Runs that failed while the user was away (see lib/awayFailures): the toast is long gone, so say it here. */
export function AwayFailures({ runs }: { runs: readonly RunRecord[] }) {
  const t = useT();
  const failed = useAwayFailures(runs);
  if (!failed.length) return null;
  const one = failed.length === 1 ? failed[0]! : undefined;
  return (
    <div className="callout err" role="status" style={{ alignItems: "center", flexWrap: "wrap", minWidth: 0 }}>
      <Icon name="OctagonX" size={18} />
      <span className="grow" style={{ minWidth: 0, flexBasis: 180, overflowWrap: "anywhere" }}>
        {one ? t("home.away.one", { name: one.flowName }) : t("home.away.many", { n: failed.length })}
      </span>
      <div className="row" style={{ gap: 6, marginLeft: "auto" }}>
        <Link className="btn sm" to={one ? `/ledger/${one.id}` : "/ledger?status=failed"}>
          {one ? t("home.away.viewOne") : t("home.away.view")} <Icon name="ChevronRight" size={14} />
        </Link>
        <button type="button" className="btn sm ghost icon" aria-label={t("common.dismiss")} title={t("common.dismiss")} onClick={() => dismissAway()}>
          <Icon name="X" size={15} />
        </button>
      </div>
    </div>
  );
}

function Stat({ icon, label, value }: { icon: string; label: string; value: string }) {
  return (
    <div className="card row">
      <div className="tile-icon" style={{ background: "var(--af-surface-2)", color: "var(--af-text)" }}>
        <Icon name={icon} />
      </div>
      <div>
        <div className="small muted">{label}</div>
        <div style={{ fontSize: 20, fontWeight: 700 }}>{value}</div>
      </div>
    </div>
  );
}

export function RunStatus({ status }: { status: string }) {
  const t = useT();
  const cls = status === "completed" ? "ok" : status === "failed" ? "err" : status === "stopped" ? "warn" : "primary";
  return <span className={`badge ${cls}`}>{t(`run.status.${status}`)}</span>;
}

/**
 * Flow tile. Only the title is a link (buttons inside a link would be nested interactive content). `actions` renders extra icon buttons in the footer.
 * `select` (Library selection mode) puts a checkbox in place of the favorite star.
 */
export function FlowCard({ id, actions, select }: { id: string; actions?: ReactNode; select?: { checked: boolean; onToggle: () => void } }) {
  const t = useT();
  const flow = useStore((s) => s.flows.find((f) => f.id === id));
  const library = useStore((s) => s.flows);
  const save = useStore((s) => s.saveFlow);
  const navigate = useNavigate();
  if (!flow) return null;
  return (
    <div
      data-flow-id={id}
      className={`card hover flow-card${select?.checked ? " selected" : ""}`}
      style={{ cursor: "pointer" }}
      // The whole card answers, not only its name or the small box. Keyboards use those.
      // Capture: while selecting, the name must not open the flow.
      onClickCapture={(e) => {
        const on = (e.target as HTMLElement).closest("a, button, input, label");
        if (select && (!on || on.tagName === "A")) {
          e.preventDefault();
          e.stopPropagation();
          select.onToggle();
        }
      }}
      onClick={(e) => {
        if (!select && !(e.target as HTMLElement).closest("a, button, input, label") && !window.getSelection()?.toString()) navigate(`/flows/${flow.id}`);
      }}
    >
      <div className="row">
        {select && <input type="checkbox" className="check" checked={select.checked} onChange={select.onToggle} aria-label={t("flows.select.one", { name: flow.name })} />}
        <FlowIcon flow={flow} />
        <div className="grow" style={{ minWidth: 0 }}>
          <HashLink to={`/flows/${flow.id}`} className="truncate" style={{ display: "block", fontWeight: 700, color: "inherit", textDecoration: "none" }}>{flow.name.trim() || t("flows.new")}</HashLink>
          <span className="small muted truncate" style={{ display: "block" }}>{tp(describeTrigger(flow.trigger))}</span>
        </div>
        <button
          className="btn ghost icon sm"
          aria-label={t("flows.favorite")}
          aria-pressed={flow.favorite}
          onClick={() => void save({ ...flow, favorite: !flow.favorite }, { snapshot: false })}
        >
          <Icon name="Star" size={16} className={flow.favorite ? "icon-on filled" : ""} />
        </button>
      </div>
      <div className="meta">
        <span className="badge">{flow.mode === "easy" ? t("mode.easy") : t("mode.pro")}</span>
        <SafetyBadge flow={flow} library={library} />
        {flow.tags.slice(0, 2).map((tag) => (
          <span key={tag} className="badge">#{tag}</span>
        ))}
      </div>
      <TriggerBadge flow={flow} />
      <div className="row between">
        <span className="small subtle">{formatRelative(Date.parse(flow.updatedAt))}</span>
        <div className="row" style={{ gap: 4 }}>
          {actions}
          <button className="btn sm primary" onClick={() => void startFlow(flow, navigate)}>
            <Icon name="Play" size={14} /> {t("flows.run")}
          </button>
        </div>
      </div>
    </div>
  );
}
