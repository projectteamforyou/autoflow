/**
 * Operator page (only for accounts the server reports as isAdmin): payment keys, prices,
 * recent orders, Business entitlements, license keys and the audit log. Secrets are write-only here — the
 * server returns whether each one is set and at most its last four characters.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { CURRENCIES, explainFlow, formatPrice, fromDecimalAmount, toDecimalAmount, type BillingPeriod, type Currency, type Flow, type PriceTable } from "@autoflow/core";
import { Shell } from "../components/Shell";
import { Icon } from "../components/Icon";
import { Empty, Field, Group, Modal, SafetyBadge, Seg, Switch, download } from "../components/ui";
import { api, auth, type User } from "../lib/api";
import { useStore } from "../lib/store";
import { formatNumber, getLocale, tp, useLocale, useT } from "../i18n";
import { errorText } from "../lib/errorText";
import { confirmDialog } from "../lib/dialog";
import { SignInForm } from "../components/SignInForm";
import { UsageCard } from "./AdminUsage";

interface SecretView {
  set: boolean;
  last4: string | null;
}

interface AdminSettings {
  encryptionAvailable: boolean;
  portone: { enabled: boolean; ready: boolean; storeId: string; channelKey: string; apiSecret: SecretView };
  paypal: { enabled: boolean; ready: boolean; env: "live" | "sandbox"; clientId: string; clientSecret: SecretView };
  prices: PriceTable;
}

interface AdminOrder {
  id: string;
  provider: string;
  period: BillingPeriod;
  amount: number;
  currency: Currency;
  status: string;
  createdAt: string;
  buyerEmail: string;
  failureReason: string | null;
}

interface Lookup {
  user: { email: string; usageType: string; emailVerified: boolean };
  status: string;
  entitlement: { validUntil: string } | null;
  orders?: AdminOrder[];
}

interface AuditEntry {
  id: string;
  actorEmail: string;
  action: string;
  target: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

const when = (iso: string) => new Intl.DateTimeFormat(getLocale(), { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));

export function AdminPage() {
  const t = useT();
  const [me, setMe] = useState<User | null | undefined>(undefined);
  // The server could not be asked (offline, 5xx): that is not "you are not an operator", so no sign-in form.
  const [error, setError] = useState<string | null>(null);
  const check = useCallback(() => {
    setError(null);
    auth.me().then(setMe).catch((e) => setError(errorText(e)));
  }, []);
  useEffect(check, [check]);
  return (
    <Shell title={<h1>{t("admin.title")}</h1>}>
      <div className="page" style={{ maxWidth: 980 }}>
        {me === undefined ? (
          error ? <LoadError text={error} retry={check} /> : <p className="muted small">{t("common.loading")}</p>
        ) : !me?.isAdmin ? (
          <>
            <Empty icon="Shield" title={t("admin.forbidden")} />
            {me ? <ClaimCard onClaimed={setMe} /> : <SignInForm className="card stack-sm" onSignedIn={setMe} />}
          </>
        ) : (
          <>
            <OverviewCard />
            <UsageCard />
            <KeysCard />
            <EntitlementCard />
            <LicenseKeysCard />
            <OrdersCard />
            <ReportsCard />
            <SharesCard />
            <AuditCard />
          </>
        )}
      </div>
    </Shell>
  );
}

/** A card whose data could not be loaded says why and can be asked again; it never looks like "nothing there". */
function LoadError({ text, retry }: { text: string; retry: () => void }) {
  const t = useT();
  return (
    <div className="callout err small row between" role="alert">
      <span className="grow">{text}</span>
      <button className="btn sm" onClick={retry}><Icon name="RotateCcw" size={14} /> {t("common.refresh")}</button>
    </div>
  );
}

const PAGE = 100;

