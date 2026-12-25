/**
 * GDPR export, streamed. An account may hold 50 MB of sync data, 50 MB of templates and 128 MB of shared flows, so the
 * document is never built in memory: it is read from the database piece by piece, each piece only once the client has
 * taken the one before. The small lists are read up front, so that ordinary failures still answer with an error status.
 *
 * Once the 200 is on its way a failure can only be reported by breaking the connection off: the client sees a failed
 * download, never a shorter document that looks complete.
 */
import { listDevices } from "../db/devices.js";
import { getTemplate, listAuthorTemplates, listUserInstalls, listUserRatings, listUserReports } from "../db/atlas.js";
import { getEntitlement, listUserLicenseKeys, listUserOrders } from "../db/billing.js";
import { retryOnDrop } from "../db/client.js";
import { itemsPage, type SyncItem } from "../db/items.js";
import { getOwnerShares, listOwnerShareIds } from "../db/shares.js";
import { listSessions } from "../db/users.js";
import type { AppDeps, AuthContext } from "../deps.js";
import { errors } from "../errors.js";
import { toDetailDto } from "./atlas.js";
import { toPublicUser } from "./auth.js";
import { userLicenseDto } from "./billing.js";
import { toDeviceDto } from "./devices.js";
import { toItemDto } from "./sync.js";

const ITEMS_PER_PAGE = 100;
/** Ciphertext gathered per page; one more item (2 MB at most) may come on top. */
const PAGE_BYTES = 1024 * 1024;
/** Shared flows (256 KB at most) read at once. */
const SHARES_PER_PAGE = 4;
/** What is handed to the socket at once. Small, so that a slow line still shows progress within the idle limit. */
const CHUNK_BYTES = 64 * 1024;
/** Retry-After of a refused export: about as long as a large one takes. */
const BUSY_RETRY_MS = 30_000;

/** Accounts with an export under way in this process. */
const running = new Set<string>();

/** Takes a place, or answers 429: one export per account, a few per server. Give it back with the returned function. */
function takePlace(userId: string, max: number): () => void {
  if (running.has(userId) || running.size >= max) throw errors.rateLimited(BUSY_RETRY_MS);
  running.add(userId);
  let held = true;
  return () => {
    if (held) running.delete(userId);
    held = false;
  };
}

/** The elements of a JSON array, page by page. */
async function* elements(pages: AsyncIterable<unknown[]>): AsyncGenerator<string> {
  let first = true;
  for await (const page of pages) {
    if (!page.length) continue;
    yield (first ? "" : ",") + page.map((v) => JSON.stringify(v)).join(",");
    first = false;
  }
}

