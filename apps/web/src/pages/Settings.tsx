import { SITE_URL } from "../lib/site";
import { useCallback, useEffect, useState, useRef } from "react";
import { LOCALES, hotkeyToString, importFlow, type LocaleCode } from "@autoflow/core";
import { Shell } from "../components/Shell";
import { Icon } from "../components/Icon";
import { Field, Group, HotkeyInput, Seg, Switch, download, pickFile } from "../components/ui";
import { DEFAULT_API_URL, useStore } from "../lib/store";
import { ACCOUNT_CHANGED, ApiError, api, auth, type User } from "../lib/api";
import { deriveSyncKey, keyCheck } from "../lib/crypto";
import { SyncKeyError, hasSyncKey, runningSync, setSyncKey, syncNow } from "../lib/sync";
import { confirmDialog, promptDialog } from "../lib/dialog";
import { forgetKey, recallKey, rememberKey } from "../lib/account";
import { billingApi } from "../lib/billing";
import { SignInForm } from "../components/SignInForm";
import { SyncPassphrase } from "../components/SyncPassphrase";
import { downloadBackup, restoreBackupFile, toastRestored } from "../lib/actions";
import { SecretsCard } from "./SecretsCard";
import { GestureSettingsCard } from "./GestureSettingsCard";
import { isImeKey } from "../lib/ime";
import { formatNumber, formatRelative, getLocale, setLocale, useLocale, useT } from "../i18n";
import { usePublicStats } from "../lib/stats";
import { hasNativeBridge, invoke, platform, shell } from "../platform";
import { tryInvoke } from "../lib/native";
import { hasWindowPrefs, setWindowPrefs, useWindowPrefs } from "../lib/windowPrefs";
import type { WindowPrefs } from "@autoflow/core";
import { Link } from "react-router-dom";
import { BillingPolicy, BillingSection } from "./Billing";
import { EditionNote } from "../components/Edition";
import { errorText } from "../lib/errorText";
import { RECORD_KEY } from "../lib/triggers";
import { importProblemText, importWhere } from "../lib/importProblems";
import { NumberInput } from "../components/DraftInput";