/** A list of the admin API, a page at a time; the newest first. */
function usePaged<T extends { id: string }>(path: string, field: string) {
  const [items, setItems] = useState<T[] | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // An answer for another filter, or from before a refresh, is dropped.
  const gen = useRef(0);
  const fetchFrom = useCallback(async (offset: number) => {
    const mine = ++gen.current;
    try {
      const r = await api<Record<string, T[]>>(`${path}${path.includes("?") ? "&" : "?"}limit=${PAGE}&offset=${offset}`);
      if (mine !== gen.current) return;
      const got = r[field] ?? [];
      // Something new came in since the last page: its last entries are sent once more.
      setItems((prev) => (offset && prev ? [...prev, ...got.filter((g) => !prev.some((p) => p.id === g.id))] : got));
      setMore(got.length === PAGE);
      setError(null);
    } catch (e) {
      if (mine === gen.current) setError(errorText(e));
    }
  }, [path, field]);
  const load = useCallback(() => void fetchFrom(0), [fetchFrom]);
  useEffect(load, [load]);
  return { items, error, load, more: more ? () => void fetchFrom(items?.length ?? 0) : null };
}

function MoreButton({ more }: { more: (() => void) | null }) {
  const t = useT();
  return more && <div className="row" style={{ justifyContent: "center" }}><button className="btn sm" onClick={more}>{t("atlas.showMore")}</button></div>;
}

