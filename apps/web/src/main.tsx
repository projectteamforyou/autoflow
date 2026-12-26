import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { initialLocale, setLocale, t } from "./i18n";
import { useStore } from "./lib/store";
import { warnUnreadableFlows } from "./lib/actions";
import { shell } from "./platform";
import { takeIncomingLink } from "./lib/incoming";
import { reportLostWrites } from "./lib/lostWrites";
import { installExternalLinks } from "./lib/site";
import { IdentifyOverlay, identifyParams } from "./pages/IdentifyOverlay";
import "./styles/app.css";

/**
 * Payment providers return to /billing/return?… (PortOne mobile redirect: paymentId, code, message;
 * PayPal: provider, token, PayerID, cancelled). Move the query onto the hash route before the
 * router mounts; that page asks the server to verify — nothing here is trusted.
 */
function routeBillingReturn() {
  if (!/\/billing\/return\/?$/.test(location.pathname)) return;
  const from = new URLSearchParams(location.search);
  const q = new URLSearchParams();
  for (const k of ["provider", "paymentId", "code", "message", "token", "cancelled"]) {
    const v = from.get(k);
    if (v) q.set(k, v.slice(0, 300));
  }
  history.replaceState(null, "", `${location.pathname.replace(/billing\/return\/?$/, "")}#/billing/return?${q.toString()}`);
}

const SLOW_START_MS = 8_000;

async function boot() {
  // Monitor-number overlay windows (desktop Stage panel): render only the number, nothing else.
  const identify = identifyParams(location.hash);
  if (identify) {
    document.documentElement.classList.add("identify");
    createRoot(document.getElementById("root")!).render(<IdentifyOverlay {...identify} />);
    return;
  }
  reportLostWrites();
  routeBillingReturn();
  // Email links (verify / reset) and server share links arrive on real paths; the router would drop their token.
  const link = takeIncomingLink();
  // WebViews have been seen whose database never answers: the app waited on an empty screen for ever. Should the answer
  // come after all, the app starts and takes the place of the message.
  const slow = setTimeout(() => startProblem(t("app.storageSilent")), SLOW_START_MS);
  try {
    await Promise.all([setLocale(initialLocale(shell === "capacitor"), false), useStore.getState().init()]);
  } finally {
    clearTimeout(slow);
  }
  if (link) void import("./lib/links").then((m) => m.handleIncomingLink(link));
  void import("./lib/stats").then((m) => m.startPresence());
  void import("./lib/autoSync").then((m) => m.startAutoSync());
  installExternalLinks();
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
  // Stored flows that failed validation are kept but not loaded: say so once, with a way to export them.
  warnUnreadableFlows();
  // Android Back (MainActivity): an open dialog closes first, like Esc; otherwise the shell goes back a screen.
  if (shell === "capacitor") {
    const { closeOnBack } = await import("./lib/back");
    void import("./lib/pickPoint").then((m) => m.announceLatePicks());
    (window as Window & { __afBack?: () => boolean }).__afBack = closeOnBack;
  }
  // Windows app: offer a newer installer once per session (never in the browser; see lib/version.ts).
  if (shell === "tauri") void import("./lib/version").then((m) => m.checkDesktopUpdate());
  // Offline support for the browser build only (the native shells load from disk).
  if (shell === "browser" && "serviceWorker" in navigator && import.meta.env.PROD) {
    const { registerSW } = await import("virtual:pwa-register");
    const update = registerSW({
      onNeedRefresh() {
        useStore.getState().toast("info", t("app.updateReady"), { label: t("app.reload"), run: () => void update(true) });
      },
    });
  }
}

/** Says on the still empty page what went wrong, with a reload: that often helps (another tab, a storage hiccup in the WebView). */
function startProblem(error: string) {
  const box = document.createElement("div");
  box.setAttribute("role", "alert");
  box.style.cssText = "padding:24px;font-family:system-ui;color:#fff;display:grid;gap:12px;justify-items:start";
  const msg = document.createElement("p");
  msg.style.margin = "0";
  msg.textContent = t("app.startFailed", { error });
  const again = document.createElement("button");
  again.textContent = t("app.reload");
  again.style.cssText = "font:inherit;padding:8px 16px;border-radius:10px;border:0;background:#7C5CFF;color:#fff;cursor:pointer";
  again.onclick = () => location.reload();
  box.append(msg, again);
  document.getElementById("root")!.replaceChildren(box);
}

void boot().catch((e) => {
  console.error(e);
  startProblem(String((e as Error)?.message ?? e));
});