export function SettingsPage() {
  const t = useT();
  const s = useStore((x) => x.settings);
  const recordFailure = useStore((x) => (x.settings.recordHotkey ? x.triggerFailures[RECORD_KEY] : undefined));
  const update = useStore((x) => x.updateSettings);
  const loc = useLocale();
  return (
    <Shell title={<h1>{t("nav.settings")}</h1>}>
      <div className="page" style={{ maxWidth: 860 }}>
        {/* Phones have no sidebar, so this is the way to the permissions page (and the Accessibility disclosure). */}
        {hasNativeBridge && (
          <Link to="/fleet" className="card hover row" style={{ textDecoration: "none", color: "inherit" }}>
            <Icon name="Lock" size={18} />
            <div className="grow" style={{ minWidth: 0 }}>
              <b>{t("fleet.permissions")}</b>
              <div className="small muted">{t("fleet.sub")}</div>
            </div>
            <Icon name="ChevronRight" size={16} />
          </Link>
        )}
        <section className="card stack">
          <h2 className="h3"><Icon name="Palette" size={16} /> {t("settings.appearance")}</h2>
          <Field label={t("settings.language")}>
            <select className="select" value={loc} onChange={(e) => void setLocale(e.target.value as LocaleCode).then((ok) => ok || useStore.getState().toast("error", t("err.network")))}>
              {LOCALES.map((l) => <option key={l.code} value={l.code}>{l.name} — {l.english}</option>)}
            </select>
          </Field>
          <Group label={t("settings.theme")}>
            <Seg value={s.theme} onChange={(theme) => void update({ theme })} options={[{ value: "system", label: t("settings.theme.system"), icon: "Monitor" }, { value: "dark", label: t("settings.theme.dark"), icon: "Moon" }, { value: "light", label: t("settings.theme.light"), icon: "Sun" }]} />
          </Group>
          <div className="row between"><span className="label">{t("settings.reduceMotion")}</span><Switch checked={s.reduceMotion} onChange={(v) => void update({ reduceMotion: v })} label={t("settings.reduceMotion")} /></div>
          <Group label={t("settings.defaultMode")}>
            <Seg value={s.defaultMode} onChange={(defaultMode) => void update({ defaultMode })} options={[{ value: "easy", label: t("mode.easy") }, { value: "pro", label: t("mode.pro") }]} />
          </Group>
        </section>

        <section className="card stack">
          <h2 className="h3"><Icon name="Shield" size={16} /> {t("settings.safety")}</h2>
          <Field label={t("settings.halt")} hint={t("settings.haltHint")}>
            <HotkeyInput
              value={s.haltHotkey}
              onChange={(h) => {
                if (!h) return;
                // A bare letter, Space or Enter would stop every flow that types it (and be taken from every app): require a modifier or an F-key.
                // Shift alone is ordinary typing (Shift+Q is a capital Q), so it does not count.
                if (!h.modifiers.some((m) => m !== "shift") && !/^F([1-9]|1[0-9]|2[0-4])$/i.test(h.key)) return useStore.getState().toast("error", t("settings.haltNeedsModifier"));
                void update({ haltHotkey: h });
              }}
            />
          </Field>
          {platform === "windows" && (
            <Field label={t("settings.recordKey")} hint={t("settings.recordKeyHint")} error={recordFailure}>
              <HotkeyInput
                allowClear
                value={s.recordHotkey}
                onChange={(h) => {
                  if (h && !h.modifiers.some((m) => m !== "shift") && !/^F([1-9]|1[0-9]|2[0-4])$/i.test(h.key)) return useStore.getState().toast("error", t("settings.haltNeedsModifier"));
                  if (h && hotkeyToString(h) === hotkeyToString(s.haltHotkey)) return useStore.getState().toast("error", t("settings.recordKeySame"));
                  void update({ recordHotkey: h });
                }}
              />
            </Field>
          )}
          <div className="grid cols-2">
            <Field label={t("editor.countdown")}>
              <div className="input-group"><NumberInput className="input" min={0} max={60} value={s.countdownMs / 1000} onChange={(v) => void update({ countdownMs: Math.round(v * 1000) })} /><span className="small muted">{t("duration.unit.s")}</span></div>
            </Field>
            <Field label={t("editor.maxDuration")}>
              <div className="input-group"><NumberInput className="input" min={1} max={10080} value={s.maxDurationMs / 60_000} onChange={(v) => void update({ maxDurationMs: Math.round(v * 60_000) })} /><span className="small muted">{t("common.minutes")}</span></div>
            </Field>
          </div>
          <Field label={t("settings.ledgerRetention")}>
            <div className="input-group"><NumberInput className="input" integer min={1} max={365} value={s.ledgerRetentionDays} onChange={(v) => void update({ ledgerRetentionDays: v })} style={{ maxWidth: 140 }} /><span className="small muted">{t("common.days")}</span></div>
          </Field>
          {hasNativeBridge && <AutostartRow />}
        </section>

        <GestureSettingsCard />

        <WindowSection />

        <SecretsCard />

        <AccountSection />

        <section className="card stack">
          <h2 className="h3"><Icon name="FileJson" size={16} /> {t("settings.data")}</h2>
          <p className="hint">{t("settings.dataHint")}</p>
          <div className="row wrap">
            {/* Same file as the Library "Backup" button: flows, Keyforge profiles and settings (never secrets, sync or account state). */}
            <button className="btn" onClick={() => downloadBackup()}><Icon name="Download" size={15} /> {t("settings.exportAll")}</button>
            <button className="btn" onClick={async () => {
              const file = await pickFile(".json,application/json");
              if (!file) return;
              try {
                const r = await restoreBackupFile(file);
                if (r) toastRestored(r);
                else {
                  // Not a backup: say what it is instead (a single flow belongs in the Library import).
                  const single = await importFlow(await file.text());
                  useStore.getState().toast("error", single.ok ? t("import.notBackup.flow", { where: importWhere() }) : t("import.notBackup.other", { reason: importProblemText(single.issues) }));
                }
              } catch (e) {
                useStore.getState().toast("error", errorText(e));
              }
            }}><Icon name="Upload" size={15} /> {t("settings.restore")}</button>
            <button className="btn danger" onClick={async () => {
              if (!(await confirmDialog({ title: t("settings.wipeTitle"), body: t("settings.wipeBody"), tone: "danger", confirmLabel: t("settings.wipe") }))) return;
              await useStore.getState().wipeLocalData();
              location.reload();
            }}><Icon name="Trash2" size={15} /> {t("settings.wipe")}</button>
          </div>
        </section>

        <section className="card stack">
          <h2 className="h3"><Icon name="Wrench" size={16} /> {t("settings.advanced")}</h2>
          <ApiUrlField />
        </section>

        <section className="card stack-sm">
          <h2 className="h3"><Icon name="Info" size={16} /> {t("settings.about")}</h2>
          <div className="small muted">AutoFlow {__APP_VERSION__} · {t("settings.madeBy")}</div>
          <EditionNote />
          <LiveStats />
          <BusinessInfo />
          <div className="row wrap small">
            <a href={`${SITE_URL}/${loc}/privacy/`} target="_blank" rel="noopener">{t("settings.privacy")}</a>
            <a href={`${SITE_URL}/${loc}/terms/`} target="_blank" rel="noopener">{t("settings.terms")}</a>
            <a href="mailto:projectteamforyou@gmail.com">projectteamforyou@gmail.com</a>
          </div>
        </section>
      </div>
    </Shell>
  );
}

