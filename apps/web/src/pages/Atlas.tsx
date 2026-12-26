import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { TEMPLATES, TEMPLATE_CATEGORIES, analyzeRisk, explainFlow, importFlow, type Flow, type ImportResult, type Platform, type TemplateCategory } from "@autoflow/core";
import { Shell } from "../components/Shell";
import { Icon } from "../components/Icon";
import { Empty, Field, FlowIcon, Modal, SafetyBadge, Seg } from "../components/ui";
import { forSharing } from "../lib/actions";
import { goBack } from "../lib/back";
import { useStore } from "../lib/store";
import { inLanguage } from "../lib/templateTexts";
import { api, ApiError, auth, getToken } from "../lib/api";
import { confirmDialog } from "../lib/dialog";
import { ImportReview } from "../components/ImportReview";
import { getLocale, tp, useT } from "../i18n";
import { errorText } from "../lib/errorText";

interface CommunityTemplate {
  id: string;
  name: string;
  description: string;
  category: string;
  platforms: Platform[];
  author: { name: string | null };
  risk: { level: "low" | "medium" | "high"; score: number; permissions: string[] };
  installs: number;
  rating: { average: number | null; count: number };
  /** In one's own list: published, or taken down by reports or an operator. */
  status?: string;
  flow?: Flow;
}

interface CommunityPage {
  templates: CommunityTemplate[];
  total?: number;
}