/** Operator bootstrap when no mail provider is configured: the server's ADMIN_SETUP_CODE proves ownership. */
function ClaimCard({ onClaimed }: { onClaimed: (u: User) => void }) {
  const t = useT();
  const toast = useStore((s) => s.toast);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      const r = await api<{ user: User }>("/v1/me/admin-claim", { method: "POST", json: { code } });
      onClaimed(r.user);
      toast("success", t("admin.claimDone"));
    } catch {
      toast("error", t("admin.claimFailed"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card stack-sm">
      <h3>{t("admin.claimTitle")}</h3>
      <p className="small muted">{t("admin.claimBody")}</p>
      <div className="input-group">
        <input className="input mono" type="password" autoComplete="off" value={code} onChange={(e) => setCode(e.target.value)} aria-label={t("admin.claimTitle")} />
        <button className="btn primary" disabled={busy || code.trim().length < 24} onClick={submit}>{t("admin.claimSubmit")}</button>
      </div>
    </div>
  );
}

function SecretInput({ label, view, value, onChange, onClear }: { label: string; view: SecretView; value: string; onChange: (v: string) => void; onClear: () => void }) {
  const t = useT();
  const hint = view.set ? (view.last4 ? t("admin.secretSet", { last4: view.last4 }) : t("admin.secretSetNoHint")) : t("admin.secretNotSet");
  return (
    <Field label={label} hint={`${hint} · ${t("admin.secretKeep")}`}>
      <div className="input-group">
        <input className="input mono" type="password" autoComplete="off" value={value} onChange={(e) => onChange(e.target.value.trim())} placeholder={view.set ? `••••${view.last4 ?? ""}` : ""} />
        {view.set && <button type="button" className="btn ghost" onClick={onClear}>{t("admin.clear")}</button>}
      </div>
    </Field>
  );
}

function KeysCard() {
  const t = useT();
  const loc = useLocale();
  const toast = useStore((s) => s.toast);
  const [s, setS] = useState<AdminSettings | null>(null);
  const [form, setForm] = useState({ portoneEnabled: false, storeId: "", channelKey: "", apiSecret: "", paypalEnabled: false, env: "sandbox" as "live" | "sandbox", clientId: "", clientSecret: "" });
  const [clear, setClear] = useState<{ apiSecret?: boolean; clientSecret?: boolean }>({});
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback((v: AdminSettings) => {
    setS(v);
    setForm({ portoneEnabled: v.portone.enabled, storeId: v.portone.storeId, channelKey: v.portone.channelKey, apiSecret: "", paypalEnabled: v.paypal.enabled, env: v.paypal.env, clientId: v.paypal.clientId, clientSecret: "" });
    setClear({});
    const p: Record<string, string> = {};
    for (const period of ["month", "year"] as const) for (const c of CURRENCIES) p[`${period}.${c}`] = toDecimalAmount(v.prices[period][c], c);
    setPrices(p);
  }, []);

  const fetchSettings = useCallback(() => {
    setError(null);
    api<{ settings: AdminSettings }>("/v1/admin/billing/settings").then((r) => load(r.settings)).catch((e) => setError(errorText(e)));
  }, [load]);
  useEffect(fetchSettings, [fetchSettings]);

  if (!s) return error ? <section className="card stack"><h3><Icon name="KeyRound" size={16} /> {t("admin.keys")}</h3><LoadError text={error} retry={fetchSettings} /></section> : <p className="muted small">{t("common.loading")}</p>;

  const save = async () => {
    const pricePatch: Record<string, Record<string, number>> = {};
    for (const [k, v] of Object.entries(prices)) {
      const [period, cur] = k.split(".") as [BillingPeriod, Currency];
      const minor = fromDecimalAmount(v, cur);
      if (minor === null || minor <= 0) return toast("error", `${t("admin.prices")}: ${period} ${cur}`);
      (pricePatch[period] ??= {})[cur] = minor;
    }
    const body = {
      portone: { enabled: form.portoneEnabled, storeId: form.storeId, channelKey: form.channelKey, ...(form.apiSecret ? { apiSecret: form.apiSecret } : clear.apiSecret ? { apiSecret: null } : {}) },
      paypal: { enabled: form.paypalEnabled, env: form.env, clientId: form.clientId, ...(form.clientSecret ? { clientSecret: form.clientSecret } : clear.clientSecret ? { clientSecret: null } : {}) },
      prices: pricePatch,
    };
    setBusy(true);
    try {
      const r = await api<{ settings: AdminSettings }>("/v1/admin/billing/settings", { method: "PUT", json: body });
      load(r.settings);
      toast("success", t("admin.saved"));
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const f = <K extends keyof typeof form>(k: K) => (v: (typeof form)[K]) => setForm((x) => ({ ...x, [k]: v }));
  const readyBadge = (ready: boolean) => <span className={`badge ${ready ? "ok" : "warn"}`}>{ready ? t("admin.ready") : t("admin.notReady")}</span>;

  return (
    <section className="card stack">
      <h3><Icon name="KeyRound" size={16} /> {t("admin.keys")}</h3>
      {!s.encryptionAvailable && <div className="callout warn small"><Icon name="ShieldAlert" size={16} /> {t("admin.encryptionMissing")}</div>}
      <div className="grid cols-2">
        <div className="stack-sm">
          <div className="row between"><b>PortOne · KCP (KRW)</b>{readyBadge(s.portone.ready)}</div>
          <div className="row between"><span className="label">{t("admin.enabled")}</span><Switch checked={form.portoneEnabled} onChange={f("portoneEnabled")} label={t("admin.enabled")} /></div>
          <Field label={t("admin.storeId")}><input className="input mono" value={form.storeId} onChange={(e) => f("storeId")(e.target.value.trim())} /></Field>
          <Field label={t("admin.channelKey")}><input className="input mono" value={form.channelKey} onChange={(e) => f("channelKey")(e.target.value.trim())} /></Field>
          <SecretInput label={t("admin.apiSecret")} view={clear.apiSecret ? { set: false, last4: null } : s.portone.apiSecret} value={form.apiSecret} onChange={f("apiSecret")} onClear={() => setClear((c) => ({ ...c, apiSecret: true }))} />
        </div>
        <div className="stack-sm">
          <div className="row between"><b>PayPal (USD)</b>{readyBadge(s.paypal.ready)}</div>
          <div className="row between"><span className="label">{t("admin.enabled")}</span><Switch checked={form.paypalEnabled} onChange={f("paypalEnabled")} label={t("admin.enabled")} /></div>
          <Group label={t("admin.env")}><Seg value={form.env} onChange={f("env")} options={[{ value: "sandbox", label: "Sandbox" }, { value: "live", label: "Live" }]} /></Group>
          <Field label={t("admin.clientId")}><input className="input mono" value={form.clientId} onChange={(e) => f("clientId")(e.target.value.trim())} /></Field>
          <SecretInput label={t("admin.clientSecret")} view={clear.clientSecret ? { set: false, last4: null } : s.paypal.clientSecret} value={form.clientSecret} onChange={f("clientSecret")} onClear={() => setClear((c) => ({ ...c, clientSecret: true }))} />
        </div>
      </div>
      <h4 style={{ margin: 0 }}>{t("admin.prices")}</h4>
      <div className="grid cols-2">
        {(["month", "year"] as const).flatMap((period) =>
          CURRENCIES.map((c) => (
            <Field key={`${period}.${c}`} label={`${t(`billing.period.${period}`)} · ${c}`} hint={fromDecimalAmount(prices[`${period}.${c}`] ?? "", c) ? formatPrice(fromDecimalAmount(prices[`${period}.${c}`]!, c)!, c, loc) : undefined}>
              <input className="input mono" inputMode="decimal" value={prices[`${period}.${c}`] ?? ""} onChange={(e) => setPrices((p) => ({ ...p, [`${period}.${c}`]: e.target.value }))} />
            </Field>
          )),
        )}
      </div>
      <div className="row"><button className="btn primary" disabled={busy} onClick={() => void save()}><Icon name="Save" size={15} /> {t("common.save")}</button></div>
    </section>
  );
}

function EntitlementCard() {
  const t = useT();
  const toast = useStore((s) => s.toast);
  const [email, setEmail] = useState("");
  const [months, setMonths] = useState(1);
  const [note, setNote] = useState("");
  const [found, setFound] = useState<Lookup | null>(null);

  const lookup = async (who: string) => {
    try {
      setFound(await api<Lookup>(`/v1/admin/billing/users?email=${encodeURIComponent(who)}`));
    } catch (e) {
      setFound(null);
      toast("error", errorText(e));
    }
  };
  /** Acts on the account that is shown, not on whatever has been typed into the search field since. */
  const change = async (who: string, action: "grant" | "revoke") => {
    if (action === "revoke" && !(await confirmDialog({ title: t("admin.revoke"), body: who, tone: "danger", confirmLabel: t("admin.revoke") }))) return;
    try {
      await api("/v1/admin/billing/entitlements", { method: "POST", json: { email: who, action, ...(action === "grant" ? { months } : {}), ...(note ? { note } : {}) } });
      toast("success", t(action === "grant" ? "admin.granted" : "admin.revoked"));
      await lookup(who);
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  return (
    <section className="card stack">
      <h3><Icon name="BadgeCheck" size={16} /> {t("admin.entitlements")}</h3>
      <form className="row wrap" onSubmit={(e) => { e.preventDefault(); void lookup(email); }}>
        <input className="input grow" type="email" required placeholder={t("admin.email")} aria-label={t("admin.email")} value={email} onChange={(e) => setEmail(e.target.value)} />
        <button className="btn"><Icon name="Search" size={15} /> {t("admin.lookup")}</button>
      </form>
      {found && (
        <div className="stack-sm">
          <div className="row wrap small">
            <b>{found.user.email}</b>
            <span className="badge">{found.user.usageType}</span>
            <span className="badge">{found.status}</span>
            <span className="muted">{found.entitlement ? t("admin.validUntil", { date: when(found.entitlement.validUntil) }) : t("admin.noEntitlement")}</span>
          </div>
          <div className="row wrap">
            <label className="row small">{t("admin.months")} <input className="input" type="number" min={1} max={120} value={months} onChange={(e) => setMonths(Math.max(1, Math.min(120, Number(e.target.value) || 1)))} style={{ width: 90 }} /></label>
            <input className="input grow" placeholder={t("admin.note")} aria-label={t("admin.note")} value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} />
            <button className="btn primary" onClick={() => void change(found.user.email, "grant")}>{t("admin.grant")}</button>
            <button className="btn danger" onClick={() => void change(found.user.email, "revoke")}>{t("admin.revoke")}</button>
          </div>
          {!!found.orders?.length && <><b className="small">{t("admin.orders")}</b><OrderTable orders={found.orders} /></>}
        </div>
      )}
    </section>
  );
}

interface AdminLicense {
  id: string;
  key: string;
  period: BillingPeriod;
  status: "issued" | "redeemed" | "revoked";
  redeemedByEmail: string | null;
  redeemedAt: string | null;
  note: string | null;
  createdAt: string;
}

/** Issue keys (plaintext shown once: copy or download), list them masked, revoke unused ones. */
function LicenseKeysCard() {
  const t = useT();
  const toast = useStore((s) => s.toast);
  const [period, setPeriod] = useState<BillingPeriod>("year");
  const [count, setCount] = useState(1);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<{ keys: string[]; at: Date; period: BillingPeriod; note: string } | null>(null);
  const [status, setStatus] = useState("");
  const { items: keys, error, load, more } = usePaged<AdminLicense>(`/v1/admin/billing/license-keys${status ? `?status=${status}` : ""}`, "keys");

  const issue = async () => {
    setBusy(true);
    try {
      const r = await api<{ keys: { key: string }[] }>("/v1/admin/billing/license-keys", { method: "POST", json: { period, count, ...(note.trim() ? { note: note.trim() } : {}) } });
      setFresh({ keys: r.keys.map((k) => k.key), at: new Date(), period, note: note.trim() });
      toast("success", t("admin.licenses.issued", { count: r.keys.length }));
      load();
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id: string, key: string) => {
    if (!(await confirmDialog({ title: t("admin.revoke"), body: key, tone: "danger", confirmLabel: t("admin.revoke") }))) return;
    try {
      await api(`/v1/admin/billing/license-keys/${id}/revoke`, { method: "POST" });
      toast("success", t("admin.licenses.revokedToast"));
      load();
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const text = fresh ? fresh.keys.join("\n") : "";
  const stamp = fresh ? fresh.at.toISOString().replace(/[:.]/g, "-").slice(0, 19) : "";
  const fileBody = fresh ? `AutoFlow Business license keys\nIssued: ${fresh.at.toISOString()}\nPeriod: ${fresh.period}\n${fresh.note ? `Note: ${fresh.note}\n` : ""}\n${text}\n` : "";

  return (
    <section className="card stack">
      <div className="row between">
        <h3><Icon name="KeyRound" size={16} /> {t("admin.licenses")}</h3>
        <div className="row">
          <select className="select" value={status} onChange={(e) => setStatus(e.target.value)} aria-label={t("admin.licenses")}>
            <option value="">{t("admin.allStatuses")}</option>
            {(["issued", "redeemed", "revoked"] as const).map((s) => <option key={s} value={s}>{t(`admin.licenses.status.${s}`)}</option>)}
          </select>
          <button className="btn ghost icon sm" onClick={load} aria-label={t("common.refresh")}><Icon name="RotateCcw" size={15} /></button>
        </div>
      </div>
      <form className="row wrap" onSubmit={(e) => { e.preventDefault(); void issue(); }}>
        <Seg value={period} onChange={setPeriod} options={[{ value: "month", label: t("billing.period.month") }, { value: "year", label: t("billing.period.year") }]} />
        <label className="row small">{t("admin.licenses.count")} <input className="input" type="number" min={1} max={50} value={count} onChange={(e) => setCount(Math.max(1, Math.min(50, Number(e.target.value) || 1)))} style={{ width: 80 }} /></label>
        <input className="input grow" style={{ minWidth: 0, flexBasis: 200 }} placeholder={t("admin.note")} aria-label={t("admin.note")} value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} />
        <button className="btn primary" disabled={busy}><Icon name="KeyRound" size={15} /> {t("admin.licenses.issue")}</button>
      </form>
      {fresh && (
        <div className="callout warn stack-sm" style={{ display: "grid" }}>
          <b>{t("admin.licenses.once")}</b>
          <pre className="mono small" style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{text}</pre>
          <div className="row wrap">
            <button className="btn sm" onClick={() => navigator.clipboard.writeText(text).then(() => toast("success", t("billing.license.copied")), () => toast("error", t("billing.license.copyFailed")))}><Icon name="Copy" size={14} /> {t("admin.licenses.copyAll")}</button>
            <button className="btn sm" onClick={() => download(`autoflow-license-keys-${stamp}.txt`, fileBody, "text/plain;charset=utf-8")}><Icon name="Download" size={14} /> {t("admin.licenses.download")}</button>
            <button className="btn sm ghost" onClick={() => setFresh(null)}>{t("common.close")}</button>
          </div>
        </div>
      )}
      {error ? (
        <LoadError text={error} retry={load} />
      ) : !keys ? (
        <p className="muted small">{t("common.loading")}</p>
      ) : !keys.length ? (
        <p className="muted small">{t("admin.licenses.none")}</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table className="table small">
            <thead>
              <tr>
                <th scope="col">{t("table.date")}</th>
                <th scope="col">{t("table.key")}</th>
                <th scope="col">{t("table.period")}</th>
                <th scope="col">{t("table.status")}</th>
                <th scope="col">{t("table.redeemedBy")}</th>
                <th scope="col">{t("table.note")}</th>
                <th scope="col"><span className="sr-only">{t("table.actions")}</span></th>
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k.id}>
                  <td>{when(k.createdAt)}</td>
                  <td className="mono">{k.key}</td>
                  <td>{t(`billing.period.${k.period}`)}</td>
                  <td><span className={`badge ${k.status === "redeemed" ? "ok" : k.status === "revoked" ? "err" : ""}`}>{t(`admin.licenses.status.${k.status}`)}</span></td>
                  <td>{k.redeemedByEmail ?? ""}</td>
                  <td className="muted">{k.note ?? ""}</td>
                  <td>{k.status === "issued" && <button className="btn sm danger" onClick={() => void revoke(k.id, k.key)}>{t("admin.revoke")}</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <MoreButton more={more} />
    </section>
  );
}

function OrderTable({ orders }: { orders: AdminOrder[] }) {
  const t = useT();
  const loc = useLocale();
  return (
    <div style={{ overflowX: "auto" }}>
      <table className="table small">
        <thead>
          <tr>
            <th scope="col">{t("table.date")}</th>
            <th scope="col">{t("table.buyer")}</th>
            <th scope="col">{t("table.provider")}</th>
            <th scope="col">{t("table.period")}</th>
            <th scope="col">{t("table.amount")}</th>
            <th scope="col">{t("table.status")}</th>
          </tr>
        </thead>
        <tbody>
          {orders.map((o) => (
            <tr key={o.id}>
              <td>{when(o.createdAt)}</td>
              <td>{o.buyerEmail}</td>
              <td>{o.provider}</td>
              <td>{t(`billing.period.${o.period}`)}</td>
              <td>{formatPrice(o.amount, o.currency, loc)}</td>
              <td><span className={`badge ${o.status === "paid" ? "ok" : o.status === "failed" ? "err" : ""}`} title={o.failureReason ?? undefined}>{t(`billing.order.status.${o.status}`)}</span>{o.failureReason && <div className="small mono muted">{o.failureReason}</div>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function OrdersCard() {
  const t = useT();
  const [status, setStatus] = useState("");
  const { items: orders, error, load, more } = usePaged<AdminOrder>(`/v1/admin/billing/orders${status ? `?status=${status}` : ""}`, "orders");
  return (
    <section className="card stack">
      <div className="row between">
        <h3><Icon name="ListOrdered" size={16} /> {t("admin.orders")}</h3>
        <div className="row">
          <select className="select" value={status} onChange={(e) => setStatus(e.target.value)} aria-label={t("admin.orders")}>
            <option value="">{t("admin.allStatuses")}</option>
            {(["pending", "paid", "failed", "cancelled"] as const).map((s) => <option key={s} value={s}>{t(`billing.order.status.${s}`)}</option>)}
          </select>
          <button className="btn ghost icon sm" onClick={load} aria-label={t("common.refresh")}><Icon name="RotateCcw" size={15} /></button>
        </div>
      </div>
      {error ? (
        <LoadError text={error} retry={load} />
      ) : !orders ? (
        <p className="muted small">{t("common.loading")}</p>
      ) : !orders.length ? (
        <p className="muted small">{t("admin.noOrders")}</p>
      ) : (
        <OrderTable orders={orders} />
      )}
      <MoreButton more={more} />
    </section>
  );
}

interface QueueEntry {
  template: { id: string; name: string; description: string; author: { name: string | null }; status: string; risk: { level: "low" | "medium" | "high"; score: number } };
  pendingReports: number;
  /** Reason → how many said so. */
  reasons: Record<string, number>;
  notes?: { reason: string; details: string; createdAt: string }[];
}

/** A link that is passed around cannot be reported in the app: the operator gets it by mail and pastes it here. */
function SharesCard() {
  const t = useT();
  const toast = useStore((s) => s.toast);
  const [link, setLink] = useState("");
  const [look, setLook] = useState<{ id: string; flow: Flow } | null>(null);
  const [busy, setBusy] = useState(false);
  const open = async () => {
    const id = /(?:^|\/s\/)([0-9A-Za-z]{10})\/?$/.exec(link.trim())?.[1];
    if (!id) return toast("error", t("admin.shares.bad"));
    setBusy(true);
    try {
      setLook({ id, flow: (await api<{ share: { flow: Flow } }>(`/v1/shares/${id}`)).share.flow });
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (id: string) => {
    setBusy(true);
    try {
      await api(`/v1/admin/shares/${id}`, { method: "DELETE" });
      setLook(null);
      setLink("");
      toast("success", t("admin.reports.done"));
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card stack-sm">
      <h3><Icon name="Link" size={16} /> {t("admin.shares")}</h3>
      <form className="row wrap" onSubmit={(e) => { e.preventDefault(); void open(); }}>
        <input className="input grow" required placeholder={t("admin.shares.link")} aria-label={t("admin.shares.link")} value={link} onChange={(e) => setLink(e.target.value)} />
        <button className="btn" disabled={busy}><Icon name="Search" size={15} /> {t("admin.lookup")}</button>
      </form>
      {look && (
        <Modal wide title={look.flow.name} icon="Link" onClose={() => setLook(null)} footer={<><button className="btn" onClick={() => setLook(null)}>{t("common.cancel")}</button><button className="btn danger" disabled={busy} onClick={() => void remove(look.id)}>{t("admin.reports.remove")}</button></>}>
          <p className="small muted">{t("admin.shares.body")}</p>
          <div className="stack-xs small">{explainFlow(look.flow).map((l, i) => <div key={i} style={{ paddingLeft: l.depth * 16 }}>{tp(l.phrase)}</div>)}</div>
        </Modal>
      )}
    </section>
  );
}

interface Overview {
  accounts: { total: number; verified: number; new7: number; new30: number; business: number; syncing: number; licensed: number };
  paid: { currency: Currency; orders: number; amount: number; amount30: number }[];
}

/** The deployment in numbers. The usage card below counts devices and visits, not accounts. */
function OverviewCard() {
  const t = useT();
  const loc = useLocale();
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    setError("");
    api<Overview>("/v1/admin/billing/overview").then(setData, (e) => setError(errorText(e)));
  }, []);
  useEffect(load, [load]);
  return (
    <section className="card stack-sm">
      <h3><Icon name="User" size={16} /> {t("admin.overview")}</h3>
      {error ? <LoadError text={error} retry={load} /> : !data?.accounts ? <p className="muted small">{t("common.loading")}</p> : (
        <>
          <dl className="grid cols-3 small" style={{ margin: 0 }}>
            {(["total", "new7", "new30", "verified", "syncing", "business", "licensed"] as const).map((k) => <div key={k}><dt className="muted">{t(`admin.overview.${k}`)}</dt><dd style={{ margin: 0 }}><b>{formatNumber(data.accounts[k])}</b></dd></div>)}
            {data.paid.map((p) => (
              <div key={p.currency}>
                <dt className="muted">{t("admin.overview.paid", { currency: p.currency })}</dt>
                <dd style={{ margin: 0 }}><b>{formatNumber(p.orders)} · {formatPrice(p.amount, p.currency, loc)}</b> <span className="muted">({t("admin.overview.paid30", { amount: formatPrice(p.amount30, p.currency, loc) })})</span></dd>
              </div>
            ))}
          </dl>
          {data.paid.length > 0 && <p className="hint">{t("admin.overview.note")}</p>}
        </>
      )}
    </section>
  );
}

/** Community templates people have reported, those the reports have taken down, and risky ones that wait to be published. */
function ReportsCard() {
  const t = useT();
  const toast = useStore((s) => s.toast);
  const [queue, setQueue] = useState<QueueEntry[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [look, setLook] = useState<{ name: string; flow: Flow } | null>(null);
  const load = useCallback(() => {
    setError("");
    api<{ queue: QueueEntry[] }>("/v1/admin/atlas/queue").then((r) => setQueue(r.queue), (e) => setError(errorText(e)));
  }, []);
  useEffect(load, [load]);
  const decide = async (e: QueueEntry, action: "approve" | "remove") => {
    if (action === "remove" && !(await confirmDialog({ title: t("admin.reports.removeTitle", { name: e.template.name }), body: t("admin.reports.removeBody"), tone: "danger", confirmLabel: t("admin.reports.remove") }))) return;
    setBusy(e.template.id);
    try {
      await api(`/v1/admin/atlas/templates/${e.template.id}/moderate`, { method: "POST", json: { action } });
      setQueue((q) => q && q.filter((x) => x.template.id !== e.template.id));
      toast("success", t("admin.reports.done"));
    } catch (err) {
      toast("error", errorText(err));
    } finally {
      setBusy("");
    }
  };
  const open = async (e: QueueEntry) => {
    try {
      const r = await api<{ template: { flow: Flow } }>(`/v1/atlas/templates/${e.template.id}`);
      setLook({ name: e.template.name, flow: r.template.flow });
    } catch (err) {
      toast("error", errorText(err));
    }
  };
  return (
    <section className="card stack-sm">
      <h3><Icon name="ShieldAlert" size={16} /> {t("admin.reports")}</h3>
      {error ? <LoadError text={error} retry={load} /> : !queue ? <p className="muted small">{t("common.loading")}</p> : !queue.length ? <p className="muted small">{t("admin.reports.none")}</p> : queue.map((e) => (
        <div key={e.template.id} className="row wrap between small" style={{ borderTop: "1px solid var(--af-border)", paddingTop: 8 }}>
          <div className="grow" style={{ minWidth: 0, flexBasis: 220 }}>
            <b>{e.template.name}</b> <span className="muted">{e.template.author.name} · {e.template.status}</span> <SafetyBadge level={e.template.risk.level} />
            {e.template.description && <div>{e.template.description}</div>}
            <div className="muted">{e.pendingReports ? t("admin.reports.count", { n: e.pendingReports }) : t("admin.reports.waiting")}{Object.entries(e.reasons).map(([r, n]) => ` · ${t(`atlas.report.${r}`)} ×${n}`)}</div>
            {!!e.notes?.length && <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>{e.notes.map((n, i) => <li key={i} style={{ overflowWrap: "anywhere" }}><span className="muted">{when(n.createdAt)} · {t(`atlas.report.${n.reason}`)}</span> {n.details}</li>)}</ul>}
          </div>
          <div className="row">
            <button className="btn sm ghost" onClick={() => void open(e)}>{t("editor.explain")}</button>
            <button className="btn sm" disabled={!!busy} onClick={() => void decide(e, "approve")}>{t(e.template.status === "published" ? "admin.reports.keep" : "atlas.publish")}</button>
            <button className="btn sm danger" disabled={!!busy} onClick={() => void decide(e, "remove")}>{t("admin.reports.remove")}</button>
          </div>
        </div>
      ))}
      {look && (
        <Modal wide title={look.name} icon="BookOpen" onClose={() => setLook(null)}>
          <div className="stack-xs small">{explainFlow(look.flow).map((l, i) => <div key={i} style={{ paddingLeft: l.depth * 16 }}>{tp(l.phrase)}</div>)}</div>
        </Modal>
      )}
    </section>
  );
}

/** What the entry says besides who, what and whom: "months: 3 · note: …". Ids are left out, nobody reads them. */
function auditDetails(details: Record<string, unknown>): string {
  const text = (v: unknown): string => (Array.isArray(v) ? v.map(text).join(", ") : typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) ? when(v) : String(v));
  return Object.entries(details)
    .filter(([k, v]) => v !== null && v !== "" && k !== "userId" && k !== "ids")
    .map(([k, v]) => `${k}: ${text(v)}`)
    .join(" · ");
}

function AuditCard() {
  const t = useT();
  const { items: entries, error, load, more } = usePaged<AuditEntry>("/v1/admin/billing/audit", "entries");
  return (
    <section className="card stack-sm">
      <h3><Icon name="ScrollText" size={16} /> {t("admin.audit")}</h3>
      {error ? (
        <LoadError text={error} retry={load} />
      ) : !entries ? (
        <p className="muted small">{t("common.loading")}</p>
      ) : (
        <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
          {entries.map((e) => (
            <li key={e.id}>
              <span className="muted">{when(e.createdAt)}</span> · {e.actorEmail} · <code>{e.action}</code>
              {e.target ? ` · ${e.target}` : ""}
              {auditDetails(e.details) && <div className="muted" style={{ overflowWrap: "anywhere" }}>{auditDetails(e.details)}</div>}
            </li>
          ))}
        </ul>
      )}
      <MoreButton more={more} />
    </section>
  );
}
