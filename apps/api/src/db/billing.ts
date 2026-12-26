/** Orders, entitlements, admin-managed settings and the admin audit log. */
import type { BillingPeriod, Currency, PaymentProvider, PlanId } from "@autoflow/core";
import type { Db } from "./client.js";

export type OrderStatus = "pending" | "paid" | "failed" | "cancelled";

export interface Order {
  id: string;
  userId: string | null;
  buyerEmail: string;
  provider: PaymentProvider;
  providerPaymentId: string | null;
  plan: PlanId;
  period: BillingPeriod;
  amount: number;
  currency: Currency;
  status: OrderStatus;
  failureReason: string | null;
  validUntil: Date | null;
  createdAt: Date;
  paidAt: Date | null;
}

interface OrderRow {
  id: string;
  user_id: string | null;
  buyer_email: string;
  provider: PaymentProvider;
  provider_payment_id: string | null;
  plan: PlanId;
  period: BillingPeriod;
  amount: number;
  currency: Currency;
  status: OrderStatus;
  failure_reason: string | null;
  valid_until: Date | null;
  created_at: Date;
  paid_at: Date | null;
}

/** Everything but `raw` (provider payloads stay in the database unless someone looks them up). */
const ORDER_COLS = ["id", "user_id", "buyer_email", "provider", "provider_payment_id", "plan", "period", "amount", "currency", "status", "failure_reason", "valid_until", "created_at", "paid_at"];

const mapOrder = (r: OrderRow): Order => ({
  id: r.id,
  userId: r.user_id,
  buyerEmail: r.buyer_email,
  provider: r.provider,
  providerPaymentId: r.provider_payment_id,
  plan: r.plan,
  period: r.period,
  amount: r.amount,
  currency: r.currency,
  status: r.status,
  failureReason: r.failure_reason,
  validUntil: r.valid_until,
  createdAt: r.created_at,
  paidAt: r.paid_at,
});

export async function insertOrder(
  db: Db,
  o: { userId: string; buyerEmail: string; provider: PaymentProvider; providerPaymentId: string | null; plan: PlanId; period: BillingPeriod; amount: number; currency: Currency },
): Promise<Order> {
  const rows = await db<OrderRow[]>`
    INSERT INTO orders (user_id, buyer_email, provider, provider_payment_id, plan, period, amount, currency)
    VALUES (${o.userId}, ${o.buyerEmail}, ${o.provider}, ${o.providerPaymentId}, ${o.plan}, ${o.period}, ${o.amount}, ${o.currency})
    RETURNING ${db(ORDER_COLS)}`;
  return mapOrder(rows[0]!);
}

export async function setProviderPaymentId(db: Db, orderId: string, providerPaymentId: string): Promise<void> {
  await db`UPDATE orders SET provider_payment_id = ${providerPaymentId} WHERE id = ${orderId} AND provider_payment_id IS NULL`;
}

export async function findOrderByPayment(db: Db, provider: PaymentProvider, providerPaymentId: string): Promise<Order | null> {
  const rows = await db<OrderRow[]>`SELECT ${db(ORDER_COLS)} FROM orders WHERE provider = ${provider} AND provider_payment_id = ${providerPaymentId}`;
  return rows[0] ? mapOrder(rows[0]) : null;
}

/**
 * Orders the provider may still settle: pending ones, and ones only *we* closed (the buyer gave up
 * in the app, or the 72 h expiry) while the PG window could still have been open. An order the
 * provider itself failed/cancelled, or that we refused for a mismatch, is final.
 */
export const REOPENABLE_REASONS = ["cancelled_by_user", "expired"] as const;
export function isReopenable(o: Pick<Order, "status" | "failureReason">): boolean {
  return o.status === "pending" || (o.status === "cancelled" && REOPENABLE_REASONS.includes(o.failureReason as (typeof REOPENABLE_REASONS)[number]));
}