export function AtlasPage() {
  const t = useT();
  const { id } = useParams();
  const toast = useStore((s) => s.toast);
  const navigate = useNavigate();
  const [tab, setTab] = useState<"official" | "community" | "mine">("official");
  const [published, setPublished] = useState(0);
  const [cat, setCat] = useState<TemplateCategory | "all">("all");
  const [plat, setPlat] = useState<Platform | "all">("all");
  const [q, setQ] = useState("");
  const [community, setCommunity] = useState<CommunityTemplate[] | null>(null);
  const [communityError, setCommunityError] = useState<string | null>(null);
  const [page, setPage] = useState({ page: 1, total: 0 });
  const [loadingMore, setLoadingMore] = useState(false);
  /** The search the list on screen belongs to: "Show more" continues it, and its answer is dropped once the search changed. */
  const query = useRef("");

  const official = useMemo(
    () =>
      TEMPLATES.filter((tpl) => (cat === "all" || tpl.category === cat) && (plat === "all" || tpl.platforms.includes(plat)) && (!q || `${t(`tpl.${tpl.id}.name`)} ${t(`tpl.${tpl.id}.desc`)}`.toLowerCase().includes(q.toLowerCase()))),
    [cat, plat, q, t],
  );

  useEffect(() => {
    if (tab !== "community") return;
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (cat !== "all") params.set("category", cat);
    if (plat !== "all") params.set("platform", plat);
    setCommunityError(null);
    query.current = params.toString();
    // Typing waits a moment before asking the server, and an older (slower) answer never replaces a newer one.
    let stale = false;
    const timer = setTimeout(() => {
      api<CommunityPage>(`/v1/atlas/templates?${params}`, { auth: false })
        .then((r) => {
          if (stale) return;
          setCommunity(r.templates);
          setPage({ page: 1, total: r.total ?? 0 });
        })
        .catch((e: ApiError) => {
          if (stale) return;
          setCommunity([]);
          setCommunityError(e.status === 0 ? t("atlas.offline") : errorText(e));
        });
    }, q ? 300 : 0);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [tab, q, cat, plat, t]);

  const loadMore = async () => {
    const from = query.current;
    setLoadingMore(true);
    try {
      const r = await api<CommunityPage>(`/v1/atlas/templates?${from ? `${from}&` : ""}page=${page.page + 1}`, { auth: false });
      if (query.current !== from) return;
      // A template published meanwhile shifts the pages: never list one twice.
      setCommunity((old) => [...(old ?? []), ...r.templates.filter((n) => !old?.some((o) => o.id === n.id))]);
      setPage({ page: page.page + 1, total: r.templates.length ? (r.total ?? 0) : 0 });
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setLoadingMore(false);
    }
  };

  const tplDetail = id ? TEMPLATES.find((x) => x.id === id) : undefined;

  return (
    <Shell title={<h2>{t("nav.atlas")}</h2>} actions={<PublishButton onPublished={() => setPublished((n) => n + 1)} />}>
      <div className="page">
        <div className="page-head">
          <div>
            <h1>{t("atlas.title")}</h1>
            <p>{t("atlas.sub")}</p>
          </div>
          <Seg value={tab} onChange={setTab} options={[{ value: "official", label: t("atlas.official"), icon: "BadgeCheck" }, { value: "community", label: t("atlas.community"), icon: "Globe" }, { value: "mine", label: t("atlas.mine"), icon: "User" }]} />
        </div>
        {tab !== "mine" && <div className="row wrap">
          <div className="input-group" style={{ flex: "1 1 260px", maxWidth: 380 }}>
            <Icon name="Search" size={16} />
            <input className="input" placeholder={t("atlas.search")} value={q} onChange={(e) => setQ(e.target.value)} aria-label={t("atlas.search")} />
          </div>
          <select className="select" style={{ width: "auto" }} value={plat} onChange={(e) => setPlat(e.target.value as Platform | "all")} aria-label={t("atlas.platform")}>
            <option value="all">{t("atlas.allPlatforms")}</option>
            {(["windows", "android", "web"] as const).map((p) => <option key={p} value={p}>{t(`platform.${p}`)}</option>)}
          </select>
        </div>}
        {tab !== "mine" && <div className="row wrap">
          <button className={`badge${cat === "all" ? " primary" : ""}`} style={{ cursor: "pointer" }} aria-pressed={cat === "all"} onClick={() => setCat("all")}>{t("flows.all")}</button>
          {TEMPLATE_CATEGORIES.map((c) => (
            <button key={c} className={`badge${cat === c ? " primary" : ""}`} style={{ cursor: "pointer" }} aria-pressed={cat === c} onClick={() => setCat(c)}>{t(`atlas.cat.${c}`)}</button>
          ))}
        </div>}

        {tab === "mine" ? <MyTemplates key={published} /> : tab === "official" ? (
          <div className="grid auto">
            {official.map((tpl) => (
              <div key={tpl.id} className="card hover flow-card" onClick={() => navigate(`/atlas/${tpl.id}`)} role="link" tabIndex={0} onKeyDown={(e) => e.key === "Enter" && navigate(`/atlas/${tpl.id}`)}>
                <div className="row">
                  <FlowIcon flow={tpl.flow} />
                  <div className="grow" style={{ minWidth: 0 }}>
                    <b style={{ display: "block" }}>{t(`tpl.${tpl.id}.name`)}</b>
                    <span className="small muted">{t(`atlas.cat.${tpl.category}`)} · {t(`atlas.diff.${tpl.difficulty}`)}</span>
                  </div>
                  <Icon name="BadgeCheck" size={18} className="icon-on" />
                </div>
                <p className="small muted">{t(`tpl.${tpl.id}.desc`)}</p>
                <div className="meta">
                  <SafetyBadge flow={tpl.flow} />
                  {tpl.platforms.map((p) => <span key={p} className="badge"><Icon name={p === "windows" ? "Monitor" : p === "android" ? "Smartphone" : "Globe"} size={12} /> {t(`platform.${p}`)}</span>)}
                </div>
              </div>
            ))}
            {official.length === 0 && <div className="card"><Empty icon="Search" title={t("common.noResults")} /></div>}
          </div>
        ) : community === null ? (
          <p className="muted">{t("common.loading")}</p>
        ) : community.length === 0 ? (
          <div className="card"><Empty icon="Globe" title={communityError ?? t(q || cat !== "all" || plat !== "all" ? "common.noResults" : "atlas.communityEmpty")} body={communityError || q || cat !== "all" || plat !== "all" ? undefined : t("atlas.communityEmptyBody")} /></div>
        ) : (
          <>
            <div className="grid auto">
              {community.map((c) => <CommunityCard key={c.id} item={c} />)}
            </div>
            {community.length < page.total && (
              <div className="row" style={{ justifyContent: "center" }}>
                <button className="btn" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? t("common.loading") : t("atlas.showMore")}</button>
              </div>
            )}
          </>
        )}
      </div>
      {tplDetail && <TemplateDetail key={tplDetail.id} id={tplDetail.id} onClose={() => goBack(navigate, "/atlas")} />}
    </Shell>
  );
}