/** Sync server address: edited as a draft and only stored once it parses as an http(s) URL. */
function ApiUrlField() {
  const t = useT();
  const apiUrl = useStore((x) => x.settings.apiUrl);
  const update = useStore((x) => x.updateSettings);
  const [draft, setDraft] = useState(apiUrl);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setDraft(apiUrl), [apiUrl]);
  const commit = () => {
    const v = draft.trim();
    try {
      const u = new URL(v);
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("scheme");
    } catch {
      setError(t("settings.apiUrlInvalid"));
      return;
    }
    setError(null);
    if (v !== apiUrl) void update({ apiUrl: v });
  };
  return (
    <Field label={t("settings.apiUrl")} hint={t("settings.apiUrlHint")} error={error}>
      <div className="input-group">
        <input
          className="input mono"
          value={draft}
          onChange={(e) => { setDraft(e.target.value); if (error) setError(null); }}
          onBlur={commit}
          onKeyDown={(e) => { if (isImeKey(e)) return; if (e.key === "Enter") { e.preventDefault(); commit(); } }}
          aria-invalid={!!error}
          spellCheck={false}
        />
        <button className="btn ghost" onClick={() => { setError(null); setDraft(DEFAULT_API_URL); void update({ apiUrl: DEFAULT_API_URL }); }}>{t("common.reset")}</button>
      </div>
    </Field>
  );
}

function LiveStats() {
  const t = useT();
  const s = usePublicStats();
  if (!s) return null;
  const f = (n: number) => formatNumber(n);
  return (
    <div className="row wrap" style={{ gap: 18, padding: "10px 0" }}>
      <span className="row small"><span className="pulse-dot" /><b>{f(s.visitsTotal)}</b> <span className="muted">{t("stats.visits")}</span></span>
      <span className="row small"><b>{f(Math.max(1, s.onlineNow))}</b> <span className="muted">{t("stats.online")}</span></span>
      <span className="row small"><b>{f(s.downloads.total)}</b> <span className="muted">{t("stats.downloads")}</span></span>
    </div>
  );
}