/**
 * The provider reports the payment as completed, but applying it here failed. The order stays open and is retried on
 * every sweep, however old it is: it must end as a license or a refund, never as "expired" (see services/billing
 * `settlePaid`). Operators see it in the order list: status pending, failureReason `settle_failed`.
 */
export const SETTLE_FAILED = "settle_failed";

const reopenable = (db: Db) => db`(status = 'pending' OR (status = 'cancelled' AND failure_reason IN ${db(REOPENABLE_REASONS as unknown as string[])}))`;

/**
 * pending → paid, exactly once. Concurrent confirmations of the same payment serialize on the
 * row lock; only the first sees `status = 'pending'` and gets the order back.
 */
export async function markOrderPaid(db: Db, orderId: string, paidAt: Date, validUntil: Date | null, raw: unknown): Promise<Order | null> {
  const rows = await db<OrderRow[]>`
    UPDATE orders SET status = 'paid', paid_at = ${paidAt}, valid_until = ${validUntil}, failure_reason = NULL, raw = ${db.json(raw as never)}
    WHERE id = ${orderId} AND ${reopenable(db)}
    RETURNING ${db(ORDER_COLS)}`;
  return rows[0] ? mapOrder(rows[0]) : null;
}

export async function markOrderFailed(db: Db, orderId: string, status: "failed" | "cancelled", reason: string, raw: unknown): Promise<Order | null> {
  // The provider's payload names the buyer: of a deleted account it is kept only as part of a payment record.
  const payload = db`${raw === undefined ? null : db.json(raw as never)}::jsonb`;
  const forget = db`(user_id IS NULL AND NOT ${PAYMENT_RECORD_REASONS.includes(reason)}::boolean)`;
  const rows = await db<OrderRow[]>`
    UPDATE orders SET status = ${status}, failure_reason = ${reason.slice(0, 300)},
      raw = CASE WHEN ${forget} THEN NULL ELSE ${payload} END,
      buyer_email = CASE WHEN ${forget} THEN ${DELETED_USER} ELSE buyer_email END
    WHERE id = ${orderId} AND ${reopenable(db)}
    RETURNING ${db(ORDER_COLS)}`;
  return rows[0] ? mapOrder(rows[0]) : null;
}

/** Failure reasons that mean "money moved and our refund call did not go through" — retried by housekeeping. */
export const REFUND_PENDING_REASONS = ["amount_mismatch", "capture_amount_mismatch", "account_deleted"] as const;

/**
 * PayPal took the payment but is still clearing it (review, eCheck: up to some days). Such an order is waited for
 * much longer than one nobody paid, and the buyer cannot cancel it: the money is already on its way.
 */
export const CAPTURE_PENDING = "capture_pending";
/** Pending orders with money behind them: the buyer cannot cancel these. */
const PAYMENT_UNDER_WAY = [CAPTURE_PENDING, SETTLE_FAILED];

/**
 * Orders that were not paid in the end but did move money (or may have): refunded, waiting for a refund, clearing,
 * cancelled at the provider. Payment records like a paid order, so they are kept as they are when the account goes.
 */
const PAYMENT_RECORD_REASONS: string[] = [...REFUND_PENDING_REASONS, ...REFUND_PENDING_REASONS.map((r) => `${r}_refunded`), ...PAYMENT_UNDER_WAY, "provider_cancelled"];

/** Stands in for the address of a deleted account; with the start of its id where that is known. */
const DELETED_USER = "deleted-user";
export const deletedUserAlias = (userId: string) => `${DELETED_USER}:${userId.slice(0, 8)}`;

/**
 * Account deletion: orders nobody paid for are no payment records, so the address and the provider's payload go. The
 * rows stay, because a payment window still open at that moment may yet complete and is then refunded.
 */
export async function anonymiseUnpaidOrders(db: Db, userId: string): Promise<void> {
  await db`
    UPDATE orders SET buyer_email = ${deletedUserAlias(userId)}, raw = NULL
    WHERE user_id = ${userId} AND status <> 'paid' AND (failure_reason IS NULL OR failure_reason NOT IN ${db(PAYMENT_RECORD_REASONS)})`;
}

