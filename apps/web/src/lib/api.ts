/**
 * Client for the AutoFlow API (Railway). Optional: the app is fully usable offline without an account.
 * Bearer session tokens are kept encrypted in the device vault.
 */
import { DEFAULT_API_URL, useStore } from "./store";
import { getLocale } from "../i18n";
import { enterAccount, leaveAccount } from "./account";
import { vault } from "./crypto";

export class ApiError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly body?: unknown) {
    super(message);
    this.name = "ApiError";
  }
}

const TOKEN = "session:token";

export async function getToken(): Promise<string | undefined> {
  return vault.get(TOKEN);
}

/** The API origin the session token was issued by: it is never sent to any other server. */
const TOKEN_ORIGIN = "session:origin";
const apiOrigin = () => useStore.getState().settings.apiUrl.replace(/\/+$/, "");

export async function setToken(token: string | null): Promise<void> {
  if (token) {
    await vault.set(TOKEN, token);
    await vault.set(TOKEN_ORIGIN, apiOrigin());
  } else {
    await vault.delete(TOKEN);
    await vault.delete(TOKEN_ORIGIN);
    await leaveAccount().catch(() => undefined);
  }
}

/** Whether the stored token is sent to the configured server (it was issued by another origin otherwise). */
async function tokenAttaches(): Promise<boolean> {
  // Sessions from before the origin was recorded keep working against the default server.
  const origin = (await vault.get(TOKEN_ORIGIN)) ?? DEFAULT_API_URL.replace(/\/+$/, "");
  return origin === apiOrigin();
}

/** The body as text; `onChunk` is called for every part that arrives. */
async function readText(res: Response, onChunk: () => void): Promise<string> {
  if (!res.body?.getReader) return res.text();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    onChunk();
    text += decoder.decode(value, { stream: true });
  }
}

export async function api<T>(path: string, { timeoutMs = 20_000, ...init }: Omit<RequestInit, "headers"> & { json?: unknown; auth?: boolean; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<T> {
  const base = apiOrigin();
  let sent: string | undefined;
  const headers: Record<string, string> = { Accept: "application/json", ...(init.headers ?? {}) };
  if (init.json !== undefined) headers["Content-Type"] = "application/json";
  if (init.auth !== false) {
    const token = await getToken();
    if (token && (await tokenAttaches())) headers.Authorization = `Bearer ${(sent = token)}`;
  }
  const ctrl = new AbortController();
  // A limit on silence, not on the whole answer: a full sync page (several MB) on a slow phone connection takes
  // longer than any sensible limit, and since the same page is asked for again, sync would never get past it.
  let timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ctrl.abort(), timeoutMs);
  };
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${base}${path}`, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body, signal: init.signal ?? ctrl.signal });
    // Inside the time limit and the "no connection" answer too: a connection can drop in the middle of the body.
    text = await readText(res, alive);
  } catch (e) {
    throw new ApiError(0, "network", (e as Error).name === "AbortError" ? "request timed out" : "network unavailable");
  } finally {
    clearTimeout(timer);
  }
  let body: unknown = undefined;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const err = (body as { error?: { code?: string; message?: string } })?.error;
    // This session is over (password reset, expired, account deleted): the pages must show the sign-in form again.
    // Only when the server refused the token itself, and no newer sign-in took its place meanwhile.
    if (res.status === 401 && err?.code === "unauthorized" && sent && (await getToken()) === sent) {
      await setToken(null);
      window.dispatchEvent(new Event(ACCOUNT_CHANGED));
    }
    throw new ApiError(res.status, err?.code ?? `http_${res.status}`, err?.message ?? (res.statusText || `HTTP ${res.status}`), body);
  }
  return body as T;
}

export interface User {
  id: string;
  email: string;
  emailVerified?: boolean;
  usageType?: "personal" | "business";
  /** Operator of this deployment: sees the Admin page. */
  isAdmin?: boolean;
  createdAt?: string;
  /** Shown as the author of one's community templates. */
  displayName?: string | null;
}

/** Window event: the account changed outside the page that shows it (email verified through a link, session ended). */
export const ACCOUNT_CHANGED = "af:account";

export const auth = {
  async signup(email: string, password: string): Promise<User> {
    const r = await api<{ session: { token: string }; user: User }>("/v1/auth/signup", { method: "POST", json: { email, password, locale: getLocale() }, auth: false });
    await setToken(r.session.token);
    await enterAccount(r.user);
    return r.user;
  },
  async login(email: string, password: string): Promise<User> {
    const r = await api<{ session: { token: string }; user: User }>("/v1/auth/login", { method: "POST", json: { email, password }, auth: false });
    await setToken(r.session.token);
    await enterAccount(r.user);
    return r.user;
  },
  async me(): Promise<User | null> {
    if (!(await getToken())) {
      const { sync } = useStore.getState().settings;
      if (sync.accountId || sync.enabled) await leaveAccount();
      return null;
    }
    try {
      const { user } = await api<{ user: User }>("/v1/me");
      // Signed in on another page by a version before 1.5.2: what is stored may be of either account.
      const known = useStore.getState().settings.sync.accountId;
      if (known && known !== user.id) await leaveAccount(true);
      await enterAccount(user);
      return user;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        // Only a rejected token means the session is over; a 401 from a server that never saw
        // the token (different origin) must not wipe the session it belongs to.
        if (await tokenAttaches()) await setToken(null);
        return null;
      }
      throw e;
    }
  },
  async logout(): Promise<void> {
    try {
      await api("/v1/auth/logout", { method: "POST" });
    } finally {
      await setToken(null);
    }
  },
  async update(patch: { usageType?: "personal" | "business"; displayName?: string | null }): Promise<User> {
    return (await api<{ user: User }>("/v1/me", { method: "PATCH", json: patch })).user;
  },
  async resendVerification(): Promise<void> {
    await api("/v1/auth/verify-email/resend", { method: "POST" });
  },
  async requestReset(email: string): Promise<void> {
    await api("/v1/auth/password/forgot", { method: "POST", json: { email }, auth: false });
  },
  /** Other devices are signed out; this one stays. */
  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    await api("/v1/auth/password/change", { method: "POST", json: { currentPassword, newPassword } });
  },
  async deleteAccount(password: string): Promise<void> {
    await api("/v1/me", { method: "DELETE", json: { password } });
    await leaveAccount(true);
    await setToken(null);
  },
  async exportData(): Promise<unknown> {
    return api("/v1/me/export");
  },
};