/** 전자상거래법상 사업자 정보 표시. */
function BusinessInfo() {
  const t = useT();
  const ko = useLocale() === "ko";
  const rows: [string, React.ReactNode][] = [
    [t("biz.company"), ko ? "프로젝트팀포유" : "ProjectTeamForYou (프로젝트팀포유)"],
    [t("biz.ceo"), ko ? "이유상" : "Yusang Lee (이유상)"],
    [t("biz.regNo"), "495-25-02209"],
    [t("biz.mailOrder"), "제2026-경북봉화-0037호"],
    [t("biz.address"), ko ? "경상북도 봉화군 상운면 예봉로 1166-68" : "1166-68 Yebong-ro, Sangun-myeon, Bonghwa-gun, Gyeongsangbuk-do, Republic of Korea"],
    [t("biz.phone"), <a href="tel:+827076207256">{ko ? "070-7620-7256" : "+82-70-7620-7256"}</a>],
    [t("biz.email"), <a href="mailto:projectteamforyou@gmail.com">projectteamforyou@gmail.com</a>],
    [t("biz.website"), <a href="https://projectteamforyou.com" target="_blank" rel="noopener">projectteamforyou.com</a>],
  ];
  return (
    <details className="small">
      <summary className="label" style={{ cursor: "pointer" }}>{t("biz.title")}</summary>
      <dl style={{ display: "grid", gridTemplateColumns: "max-content 1fr", gap: "4px 14px", margin: "8px 0 0" }}>
        {rows.map(([k, v]) => (
          <div key={k} style={{ display: "contents" }}>
            <dt className="muted">{k}</dt>
            <dd style={{ margin: 0 }}>{v}</dd>
          </div>
        ))}
      </dl>
      <p className="subtle" style={{ marginTop: 8 }}>{t("settings.copyright", { brand: "Projectteamforyou" })}</p>
    </details>
  );
}

/** Windows app: the close button, minimize to tray and always on top. */
function WindowSection() {
  const t = useT();
  const prefs = useWindowPrefs();
  if (!hasWindowPrefs || !prefs) return null;
  const set = (patch: Partial<WindowPrefs>) => void setWindowPrefs(patch).catch((e: unknown) => useStore.getState().toast("error", errorText(e)));
  return (
    <section className="card stack">
      <h2 className="h3"><Icon name="AppWindow" size={16} /> {t("settings.window")}</h2>
      <Group label={t("settings.closeAction")} hint={prefs.closeAction === "tray" ? t("settings.closeAction.trayHint") : t("settings.closeAction.quitHint")}>
        <Seg value={prefs.closeAction} onChange={(closeAction) => set({ closeAction })} options={[{ value: "tray", label: t("settings.closeAction.tray"), icon: "EyeOff" }, { value: "quit", label: t("settings.closeAction.quit"), icon: "X" }]} />
      </Group>
      <div className="row between"><span className="label">{t("settings.minimizeToTray")}</span><Switch checked={prefs.minimizeToTray} onChange={(v) => set({ minimizeToTray: v })} label={t("settings.minimizeToTray")} /></div>
      <div className="stack-xs">
        <div className="row between"><span className="label">{t("settings.restoreClipboard")}</span><Switch checked={prefs.restoreClipboard === true} onChange={(v) => set({ restoreClipboard: v })} label={t("settings.restoreClipboard")} /></div>
        <p className="hint">{t("settings.restoreClipboardHint")}</p>
      </div>
      <div className="row between"><span className="label">{t("settings.alwaysOnTop")}</span><Switch checked={prefs.alwaysOnTop} onChange={(v) => set({ alwaysOnTop: v })} label={t("settings.alwaysOnTop")} /></div>
    </section>
  );
}

function readAutostart(): boolean {
  try {
    return localStorage.getItem("af.autostart") === "1";
  } catch {
    return false;
  }
}

function writeAutostart(on: boolean): void {
  try {
    localStorage.setItem("af.autostart", on ? "1" : "0");
  } catch {
    /* private mode */
  }
}