/** Orders whose refund still has to be retried (see REFUND_PENDING_REASONS), however old: the money is not ours. Oldest first. */
export async function listOrdersAwaitingRefund(db: Db, limit: number): Promise<Order[]> {
  const rows = await db<OrderRow[]>`
    SELECT ${db(ORDER_COLS)} FROM orders
    WHERE status = 'failed' AND failure_reason IN ${db(REFUND_PENDING_REASONS as unknown as string[])} AND provider_payment_id IS NOT NULL
    ORDER BY created_at ASC LIMIT ${limit}`;
  return rows.map(mapOrder);
}

/** Records that a retried refund went through (reason → `<reason>_refunded`), only if it is still pending. */
export async function markOrderRefunded(db: Db, orderId: string, reason: string): Promise<boolean> {
  const rows = await db`
    UPDATE orders SET failure_reason = ${`${reason}_refunded`.slice(0, 300)}
    WHERE id = ${orderId} AND status = 'failed' AND failure_reason = ${reason}
    RETURNING id`;
  return rows.length > 0;
}

/** The stored provider payload of an order (for a retried refund that needs e.g. the PayPal capture id). */
export async function getOrderRaw(db: Db, orderId: string): Promise<unknown> {
  const rows = await db<{ raw: unknown }[]>`SELECT raw FROM orders WHERE id = ${orderId}`;
  return rows[0]?.raw ?? null;
}

export async function markCapturePending(db: Db, orderId: string): Promise<void> {
  await db`UPDATE orders SET status = 'pending', failure_reason = ${CAPTURE_PENDING} WHERE id = ${orderId} AND ${reopenable(db)}`;
}

/** Paid at the provider, not applied here: open again, whatever we had closed it as (see SETTLE_FAILED). */
export async function markSettleFailed(db: Db, orderId: string): Promise<void> {
  await db`UPDATE orders SET status = 'pending', failure_reason = ${SETTLE_FAILED} WHERE id = ${orderId} AND ${reopenable(db)}`;
}

/** The buyer gives up on a pending order: pending → cancelled, only for the owner. */
export async function cancelPendingOrder(db: Db, orderId: string, userId: string): Promise<Order | null> {
  const rows = await db<OrderRow[]>`
    UPDATE orders SET status = 'cancelled', failure_reason = 'cancelled_by_user'
    WHERE id = ${orderId} AND user_id = ${userId} AND status = 'pending' AND (failure_reason IS NULL OR failure_reason NOT IN ${db(PAYMENT_UNDER_WAY)})
    RETURNING ${db(ORDER_COLS)}`;
  return rows[0] ? mapOrder(rows[0]) : null;
}

export async function countPendingOrders(db: Db, userId: string): Promise<number> {
  const rows = await db<{ n: number }[]>`SELECT count(*)::int AS n FROM orders WHERE user_id = ${userId} AND status = 'pending'`;
  return rows[0]?.n ?? 0;
}

/**
 * Pending orders the provider may have settled without the browser ever calling /confirm
 * (closed tab, lost connection). Oldest first so a stuck order is retried before fresh ones; those that keep failing to
 * settle come last, so that they cannot fill the batch, and have no age limit.
 */
export async function listPendingOrdersToReconcile(db: Db, createdAfter: Date, clearingAfter: Date, limit: number): Promise<Order[]> {
  // Orders the buyer cancelled in the app are included: the PG window may have completed after the click.
  const rows = await db<OrderRow[]>`
    SELECT ${db(ORDER_COLS)} FROM orders
    WHERE ${reopenable(db)} AND provider_payment_id IS NOT NULL
      AND (failure_reason = ${SETTLE_FAILED}
        OR created_at > (CASE WHEN failure_reason = ${CAPTURE_PENDING} THEN ${clearingAfter}::timestamptz ELSE ${createdAfter}::timestamptz END))
    ORDER BY failure_reason IS NOT DISTINCT FROM ${SETTLE_FAILED}, created_at ASC LIMIT ${limit}`;
  return rows.map(mapOrder);
}

