/**
 * Handles links that arrive on a real path (from emails and server share links) rather than a
 * hash route: /verify-email#token=…, /reset-password#token=…, /s/<shareId>.
 * (/billing/return is rewritten synchronously in main.tsx, before the router mounts.)
 * Tokens travel in the URL fragment so they never reach server logs; we clear them right away.
 */
import { ApiError, api } from "./api";
import { promptDialog } from "./dialog";
import { useStore } from "./store";
import { t } from "../i18n";
import { errorText } from "./errorText";

export async function handleIncomingLink(): Promise<void> {
  const path = location.pathname;
  const base = path.replace(/\/(verify-email|reset-password|s\/[A-Za-z0-9_-]+)\/?$/, "/");
  const token = new URLSearchParams(location.hash.replace(/^#/, "")).get("token");
  const go = (hash: string) => history.replaceState(null, "", `${base}${hash}`);

  if (/\/verify-email\/?$/.test(path) && token) {
    go("#/settings");
    try {
      await api("/v1/auth/verify-email", { method: "POST", json: { token }, auth: false });
      useStore.getState().toast("success", t("links.verified"));
    } catch (e) {
      useStore.getState().toast("error", errorText(e));
    }
    return;
  }
  if (/\/reset-password\/?$/.test(path) && token) {
    go("#/settings");
    // The token stays valid until a reset succeeds, so a rejected password asks again instead of
    // sending the user back to their inbox.
    let error = "";
    for (;;) {
      const password = await promptDialog({ title: t("links.resetTitle"), body: error || t("account.passwordHint"), tone: error ? "danger" : undefined, input: { label: t("account.password"), type: "password" }, confirmLabel: t("common.save") });
      if (!password) return;
      if ([...password].length < 10) {
        error = t("err.passwordLength");
        continue;
      }
      try {
        await api("/v1/auth/password/reset", { method: "POST", json: { token, password }, auth: false });
        useStore.getState().toast("success", t("links.resetDone"));
        return;
      } catch (e) {
        if (e instanceof ApiError && e.code === "invalid_token") {
          useStore.getState().toast("error", errorText(e));
          return;
        }
        error = errorText(e);
      }
    }
  }
  const share = /\/s\/([A-Za-z0-9_-]+)\/?$/.exec(path);
  if (share) {
    try {
      const r = await api<{ share: { flow: unknown } }>(`/v1/shares/${share[1]}`, { auth: false });
      const { encodeShareCode, parseFlow } = await import("@autoflow/core");
      const parsed = parseFlow(r.share.flow);
      if (parsed.ok) return go(`#/import?code=${await encodeShareCode(parsed.flow)}`);
    } catch {
      /* fall through */
    }
    go("#/");
    useStore.getState().toast("error", t("import.invalid"));
  }
}