function AutostartRow() {
  const t = useT();
  const [on, setOn] = useState(() => readAutostart());
  // The OS registration is the truth (Task Manager → Startup apps can turn it off; Android starts with it on).
  // Shells before 1.2.5 have no autostart_get: the remembered value stays.
  useEffect(() => {
    let live = true;
    void tryInvoke("autostart_get", {}).then((r) => {
      if (!live || !r.ok || typeof r.value !== "boolean") return;
      setOn(r.value);
      writeAutostart(r.value);
    });
    return () => { live = false; };
  }, []);
  // Android never opens the app by itself: there the switch is about flows with the "device starts" trigger.
  const label = t(shell === "capacitor" ? "settings.autostartAndroid" : "settings.autostart");
  return (
    <div className="row between">
      <span className="label">{label}</span>
      <Switch checked={on} onChange={async (v) => { try { await invoke("autostart_set", { enabled: v }); setOn(v); writeAutostart(v); } catch (e) { useStore.getState().toast("error", errorText(e)); } }} label={label} />
    </div>
  );
}

function ChangePassword({ email, onDone }: { email: string; onDone: () => void }) {
  const t = useT();
  const toast = useStore((s) => s.toast);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      await auth.changePassword(current, next);
      toast("success", t("account.passwordChanged"));
      onDone();
    } catch (e) {
      // The general text speaks of an email, which nobody typed here.
      toast("error", e instanceof ApiError && e.code === "invalid_credentials" ? t("account.currentWrong") : errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="stack-sm" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      {/* For password managers: which account this is about. */}
      <input type="email" autoComplete="username" value={email} readOnly hidden />
      <Field label={t("account.currentPassword")}><input className="input" type="password" autoComplete="current-password" required value={current} onChange={(e) => setCurrent(e.target.value)} /></Field>
      <Field label={t("account.newPassword")} hint={t("account.passwordHint")}><input className="input" type="password" autoComplete="new-password" required minLength={10} maxLength={256} value={next} onChange={(e) => setNext(e.target.value)} /></Field>
      <div className="row end"><button className="btn primary" disabled={busy}>{busy ? t("common.loading") : t("account.changePassword")}</button></div>
    </form>
  );
}