/** Housekeeping: pending orders nobody paid for within the window → cancelled (a paid one never is). Returns the count. */
export async function expirePendingOrders(db: Db, createdBefore: Date, clearingBefore: Date): Promise<number> {
  const rows = await db`
    UPDATE orders SET status = 'cancelled', failure_reason = 'expired', buyer_email = CASE WHEN user_id IS NULL THEN ${DELETED_USER} ELSE buyer_email END
    WHERE status = 'pending' AND failure_reason IS DISTINCT FROM ${SETTLE_FAILED} AND created_at < (CASE WHEN failure_reason = ${CAPTURE_PENDING} THEN ${clearingBefore}::timestamptz ELSE ${createdBefore}::timestamptz END)
    RETURNING id`;
  return rows.length;
}

export async function getOrder(db: Db, orderId: string): Promise<Order | null> {
  const rows = await db<OrderRow[]>`SELECT ${db(ORDER_COLS)} FROM orders WHERE id = ${orderId}`;
  return rows[0] ? mapOrder(rows[0]) : null;
}

export async function listUserOrders(db: Db, userId: string, limit: number): Promise<Order[]> {
  const rows = await db<OrderRow[]>`SELECT ${db(ORDER_COLS)} FROM orders WHERE user_id = ${userId} ORDER BY created_at DESC LIMIT ${limit}`;
  return rows.map(mapOrder);
}

export async function listOrders(db: Db, opts: { limit: number; offset?: number; status?: OrderStatus }): Promise<Order[]> {
  const rows = opts.status
    ? await db<OrderRow[]>`SELECT ${db(ORDER_COLS)} FROM orders WHERE status = ${opts.status} ORDER BY created_at DESC, id LIMIT ${opts.limit} OFFSET ${opts.offset ?? 0}`
    : await db<OrderRow[]>`SELECT ${db(ORDER_COLS)} FROM orders ORDER BY created_at DESC, id LIMIT ${opts.limit} OFFSET ${opts.offset ?? 0}`;
  return rows.map(mapOrder);
}

export interface PaidTotal {
  currency: Currency;
  orders: number;
  amount: number;
  orders30: number;
  amount30: number;
}

/** Paid orders by currency: all of them, and those since `since`. */
export async function paidTotals(db: Db, since: Date): Promise<PaidTotal[]> {
  const rows = await db<{ currency: Currency; orders: number; amount: string; orders30: number; amount30: string }[]>`
    SELECT currency, count(*)::int AS orders, sum(amount)::bigint AS amount,
           count(*) FILTER (WHERE paid_at > ${since})::int AS orders30, COALESCE(sum(amount) FILTER (WHERE paid_at > ${since}), 0)::bigint AS amount30
    FROM orders WHERE status = 'paid' GROUP BY currency ORDER BY currency`;
  return rows.map((r) => ({ ...r, amount: Number(r.amount), amount30: Number(r.amount30) }));
}

export interface AccountTotals {
  total: number;
  verified: number;
  new7: number;
  new30: number;
  business: number;
  /** Accounts with something in Sync. */
  syncing: number;
  /** Business licenses that are valid now, bought or granted. */
  licensed: number;
}

export async function accountTotals(db: Db, now: Date): Promise<AccountTotals> {
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
  const [r] = await db<AccountTotals[]>`
    SELECT count(*)::int AS total, count(email_verified_at)::int AS verified,
           count(*) FILTER (WHERE created_at > ${ago(7)})::int AS new7, count(*) FILTER (WHERE created_at > ${ago(30)})::int AS new30,
           count(*) FILTER (WHERE usage_type = 'business')::int AS business,
           (SELECT count(DISTINCT user_id)::int FROM items WHERE NOT deleted) AS syncing,
           (SELECT count(*)::int FROM entitlements WHERE valid_until > ${now}) AS licensed
    FROM users`;
  return r!;
}

