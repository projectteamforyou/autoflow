/**
 * Sign in, create an account or ask for a reset link: the same form in Settings, on /business, on /admin and where a
 * payment page sends a signed-out buyer back to. Two of these had no way to a forgotten password.
 */
import { useState } from "react";
import { Field, Seg } from "./ui";
import { auth, type User } from "../lib/api";
import { errorText } from "../lib/errorText";
import { SITE_URL } from "../lib/site";
import { useStore } from "../lib/store";
import { useLocale, useT } from "../i18n";

export function SignInForm({ onSignedIn, className = "stack-sm" }: { onSignedIn: (u: User) => void; className?: string }) {
  const t = useT();
  const loc = useLocale();
  const toast = useStore((s) => s.toast);
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      onSignedIn(mode === "login" ? await auth.login(email, password) : await auth.signup(email, password));
    } catch (err) {
      toast("error", errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const forgot = async () => {
    if (!email) return toast("info", t("account.enterEmail"));
    setResetBusy(true);
    try {
      await auth.requestReset(email);
      toast("success", t("account.resetSent"));
    } catch (err) {
      toast("error", errorText(err));
    } finally {
      setResetBusy(false);
    }
  };
  const legal = (page: "terms" | "privacy") => <a href={`${SITE_URL}/${loc}/${page}/`} target="_blank" rel="noopener">{t(`settings.${page}`)}</a>;
  return (
    <form className={className} onSubmit={(e) => void submit(e)}>
      <Seg value={mode} onChange={setMode} options={[{ value: "login", label: t("account.login") }, { value: "signup", label: t("account.signup") }]} />
      <Field label={t("account.email")}><input className="input" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
      <Field label={t("account.password")} hint={mode === "signup" ? t("account.passwordHint") : undefined}><input className="input" type="password" autoComplete={mode === "login" ? "current-password" : "new-password"} required minLength={mode === "signup" ? 10 : 1} value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
      <div className="row wrap between">
        {mode === "login" ? (
          <button type="button" className="btn sm ghost" disabled={resetBusy} onClick={() => void forgot()}>{resetBusy ? t("common.loading") : t("account.forgot")}</button>
        ) : (
          <span className="hint">{t("account.consent")} {legal("terms")} · {legal("privacy")}</span>
        )}
        <button className="btn primary" disabled={busy}>{busy ? t("common.loading") : mode === "login" ? t("account.login") : t("account.signup")}</button>
      </div>
    </form>
  );
}
