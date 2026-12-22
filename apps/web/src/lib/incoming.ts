/**
 * Links that arrive on a real path (from emails and server share links) rather than a hash route:
 * /verify-email#token=…, /reset-password#token=…, /s/<shareId>.
 *
 * Read synchronously, BEFORE the router mounts: to the hash router "#token=…" is an unknown route, so it
 * replaces it with "#/" on its first render. Reading the token later (after the lazy import of lib/links.ts)
 * found nothing, and email confirmation and password reset did nothing at all.
 * Tokens travel in the URL fragment so they never reach server logs; the address bar is cleared right away.
 */
export type IncomingLink = { kind: "verify"; token: string } | { kind: "reset"; token: string } | { kind: "share"; id: string };

export function takeIncomingLink(): IncomingLink | null {
  const m = /^(.*\/)(?:(verify-email|reset-password)|s\/([A-Za-z0-9_-]+))\/?$/.exec(location.pathname);
  if (!m) return null;
  const token = new URLSearchParams(location.hash.replace(/^#/, "")).get("token");
  const link: IncomingLink | null = m[3] ? { kind: "share", id: m[3] } : token ? { kind: m[2] === "verify-email" ? "verify" : "reset", token } : null;
  history.replaceState(null, "", `${m[1]}#${link && link.kind !== "share" ? "/settings" : "/"}`);
  return link;
}