/* ------------------------------------------------------------- entitlements */

export interface Entitlement {
  userId: string;
  plan: PlanId;
  validUntil: Date;
  updatedAt: Date;
}

interface EntitlementRow {
  user_id: string;
  plan: PlanId;
  valid_until: Date;
  updated_at: Date;
}

const mapEntitlement = (r: EntitlementRow): Entitlement => ({ userId: r.user_id, plan: r.plan, validUntil: r.valid_until, updatedAt: r.updated_at });

export async function getEntitlement(db: Db, userId: string, plan: PlanId): Promise<Entitlement | null> {
  const rows = await db<EntitlementRow[]>`SELECT * FROM entitlements WHERE user_id = ${userId} AND plan = ${plan}`;
  return rows[0] ? mapEntitlement(rows[0]) : null;
}

export async function upsertEntitlement(db: Db, userId: string, plan: PlanId, validUntil: Date): Promise<Entitlement> {
  const rows = await db<EntitlementRow[]>`
    INSERT INTO entitlements (user_id, plan, valid_until) VALUES (${userId}, ${plan}, ${validUntil})
    ON CONFLICT (user_id, plan) DO UPDATE SET valid_until = EXCLUDED.valid_until, updated_at = now()
    RETURNING *`;
  return mapEntitlement(rows[0]!);
}

/* ------------------------------------------------------------------ settings */

export async function getSetting<T>(db: Db, key: string): Promise<T | null> {
  const rows = await db<{ value: T }[]>`SELECT value FROM app_settings WHERE key = ${key}`;
  return rows[0]?.value ?? null;
}