/** Everything small, then the document as text, in order. */
async function prepare(deps: AppDeps, auth: AuthContext): Promise<AsyncGenerator<string>> {
  const { sql } = deps;
  const uid = auth.user.id;
  const [sessions, devices, templates, ratings, reports, installs, shareIds, orders, entitlement, licenseKeys] = await Promise.all([
    listSessions(sql, uid, deps.now()),
    listDevices(sql, uid),
    listAuthorTemplates(sql, uid),
    listUserRatings(sql, uid),
    listUserReports(sql, uid),
    listUserInstalls(sql, uid),
    listOwnerShareIds(sql, uid),
    listUserOrders(sql, uid, 1000),
    getEntitlement(sql, uid, "business"),
    listUserLicenseKeys(sql, uid, 1000),
  ]);
  const head = {
    format: "autoflow.account-export",
    version: 1,
    exportedAt: deps.now().toISOString(),
    note: "Sync items are end-to-end encrypted; decrypt them with your AutoFlow app and sync passphrase.",
    user: toPublicUser(auth.user, deps.config.adminEmails),
    sessions: sessions.map((s) => ({
      id: s.id,
      deviceId: s.deviceId,
      userAgent: s.userAgent,
      createdAt: s.createdAt.toISOString(),
      lastUsedAt: s.lastUsedAt.toISOString(),
      expiresAt: s.expiresAt.toISOString(),
      current: s.id === auth.session.id,
    })),
    devices: devices.map((d) => toDeviceDto(d, auth.session.deviceId)),
  };
  const community = {
    ratings: ratings.map((r) => ({ ...r, updatedAt: r.updatedAt.toISOString() })),
    reports: reports.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
    installs: installs.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
  };
  const billing = {
    usageType: auth.user.usageType,
    entitlement: entitlement ? { plan: entitlement.plan, validUntil: entitlement.validUntil.toISOString() } : null,
    orders: orders.map((o) => ({
      id: o.id,
      provider: o.provider,
      plan: o.plan,
      period: o.period,
      amount: o.amount,
      currency: o.currency,
      status: o.status,
      createdAt: o.createdAt.toISOString(),
      paidAt: o.paidAt?.toISOString() ?? null,
    })),
    // Only the visible end of a key is stored, here as everywhere.
    licenseKeys: licenseKeys.map(userLicenseDto),
  };

  async function* itemPages() {
    let after: SyncItem | null = null;
    for (;;) {
      const from: SyncItem | null = after;
      const page: SyncItem[] = await retryOnDrop(() => itemsPage(sql, uid, from, ITEMS_PER_PAGE, PAGE_BYTES));
      if (!page.length) return;
      after = { ...page[page.length - 1]!, ciphertext: null };
      yield page.map((i) => toItemDto(i, true));
    }
  }
  async function* templatePages() {
    for (const { id } of templates) {
      const t = await retryOnDrop(() => getTemplate(sql, id));
      // Unpublished since the list was read.
      if (t) yield [toDetailDto(t)];
    }
  }
  async function* sharePages() {
    for (let i = 0; i < shareIds.length; i += SHARES_PER_PAGE) {
      const page = await retryOnDrop(() => getOwnerShares(sql, uid, shareIds.slice(i, i + SHARES_PER_PAGE)));
      yield page.map((s) => ({ id: s.id, flow: s.flow, contentHash: s.contentHash, views: s.views, createdAt: s.createdAt.toISOString(), expiresAt: s.expiresAt?.toISOString() ?? null }));
    }
  }

  return (async function* () {
    yield `${JSON.stringify(head).slice(0, -1)},"syncItems":[`;
    yield* elements(itemPages());
    yield `],"atlas":{"templates":[`;
    yield* elements(templatePages());
    yield `],${JSON.stringify(community).slice(1)},"shares":[`;
    yield* elements(sharePages());
    yield `],"billing":${JSON.stringify(billing)}}`;
  })();
}

/**
 * The export as a byte stream. The place it takes is given back when the document is complete, the client goes away
 * (`signal`, or the stream being cancelled), the database fails, or the client stops reading for too long.
 */
export async function exportData(deps: AppDeps, auth: AuthContext, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  const { maxConcurrent, idleMs, maxMs } = deps.config.limits.export;
  const release = takePlace(auth.user.id, maxConcurrent);
  let parts: AsyncGenerator<string>;
  try {
    parts = await prepare(deps, auth);
  } catch (err) {
    release();
    throw err;
  }

  const encoder = new TextEncoder();
  let pending = new Uint8Array(0);
  let over = false;
  let idle: NodeJS.Timeout | undefined;
  let total: NodeJS.Timeout | undefined;
  let controller!: ReadableStreamDefaultController<Uint8Array>;

  const finish = () => {
    if (over) return false;
    over = true;
    clearTimeout(idle);
    clearTimeout(total);
    signal.removeEventListener("abort", gone);
    pending = new Uint8Array(0);
    // Resolves once a query still running has ended; nothing further is read.
    void parts.return(undefined).catch(() => undefined);
    release();
    return true;
  };
  const breakOff = (reason: string, error?: unknown) => {
    if (!finish()) return;
    deps.logger.warn("account.export_broken_off", { userId: auth.user.id, reason, error: error instanceof Error ? error.message : undefined });
    controller.error(new Error("export broken off"));
  };
  const gone = () => {
    if (finish()) controller.close(); // nobody is left to tell
  };
  const watch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => breakOff("stalled"), idleMs);
    idle.unref();
  };

  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
      },
      async pull(c) {
        watch();
        try {
          while (!pending.length) {
            const next = await parts.next();
            if (over) return;
            if (next.done) {
              finish();
              c.close();
              return;
            }
            pending = encoder.encode(next.value);
          }
        } catch (err) {
          breakOff("failed", err);
          return;
        }
        c.enqueue(pending.subarray(0, CHUNK_BYTES));
        pending = pending.subarray(CHUNK_BYTES);
      },
      cancel() {
        finish();
      },
    },
    { highWaterMark: 0 },
  );
  watch();
  total = setTimeout(() => breakOff("too_long"), maxMs);
  total.unref();
  if (signal.aborted) gone();
  else signal.addEventListener("abort", gone);
  return stream;
}