function AccountSection() {
  const t = useT();
  const sync = useStore((s) => s.settings.sync);
  const update = useStore((s) => s.updateSettings);
  const toast = useStore((s) => s.toast);
  const [user, setUser] = useState<User | null>(null);
  const [checking, setChecking] = useState(true);
  const [asking, setAsking] = useState(false);
  const [remembered, setRemembered] = useState(false);
  const [busy, setBusy] = useState(() => runningSync() !== null);
  // Came back to this page while a sync runs: the button waits for it.
  useEffect(() => {
    const done = () => setBusy(false);
    void runningSync()?.then(done, done);
  }, []);
  const signingOut = useRef(false);
  const [unlocked, setUnlocked] = useState(hasSyncKey());

  /** After every look at the account: a key this device remembers for it unlocks sync. */
  const readKey = useCallback(async () => {
    setRemembered(await recallKey().catch(() => false));
    setUnlocked(hasSyncKey());
  }, []);

  const [offline, setOffline] = useState(false);
  const [resendBusy, setResendBusy] = useState(false);
  const [changing, setChanging] = useState(false);
  const [online, setOnline] = useState(0);
  useEffect(() => {
    const again = () => setOnline((n) => n + 1);
    window.addEventListener("online", again);
    return () => window.removeEventListener("online", again);
  }, []);

  useEffect(() => {
    auth
      .me()
      .then((u) => {
        setUser(u);
        setOffline(false);
        void readKey();
      })
      .catch((e) => {
        // Offline, a 5xx or a rate limit is not "signed out" (that is a plain null): keep showing the account we know about.
        const s = useStore.getState().settings.sync;
        if (e instanceof ApiError && s.accountId && s.email) {
          setUser({ id: s.accountId, email: s.email });
          setOffline(true);
        } else setUser(null);
      })
      .finally(() => setChecking(false));
  }, [online, readKey]);
  useEffect(() => {
    const refresh = () => void auth.me().then((u) => { setUser(u); void readKey(); }).catch(() => undefined);
    window.addEventListener(ACCOUNT_CHANGED, refresh);
    return () => window.removeEventListener(ACCOUNT_CHANGED, refresh);
  }, [readKey]);

  const resendVerification = async () => {
    setResendBusy(true);
    try {
      await auth.resendVerification();
      toast("success", t("account.verifySent", { email: user?.email ?? "" }));
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setResendBusy(false);
    }
  };

  const unlock = async (pass: string, remember: boolean) => {
    if (!user) return;
    let key: CryptoKey, check: string;
    try {
      key = await deriveSyncKey(pass, user.id);
      check = await keyCheck(key);
    } catch (e) {
      // No Web Crypto (a page served over plain http on the network): say so instead of doing nothing.
      return toast("error", errorText(e));
    }
    // Whether it is the right one shows at the next sync, before anything is uploaded with it.
    const now = useStore.getState().settings.sync;
    await update({ sync: { ...now, enabled: true, accountId: user.id, email: user.email, keyCheck: check } });
    setSyncKey(key, { accountId: user.id, keyCheck: check });
    setUnlocked(true);
    setAsking(false);
    await setRemember(remember);
    if (remember) await doSync();
  };

  const setRemember = async (on: boolean) => {
    try {
      await (on ? rememberKey() : forgetKey());
      setRemembered(on);
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const deleteAccount = async () => {
    // What else goes with the account. Not being able to ask must not keep anyone from deleting it.
    const [license, mine] = await Promise.all([
      billingApi.status().then((s) => s.entitlement, () => undefined),
      api<{ templates: unknown[] }>("/v1/atlas/templates/mine").then((r) => r.templates.length, () => undefined),
    ]);
    const also = [
      license === undefined || mine === undefined ? t("account.deleteAlso") : "",
      license?.active ? t("account.deleteLicense", { date: new Intl.DateTimeFormat(getLocale(), { dateStyle: "long" }).format(new Date(license.validUntil)) }) : "",
      mine ? t("account.deleteTemplates", { n: mine }) : "",
    ];
    const pw = await promptDialog({ title: t("account.deleteTitle"), body: [t("account.deleteBody"), ...also].filter(Boolean).join("\n\n"), tone: "danger", input: { label: t("account.password"), type: "password" }, confirmLabel: t("account.delete") });
    if (!pw) return;
    try {
      await auth.deleteAccount(pw);
      setUser(null);
      setUnlocked(false);
      setRemembered(false);
      toast("success", t("account.deleted"));
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const doSync = async () => {
    setBusy(true);
    try {
      const r = await syncNow();
      toast("success", t("sync.done", { up: r.uploaded, down: r.downloaded, conflicts: r.conflicts }));
      if (r.newer) toast("warning", t("sync.newer", { n: r.newer }));
      for (const x of r.refused?.slice(0, 3) ?? []) toast("error", `${x.name}: ${errorText(x.error)}`);
    } catch (e) {
      // Signed out while it ran: that it stopped is what was asked for.
      if (signingOut.current || (!hasSyncKey() && !(e instanceof ApiError && e.status === 401))) return;
      if (e instanceof ApiError && e.code === "business_plan_required") toast("warning", t("billing.requiredBody"));
      else if (e instanceof SyncKeyError) {
        const again = await confirmDialog({ title: t("sync.wrongTitle"), body: t("sync.wrongBody"), tone: "danger", confirmLabel: t("sync.startOver"), cancelLabel: t("sync.otherPass") });
        if (again) {
          await update({ sync: { ...useStore.getState().settings.sync, startOver: useStore.getState().settings.sync.keyCheck } });
          return await doSync();
        }
        // Lock again and forget this passphrase's fingerprint, so the next try asks afresh (no "different passphrase?" warning about the wrong one).
        setSyncKey(null);
        setUnlocked(false);
        await setRemember(false);
        const s = useStore.getState().settings.sync;
        await update({ sync: { ...s, enabled: false, keyCheck: undefined } });
      } else toast("error", errorText(e));
    } finally {
      setBusy(false);
      setUnlocked(hasSyncKey());
    }
  };

  return (
    <>
    <section className="card stack">
      <h2 className="h3"><Icon name="Cloud" size={16} /> {t("account.title")}</h2>
      <p className="hint">{t("account.optional")}</p>
      {!checking && !user && <BillingPolicy />}
      {checking ? (
        <p className="muted small">{t("common.loading")}</p>
      ) : user ? (
        <>
          <div className="row">
            <div className="tile-icon" style={{ background: "var(--af-gradient)" }}><Icon name="User" /></div>
            <div className="grow"><b>{user.email}</b><div className="small muted">{offline ? t("account.offline") : t("account.signedIn")}</div></div>
            <button className="btn sm ghost" onClick={async () => {
              // Offline logout still clears the local session and UI.
              signingOut.current = true;
              try { await auth.logout(); } catch { /* token already dropped by auth.logout's finally */ }
              setUser(null); setUnlocked(false); setRemembered(false);
              signingOut.current = false;
            }}><Icon name="LogOut" size={14} /> {t("account.logout")}</button>
          </div>
          {!offline && user.emailVerified === false && (
            <div className="callout warn small">
              <Icon name="Mail" size={16} />
              <span className="grow">{t("account.unverified")}</span>
              <button className="btn sm" disabled={resendBusy} onClick={() => void resendVerification()}>{resendBusy ? t("common.loading") : t("account.resendVerify")}</button>
            </div>
          )}
          <div className="callout info small"><Icon name="Lock" size={16} /> {t("sync.e2e")}</div>
          <div className="row wrap">
            {!unlocked ? (
              <button className="btn primary" onClick={() => setAsking(true)}><Icon name="KeyRound" size={15} /> {sync.keyCheck ? t("sync.unlock") : t("sync.enable")}</button>
            ) : (
              <button className="btn primary" onClick={doSync} disabled={busy}><Icon name="Cloud" size={15} /> {busy ? t("common.loading") : t("sync.now")}</button>
            )}
            {sync.keyCheck && <span className="badge">{t("sync.fingerprint")}: <code>{sync.keyCheck}</code></span>}
            {sync.lastSyncAt && <span className="small muted">{t("sync.last", { when: formatRelative(sync.lastSyncAt) })}</span>}
          </div>
          {unlocked && (
            <div className="row between">
              <span><span className="label">{t("sync.remember")}</span><br /><small className="hint">{t("sync.rememberHint")}</small></span>
              <Switch checked={remembered} onChange={(on) => void setRemember(on)} label={t("sync.remember")} />
            </div>
          )}
          {asking && <SyncPassphrase first={!sync.keyCheck} remembered={remembered} onDone={(pass, remember) => void unlock(pass, remember)} onClose={() => setAsking(false)} />}
          <div className="row wrap">
            <button className="btn sm ghost" onClick={async () => {
              try { download(`autoflow-account-export-${Date.now().toString(36)}.json`, JSON.stringify(await auth.exportData(), null, 2)); } catch (e) { toast("error", errorText(e)); }
            }}><Icon name="Download" size={14} /> {t("account.export")}</button>
            <button className="btn sm ghost" aria-expanded={changing} onClick={() => setChanging(!changing)}><Icon name="KeyRound" size={14} /> {t("account.changePassword")}</button>
            <button className="btn sm ghost" style={{ color: "var(--af-danger)" }} onClick={() => void deleteAccount()}><Icon name="Trash2" size={14} /> {t("account.delete")}</button>
            {user.isAdmin && <Link className="btn sm ghost" to="/admin"><Icon name="Shield" size={14} /> {t("admin.open")}</Link>}
          </div>
          {changing && <ChangePassword email={user.email} onDone={() => setChanging(false)} />}
        </>
      ) : (
        <SignInForm
          onSignedIn={(u) => {
            setUser(u);
            void readKey();
            toast("success", t("account.welcome", { email: u.email }));
          }}
        />
      )}
    </section>
    {user && <BillingSection user={user} onUser={setUser} />}
    </>
  );
}
