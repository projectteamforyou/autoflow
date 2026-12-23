/**
 * What a link from an email or a server share link does (lib/incoming.ts reads it from the address bar).
 */
import { ACCOUNT_CHANGED, ApiError, api } from "./api";
import { promptDialog } from "./dialog";
import type { IncomingLink } from "./incoming";
import { useStore } from "./store";
import { t } from "../i18n";
import { errorText } from "./errorText";

export async function handleIncomingLink(link: IncomingLink): Promise<void> {
  if (link.kind === "verify") {
    try {
      await api("/v1/auth/verify-email", { method: "POST", json: { token: link.token }, auth: false });
      useStore.getState().toast("success", t("links.verified"));
      // Settings is on screen already and may have read the account just before this.
      window.dispatchEvent(new Event(ACCOUNT_CHANGED));
    } catch (e) {
      useStore.getState().toast("error", errorText(e));
    }
    return;
  }
  if (link.kind === "reset") {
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
        await api("/v1/auth/password/reset", { method: "POST", json: { token: link.token, password }, auth: false });
        useStore.getState().toast("success", t("links.resetDone"));
        // Every session ended with the old password, this device's too.
        window.dispatchEvent(new Event(ACCOUNT_CHANGED));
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
  try {
    const r = await api<{ share: { flow: unknown } }>(`/v1/shares/${link.id}`, { auth: false });
    const { encodeShareCode, parseFlow } = await import("@autoflow/core");
    const parsed = parseFlow(r.share.flow);
    // The router is already on screen: only a real hash change (not replaceState) reaches it.
    if (parsed.ok) return location.replace(`#/import?code=${await encodeShareCode(parsed.flow)}`);
    useStore.getState().toast("error", t("import.invalid"));
  } catch (e) {
    useStore.getState().toast("error", errorText(e));
  }
}