export async function putSetting(db: Db, key: string, value: unknown, updatedBy: string | null): Promise<void> {
  await db`
    INSERT INTO app_settings (key, value, updated_by) VALUES (${key}, ${db.json(value as never)}, ${updatedBy})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
}

/* --------------------------------------------------------------- audit log */

export interface AuditEntry {
  id: string;
  actorId: string | null;
  actorEmail: string;
  action: string;
  target: string | null;
  details: Record<string, unknown>;
  ip: string | null;
  createdAt: Date;
}

/** Who made an administrative change, and from where. */
export interface AuditActor {
  actorId: string;
  actorEmail: string;
  ip: string | null;
}

/** Pass the transaction of the change itself: an entry without its change, or a change without its entry, is worthless. */
export async function insertAudit(db: Db, e: AuditActor & { action: string; target: string | null; details: Record<string, unknown> }): Promise<void> {
  await db`
    INSERT INTO admin_audit_log (actor_id, actor_email, action, target, details, ip)
    VALUES (${e.actorId}, ${e.actorEmail}, ${e.action}, ${e.target}, ${db.json(e.details as never)}, ${e.ip})`;
}

export async function listAudit(db: Db, limit: number, offset = 0): Promise<AuditEntry[]> {
  const rows = await db<{ id: string; actor_id: string | null; actor_email: string; action: string; target: string | null; details: Record<string, unknown>; ip: string | null; created_at: Date }[]>`
    SELECT id::text, actor_id, actor_email, action, target, details, ip, created_at FROM admin_audit_log ORDER BY admin_audit_log.id DESC LIMIT ${limit} OFFSET ${offset}`;
  return rows.map((r) => ({ id: r.id, actorId: r.actor_id, actorEmail: r.actor_email, action: r.action, target: r.target, details: r.details, ip: r.ip, createdAt: r.created_at }));
}

/* -------------------------------------------------------------- license keys */

export type LicenseKeyStatus = "issued" | "redeemed" | "revoked";

export interface LicenseKey {
  id: string;
  keyHint: string;
  plan: PlanId;
  period: BillingPeriod;
  status: LicenseKeyStatus;
  orderId: string | null;
  issuedBy: string | null;
  redeemedBy: string | null;
  redeemedByEmail: string | null;
  redeemedAt: Date | null;
  validUntil: Date | null;
  revokedAt: Date | null;
  note: string | null;
  createdAt: Date;
}

interface LicenseKeyRow {
  id: string;
  key_hint: string;
  plan: PlanId;
  period: BillingPeriod;
  status: LicenseKeyStatus;
  order_id: string | null;
  issued_by: string | null;
  redeemed_by: string | null;
  redeemed_by_email?: string | null;
  redeemed_at: Date | null;
  valid_until: Date | null;
  revoked_at: Date | null;
  note: string | null;
  created_at: Date;
}

/** Never selects key_hash: it has no business leaving the database layer. */
const LICENSE_COLS = ["id", "key_hint", "plan", "period", "status", "order_id", "issued_by", "redeemed_by", "redeemed_at", "valid_until", "revoked_at", "note", "created_at"];

const mapLicenseKey = (r: LicenseKeyRow): LicenseKey => ({
  id: r.id,
  keyHint: r.key_hint,
  plan: r.plan,
  period: r.period,
  status: r.status,
  orderId: r.order_id,
  issuedBy: r.issued_by,
  redeemedBy: r.redeemed_by,
  redeemedByEmail: r.redeemed_by_email ?? null,
  redeemedAt: r.redeemed_at,
  validUntil: r.valid_until,
  revokedAt: r.revoked_at,
  note: r.note,
  createdAt: r.created_at,
});

export async function insertLicenseKey(
  db: Db,
  k: { keyHash: string; keyHint: string; period: BillingPeriod; orderId?: string | null; issuedBy?: string | null; note?: string | null; redeemedBy?: string | null; redeemedAt?: Date | null; validUntil?: Date | null },
): Promise<LicenseKey> {
  const status: LicenseKeyStatus = k.redeemedAt ? "redeemed" : "issued";
  const rows = await db<LicenseKeyRow[]>`
    INSERT INTO license_keys (key_hash, key_hint, plan, period, status, order_id, issued_by, note, redeemed_by, redeemed_at, valid_until)
    VALUES (${k.keyHash}, ${k.keyHint}, 'business', ${k.period}, ${status}, ${k.orderId ?? null}, ${k.issuedBy ?? null}, ${k.note ?? null}, ${k.redeemedBy ?? null}, ${k.redeemedAt ?? null}, ${k.validUntil ?? null})
    RETURNING ${db(LICENSE_COLS)}`;
  return mapLicenseKey(rows[0]!);
}

/**
 * issued → redeemed, exactly once: concurrent redemptions of the same key serialize on the row
 * and only the first still sees `status = 'issued'`.
 */
export async function claimLicenseKey(db: Db, keyHash: string, userId: string, at: Date): Promise<LicenseKey | null> {
  const rows = await db<LicenseKeyRow[]>`
    UPDATE license_keys SET status = 'redeemed', redeemed_by = ${userId}, redeemed_at = ${at}
    WHERE key_hash = ${keyHash} AND status = 'issued'
    RETURNING ${db(LICENSE_COLS)}`;
  return rows[0] ? mapLicenseKey(rows[0]) : null;
}

export async function setLicenseKeyValidUntil(db: Db, id: string, validUntil: Date): Promise<void> {
  await db`UPDATE license_keys SET valid_until = ${validUntil} WHERE id = ${id}`;
}

export async function findLicenseKeyByHash(db: Db, keyHash: string): Promise<LicenseKey | null> {
  const rows = await db<LicenseKeyRow[]>`SELECT ${db(LICENSE_COLS)} FROM license_keys WHERE key_hash = ${keyHash}`;
  return rows[0] ? mapLicenseKey(rows[0]) : null;
}

export async function listLicenseKeys(db: Db, opts: { limit: number; offset?: number; status?: LicenseKeyStatus }): Promise<LicenseKey[]> {
  const rows = opts.status
    ? await db<LicenseKeyRow[]>`
        SELECT k.id, k.key_hint, k.plan, k.period, k.status, k.order_id, k.issued_by, k.redeemed_by, k.redeemed_at, k.valid_until, k.revoked_at, k.note, k.created_at, u.email AS redeemed_by_email FROM license_keys k LEFT JOIN users u ON u.id = k.redeemed_by
        WHERE k.status = ${opts.status} ORDER BY k.created_at DESC, k.id LIMIT ${opts.limit} OFFSET ${opts.offset ?? 0}`
    : await db<LicenseKeyRow[]>`
        SELECT k.id, k.key_hint, k.plan, k.period, k.status, k.order_id, k.issued_by, k.redeemed_by, k.redeemed_at, k.valid_until, k.revoked_at, k.note, k.created_at, u.email AS redeemed_by_email FROM license_keys k LEFT JOIN users u ON u.id = k.redeemed_by
        ORDER BY k.created_at DESC, k.id LIMIT ${opts.limit} OFFSET ${opts.offset ?? 0}`;
  return rows.map(mapLicenseKey);
}

export async function listUserLicenseKeys(db: Db, userId: string, limit: number): Promise<LicenseKey[]> {
  const rows = await db<LicenseKeyRow[]>`SELECT ${db(LICENSE_COLS)} FROM license_keys WHERE redeemed_by = ${userId} ORDER BY redeemed_at DESC LIMIT ${limit}`;
  return rows.map(mapLicenseKey);
}

/** issued → revoked. Redeemed keys are history; take an entitlement away with the entitlement tool. */
export async function revokeLicenseKey(db: Db, id: string, at: Date): Promise<LicenseKey | null> {
  const rows = await db<LicenseKeyRow[]>`
    UPDATE license_keys SET status = 'revoked', revoked_at = ${at}
    WHERE id = ${id} AND status = 'issued'
    RETURNING ${db(LICENSE_COLS)}`;
  return rows[0] ? mapLicenseKey(rows[0]) : null;
}

export async function getLicenseKey(db: Db, id: string): Promise<LicenseKey | null> {
  const rows = await db<LicenseKeyRow[]>`SELECT ${db(LICENSE_COLS)} FROM license_keys WHERE id = ${id}`;
  return rows[0] ? mapLicenseKey(rows[0]) : null;
}

/**
 * Account deletion: takes the address out of what operators did and wrote (audit log, notes on license keys). The entries
 * themselves stay, under the start of the account id. Another address that merely contains this one is left alone.
 */
export async function forgetAddress(db: Db, u: { id: string; email: string; emailNormalized: string }): Promise<void> {
  const alias = deletedUserAlias(u.id);
  const either = [...new Set([u.email, u.emailNormalized])].map((e) => e.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")).join("|");
  const re = `(?<![A-Za-z0-9._%+-])(?:${either})(?![A-Za-z0-9-]|\\.[A-Za-z0-9])`;
  await db`
    UPDATE admin_audit_log SET
      actor_email = regexp_replace(actor_email, ${re}, ${alias}, 'gi'),
      target = regexp_replace(target, ${re}, ${alias}, 'gi'),
      details = CASE WHEN details->>'note' ~* ${re} THEN jsonb_set(details, '{note}', to_jsonb(regexp_replace(details->>'note', ${re}, ${alias}, 'gi'))) ELSE details END
    WHERE actor_email ~* ${re} OR target ~* ${re} OR details->>'note' ~* ${re}`;
  // The alias can be longer than the address; the column takes 300 characters.
  await db`UPDATE license_keys SET note = left(regexp_replace(note, ${re}, ${alias}, 'gi'), 300) WHERE note ~* ${re}`;
}

/** Operator actions stay on record; the IP address goes after 30 days, as the privacy policy says for security logs. */
export async function forgetAuditIps(db: Db, now: Date): Promise<number> {
  const r = await db`UPDATE admin_audit_log SET ip = NULL WHERE ip IS NOT NULL AND created_at < ${new Date(now.getTime() - 30 * 86_400_000)}`;
  return r.count;
}
