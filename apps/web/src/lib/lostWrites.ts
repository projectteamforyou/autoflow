import { isWriteError } from "./db";
import { errorText } from "./errorText";
import { useStore } from "./store";

/**
 * Many buttons (favourite, duplicate, a settings switch) save without waiting for the result. When the disk is
 * full or the browser refuses, the change is only on screen: say so instead of losing it silently.
 */
export function reportLostWrites() {
  let last = 0;
  window.addEventListener("unhandledrejection", (e) => {
    if (!isWriteError(e.reason) || Date.now() - last < 3000) return;
    last = Date.now();
    useStore.getState().toast("error", errorText(e.reason));
  });
}