/** What the user has published, with a way to take it back. */
function MyTemplates() {
  const t = useT();
  const toast = useStore((s) => s.toast);
  const [list, setList] = useState<CommunityTemplate[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const load = useCallback(async () => {
    setProblem(null);
    if (!(await getToken())) {
      setList([]);
      return setProblem(t("atlas.mineSignIn"));
    }
    try {
      setList((await api<CommunityPage>("/v1/atlas/templates/mine")).templates);
    } catch (e) {
      setList([]);
      setProblem((e as ApiError).status === 0 ? t("atlas.offline") : errorText(e));
    }
  }, [t]);
  useEffect(() => void load(), [load]);
  const unpublish = async (item: CommunityTemplate) => {
    if (!(await confirmDialog({ title: t("atlas.unpublishTitle", { name: item.name }), body: t("atlas.unpublishBody"), tone: "danger", confirmLabel: t("atlas.unpublish") }))) return;
    try {
      await api(`/v1/atlas/templates/${item.id}`, { method: "DELETE" });
      setList((l) => l && l.filter((x) => x.id !== item.id));
      toast("success", t("atlas.unpublished"));
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  if (!list) return <p className="muted">{t("common.loading")}</p>;
  if (!list.length) return <div className="card"><Empty icon="User" title={problem ?? t("atlas.mineEmpty")} body={problem ? undefined : t("atlas.mineEmptyBody")} /></div>;
  return (
    <div className="grid auto">
      {list.map((item) => (
        <div key={item.id} className="card flow-card">
          <b className="truncate">{item.name}</b>
          <span className="small muted">{[item.rating.average != null && `★ ${item.rating.average.toFixed(1)} (${item.rating.count})`, t("atlas.installs", { n: item.installs })].filter(Boolean).join(" · ")}</span>
          <p className="small muted">{item.description}</p>
          <div className="meta"><span className={`badge ${item.status === "published" ? "ok" : "warn"}`}>{t(item.status === "published" ? "atlas.status.published" : "atlas.status.hidden")}</span></div>
          <div className="row end">{item.status !== "removed" && <button className="btn sm ghost" onClick={() => void unpublish(item)}><Icon name="Trash2" size={14} /> {t("atlas.unpublish")}</button>}</div>
        </div>
      ))}
    </div>
  );
}

/** Template id → the copy made from it in this session (Atlas "Try" / "Add"). */
const triedCopies = new Map<string, string>();

function TemplateDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const install = useStore((s) => s.installTemplate);
  const tpl = TEMPLATES.find((x) => x.id === id)!;
  const risk = analyzeRisk(tpl.flow);
  const [busy, setBusy] = useState(false);
  // Two quick taps on the ✕ before the page changed would go back two pages.
  const closing = useRef(false);
  const close = () => {
    if (closing.current) return;
    closing.current = true;
    onClose();
  };
  /** One action at a time: a double click must not save two copies. */
  const once = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };
  /** "Try" and "Add" reuse the copy made earlier in this session (if it still exists) instead of piling up duplicates. */
  const tryCopy = async () => {
    const prev = triedCopies.get(tpl.id);
    const existing = prev ? useStore.getState().flows.find((f) => f.id === prev) : undefined;
    if (existing) return existing;
    const f = await install(tpl.id);
    if (f) triedCopies.set(tpl.id, f.id);
    return f;
  };
  return (
    <Modal
      wide
      title={t(`tpl.${tpl.id}.name`)}
      icon={tpl.flow.icon}
      onClose={close}
      footer={
        <>
          <button className="btn" disabled={busy} onClick={() => void once(async () => { const f = await tryCopy(); if (f) navigate(tpl.flow.stage ? `/stage?flow=${f.id}` : `/canvas?flow=${f.id}&autorun=1`); })}><Icon name={tpl.flow.stage ? "MonitorPlay" : "Target"} size={15} /> {tpl.flow.stage ? t("atlas.tryOnStage") : t("atlas.tryInCanvas")}</button>
          <button className="btn primary" disabled={busy} onClick={() => void once(async () => { const f = (await tryCopy()) ?? undefined; if (f) navigate(`/flows/${f.id}`); })}><Icon name="Download" size={15} /> {t("atlas.install")}</button>
        </>
      }
    >
      <p className="muted">{t(`tpl.${tpl.id}.desc`)}</p>
      {tpl.category === "gaming" && <div className="callout warn small"><Icon name="ShieldAlert" size={16} /> <span>{t("stage.tos")}</span></div>}
      <div className="row wrap">
        <SafetyBadge flow={tpl.flow} />
        <span className="badge primary"><Icon name="BadgeCheck" size={12} /> {t("atlas.verified", { date: tpl.verifiedAt.slice(0, 10) })}</span>
        {tpl.platforms.map((p) => <span key={p} className="badge">{t(`platform.${p}`)}</span>)}
      </div>
      {risk.permissions.length > 0 && (
        <div className="stack-sm">
          <span className="label">{t("import.permissions")}</span>
          <div className="row wrap">{risk.permissions.map((p) => <span key={p} className="badge">{t(p)}</span>)}</div>
        </div>
      )}
      <div className="card" style={{ background: "var(--af-bg-2)" }}>
        <span className="label">{t("editor.explain")}</span>
        <div className="stack-xs small" style={{ marginTop: 8 }}>
          {explainFlow(inLanguage(tpl.flow)).map((l, i) => <div key={i} style={{ paddingLeft: l.depth * 16 }}>{tp(l.phrase)}</div>)}
        </div>
      </div>
    </Modal>
  );
}

function CommunityCard({ item }: { item: CommunityTemplate }) {
  const t = useT();
  const toast = useStore((s) => s.toast);
  const [installing, setInstalling] = useState(false);
  const [review, setReview] = useState<ImportResult | null>(null);
  const [rating, setRating] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [score, setScore] = useState(item.rating);
  const installIt = async () => {
    if (installing) return;
    setInstalling(true);
    try {
      const r = await api<{ template: CommunityTemplate & { flow: Flow } }>(`/v1/atlas/templates/${item.id}`, { auth: false });
      // Somebody else's flow: looked at before it is in the library, as from a link or a file. It could be one that
      // starts by itself every minute.
      setReview(await importFlow(JSON.stringify({ ...r.template.flow, id: `f_${item.id.slice(0, 20)}_${Date.now().toString(36)}` })));
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setInstalling(false);
    }
  };
  const rate = async (stars: number) => {
    setRating(false);
    try {
      const r = await api<{ average: number | null; count: number }>(`/v1/atlas/templates/${item.id}/rating`, { method: "PUT", json: { stars } });
      setScore({ average: r.average, count: r.count });
      toast("success", t("atlas.rated"));
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  const report = async (reason: string, details: string) => {
    setReporting(false);
    try {
      await api(`/v1/atlas/templates/${item.id}/reports`, { method: "POST", json: { reason, details } });
      toast("success", t("atlas.reported"));
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  return (
    <div className="card flow-card">
      <div className="row">
        <div className="tile-icon" style={{ background: "var(--af-gradient)" }}><Icon name="Globe" /></div>
        <div className="grow" style={{ minWidth: 0 }}>
          <b className="truncate" style={{ display: "block" }}>{item.name}</b>
          <span className="small muted">{[
            item.author.name,
            // The server sends null until someone has rated the template.
            score.average != null && `★ ${score.average.toFixed(1)} (${score.count})`,
            t("atlas.installs", { n: item.installs }),
          ].filter(Boolean).join(" · ")}</span>
        </div>
      </div>
      <p className="small muted">{item.description}</p>
      <div className="meta">
        <SafetyBadge level={item.risk.level} />
        {item.risk.permissions.slice(0, 3).map((p) => <span key={p} className="badge">{t(p)}</span>)}
      </div>
      <div className="row wrap end">
        <button className="btn sm ghost" onClick={async () => ((await getToken()) ? setRating(true) : toast("warning", t("atlas.rateSignIn")))}><Icon name="Star" size={14} /> {t("atlas.rate")}</button>
        <button className="btn sm ghost" onClick={() => setReporting(true)}><Icon name="ShieldAlert" size={14} /> {t("atlas.report")}</button>
        <button className="btn sm primary" disabled={installing} onClick={() => void installIt()}><Icon name="Download" size={14} /> {t("atlas.install")}</button>
      </div>
      {review && (
        <ImportReview
          result={review}
          onClose={() => setReview(null)}
          onSaved={() => void api(`/v1/atlas/templates/${item.id}/install`, { method: "POST", auth: false }).catch(() => undefined)}
          keepOff
        />
      )}
      {reporting && <ReportDialog onSend={(reason, details) => void report(reason, details)} onClose={() => setReporting(false)} />}
      {rating && (
        <Modal title={t("atlas.rateTitle", { name: item.name })} icon="Star" onClose={() => setRating(false)}>
          <div className="row" style={{ justifyContent: "center" }} role="group" aria-label={t("atlas.rate")}>
            {[1, 2, 3, 4, 5].map((n) => <button key={n} className="btn" onClick={() => void rate(n)} aria-label={t("atlas.stars", { n })}>{n} ★</button>)}
          </div>
        </Modal>
      )}
    </div>
  );
}

/** What the server knows as a reason (apps/api db/atlas REPORT_REASONS). */
const REPORT_REASONS = ["spam", "malicious", "cheating", "inappropriate", "copyright", "broken", "other"] as const;

function ReportDialog({ onSend, onClose }: { onSend: (reason: string, details: string) => void; onClose: () => void }) {
  const t = useT();
  const [reason, setReason] = useState<string>("");
  const [details, setDetails] = useState("");
  // "Something else" says nothing without words.
  const ready = !!reason && (reason !== "other" || !!details.trim());
  return (
    <Modal title={t("atlas.report")} icon="ShieldAlert" onClose={onClose} footer={<><button className="btn" onClick={onClose}>{t("common.cancel")}</button><button className="btn primary" disabled={!ready} onClick={() => onSend(reason, details.trim())}>{t("atlas.report")}</button></>}>
      <fieldset className="stack-xs" style={{ border: 0, margin: 0, padding: 0 }}>
        <legend className="label">{t("atlas.reportReason")}</legend>
        {REPORT_REASONS.map((r) => <label key={r} className="row"><input type="radio" name="reason" checked={reason === r} onChange={() => setReason(r)} /> {t(`atlas.report.${r}`)}</label>)}
      </fieldset>
      <Field label={t("atlas.report.details")}><textarea className="textarea" rows={4} maxLength={1000} value={details} onChange={(e) => setDetails(e.target.value)} /></Field>
    </Modal>
  );
}

function PublishButton({ onPublished }: { onPublished: () => void }) {
  const t = useT();
  const flows = useStore((s) => s.flows);
  const toast = useStore((s) => s.toast);
  const [open, setOpen] = useState(false);
  const [flowId, setFlowId] = useState("");
  const [category, setCategory] = useState<TemplateCategory>("clicking");
  /** The author's name as the account has it; unknown while signed out or offline, and then left alone. */
  const [known, setKnown] = useState<string | null>(null);
  const [name, setName] = useState("");
  const show = () => {
    setOpen(true);
    auth.me().then((u) => {
      if (!u) return;
      setKnown(u.displayName ?? "");
      setName(u.displayName ?? "");
    }, () => undefined);
  };
  const publish = async () => {
    const flow = flows.find((f) => f.id === flowId);
    if (!flow) return;
    if (!(await getToken())) return toast("warning", t("atlas.signInFirst"));
    const shared = await forSharing(flow);
    if (!shared) return;
    try {
      if (known !== null && name.trim() !== known) setKnown((await auth.update({ displayName: name.trim() || null })).displayName ?? "");
      await api("/v1/atlas/templates", { method: "POST", json: { flow: shared, category, locale: getLocale() } });
      toast("success", t("atlas.published"));
      onPublished();
      setOpen(false);
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  return (
    <>
      <button className="btn sm" onClick={show} disabled={!flows.length}><Icon name="Upload" size={15} /> {t("atlas.publish")}</button>
      {open && (
        <Modal title={t("atlas.publish")} icon="Upload" onClose={() => setOpen(false)} footer={<><button className="btn" onClick={() => setOpen(false)}>{t("common.cancel")}</button><button className="btn primary" onClick={publish} disabled={!flowId}>{t("atlas.publish")}</button></>}>
          <p className="small muted">{t("atlas.publishHint")}</p>
          <select className="select" value={flowId} onChange={(e) => setFlowId(e.target.value)} aria-label={t("editor.flow")}>
            <option value="">—</option>
            {flows.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
          <select className="select" value={category} onChange={(e) => setCategory(e.target.value as TemplateCategory)} aria-label={t("atlas.category")}>
            {TEMPLATE_CATEGORIES.map((c) => <option key={c} value={c}>{t(`atlas.cat.${c}`)}</option>)}
          </select>
          {known !== null && <Field label={t("atlas.authorName")} hint={t("atlas.authorNameHint")}><input className="input" maxLength={60} autoComplete="nickname" value={name} onChange={(e) => setName(e.target.value)} /></Field>}
        </Modal>
      )}
    </>
  );
}
