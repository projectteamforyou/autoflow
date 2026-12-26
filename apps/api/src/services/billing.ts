/**
 * Business plan billing for the Sync account.
 *
 * Flow (no webhooks, no stored cards):
 * 1. POST /v1/billing/checkout — the server prices the order from @autoflow/core (or the admin
 *    override) and records a pending order. PortOne: we mint the paymentId the browser SDK must use.
 *    PayPal: we create the PayPal order and hand back its approval link.
 * 2. The buyer pays (PortOne/KCP in an in-page iframe on PC or a same-tab redirect on mobile;
 *    PayPal by redirect) and lands on /app/billing/return.
 * 3. POST /v1/billing/confirm — the server asks the provider itself (PortOne GET /payments/{id},
 *    PayPal GET + capture) and only then settles: amount, currency, status and the pending order
 *    must all match. The client's own report is never trusted.
 *
 * Settling is idempotent: pending → paid happens once per order under a row lock, and the
 * entitlement is extended in the same transaction while the user's row is locked. A payment that arrived but cannot be
 * applied keeps its order open (`settle_failed`) until it can, or is refunded.
 *
 * License keys (design): a paid order extends the buyer's own entitlement, as before, and in the
 * same transaction issues one license key for that order, recorded as already redeemed by the
 * buyer. The plaintext goes back once, in the confirm response that settled the order, and serves
 * as the buyer's license number (proof of license) — it cannot be redeemed a second time, so one
 * payment never buys two licenses. Licenses for other accounts (e.g. a company licensing its
 * staff) are keys issued by an operator and redeemed once with POST /v1/billing/redeem.
 */
import {
  BILLING_CONTACT_EMAIL,
  BILLING_PERIODS,
  BUSINESS_FREE_UNTIL,
  BUSINESS_PLAN_REQUIRED_FROM,
  POLICY_TIME_ZONE,
  PROVIDER_CURRENCY,
  SYNC_LAUNCH_PRICE,
  addMonths,
  extendEntitlement,
  fromDecimalAmount,
  generateLicenseKey,
  licenseKeyHint,
  maskLicenseKey,
  normalizeLicenseKey,
  isBusinessGraceOver,
  planStatus,
  priceFor,
  requiresBusinessPlan,
  toDecimalAmount,
  type BillingPeriod,
  type PaymentProvider,
} from "@autoflow/core";
import { ApiError, errors } from "../errors.js";
import type { AppDeps, AuthContext } from "../deps.js";
import * as db from "../db/billing.js";
import type { AuditActor, LicenseKey, Order } from "../db/billing.js";
import { findUserByEmail, findUserById, lockUser, lockUserForChange, updateUsageType, type User } from "../db/users.js";
import type { Db, Tx } from "../db/client.js";
import { base62Id, sha256Hex } from "../lib/crypto.js";
import { loadBillingSettings, type BillingSettings } from "./billing-settings.js";
import { normalizeEmail } from "./auth.js";
import * as pay from "./payments.js";
import { purchaseMessage } from "../mail/templates.js";

const PLAN = "business" as const;

/** Open checkouts one account may have at once; abandoned ones expire (see `expirePendingOrders`). */
export const MAX_PENDING_ORDERS = 5;
/** How long a pending order is re-checked with the provider, and when it is given up on. */
const RECONCILE_WINDOW_MS = 48 * 3_600_000;
const PENDING_ORDER_TTL_MS = 72 * 3_600_000;
/** A PayPal payment under review or an eCheck can take weeks to clear; refunds that failed are retried as long. */
const CLEARING_WINDOW_MS = 30 * 24 * 3_600_000;
const RECONCILE_BATCH = 200;

/**
 * No entitlement ends later than this. A grant "for ever" (9999-12-31) used to be accepted, and adding a paid period to it
 * gave the year 10000, which PostgreSQL refuses: the payment could never be applied. Input beyond it is refused, and a
 * date computed from an older row is held to it.
 */
export const MAX_VALID_UNTIL = new Date("2100-01-01T00:00:00Z");
const clampValidUntil = (d: Date) => (d.getTime() < MAX_VALID_UNTIL.getTime() ? d : MAX_VALID_UNTIL);

export function orderDto(o: Order) {
  return {
    id: o.id,
    provider: o.provider,
    plan: o.plan,
    period: o.period,
    amount: o.amount,
    currency: o.currency,
    status: o.status,
    createdAt: o.createdAt.toISOString(),
    paidAt: o.paidAt?.toISOString() ?? null,
    validUntil: o.validUntil?.toISOString() ?? null,
    /** Lets the buyer re-check a pending order (e.g. after returning signed out); null once settled. */
    paymentId: o.status === "pending" ? o.providerPaymentId : null,
  };
}

export function adminOrderDto(o: Order) {
  return { ...orderDto(o), userId: o.userId, buyerEmail: o.buyerEmail, providerPaymentId: o.providerPaymentId, failureReason: o.failureReason };
}

const checkoutReady = (s: BillingSettings) => s.portone.ready || s.paypal.ready;

/* ------------------------------------------------------------- public config */

/** Everything a browser needs to render plans and start checkout — and nothing secret. */
export async function publicConfig(deps: AppDeps) {
  const s = await loadBillingSettings(deps);
  return {
    checkoutEnabled: checkoutReady(s),
    providers: {
      portone: s.portone.ready ? { enabled: true, storeId: s.portone.storeId, channelKey: s.portone.channelKey, currency: PROVIDER_CURRENCY.portone } : { enabled: false },
      paypal: s.paypal.ready ? { enabled: true, clientId: s.paypal.clientId, env: s.paypal.env, currency: PROVIDER_CURRENCY.paypal } : { enabled: false },
    },
    plans: { business: { periods: BILLING_PERIODS, prices: s.prices } },
    policy: {
      syncLaunchPrice: SYNC_LAUNCH_PRICE,
      personalUse: "free",
      businessFreeUntil: BUSINESS_FREE_UNTIL,
      businessPlanRequiredFrom: BUSINESS_PLAN_REQUIRED_FROM,
      timeZone: POLICY_TIME_ZONE,
    },
  };
}

/* ------------------------------------------------------------------- status */

export async function status(deps: AppDeps, auth: AuthContext) {
  const now = deps.now();
  const [ent, orders, s, keys] = await Promise.all([
    db.getEntitlement(deps.sql, auth.user.id, PLAN),
    db.listUserOrders(deps.sql, auth.user.id, 20),
    loadBillingSettings(deps),
    db.listUserLicenseKeys(deps.sql, auth.user.id, 20),
  ]);
  return {
    usageType: auth.user.usageType,
    status: planStatus({ usageType: auth.user.usageType, validUntil: ent?.validUntil }, now),
    entitlement: ent ? { plan: ent.plan, validUntil: ent.validUntil.toISOString(), active: ent.validUntil.getTime() > now.getTime() } : null,
    checkoutEnabled: checkoutReady(s),
    businessFreeUntil: BUSINESS_FREE_UNTIL,
    orders: orders.map(orderDto),
    licenseKeys: keys.map(userLicenseDto),
  };
}

/* ------------------------------------------------------------- license keys */

export function userLicenseDto(k: LicenseKey) {
  return { id: k.id, key: maskLicenseKey(k.keyHint), period: k.period, source: k.orderId ? "purchase" : "key", redeemedAt: k.redeemedAt?.toISOString() ?? null, validUntil: k.validUntil?.toISOString() ?? null };
}

export function adminLicenseDto(k: LicenseKey) {
  return {
    id: k.id,
    key: maskLicenseKey(k.keyHint),
    plan: k.plan,
    period: k.period,
    status: k.status,
    orderId: k.orderId,
    redeemedBy: k.redeemedBy,
    redeemedByEmail: k.redeemedByEmail,
    redeemedAt: k.redeemedAt?.toISOString() ?? null,
    validUntil: k.validUntil?.toISOString() ?? null,
    revokedAt: k.revokedAt?.toISOString() ?? null,
    note: k.note,
    createdAt: k.createdAt.toISOString(),
  };
}

type KeyFields = Omit<Parameters<typeof db.insertLicenseKey>[1], "keyHash" | "keyHint">;

/** A fresh key and its stored form (hash + hint). Retries the astronomically unlikely hash collision. */
async function issueKey(tx: Tx, fields: KeyFields): Promise<{ key: string; row: LicenseKey }> {
  for (let attempt = 0; ; attempt++) {
    const key = generateLicenseKey();
    try {
      // A savepoint: without one the unique violation would abort the enclosing transaction and the retry could never run.
      const row = await tx.savepoint((sp) => db.insertLicenseKey(sp, { ...fields, keyHash: sha256Hex(key), keyHint: licenseKeyHint(key) }));
      return { key, row };
    } catch (err) {
      const e = err as { code?: string; constraint_name?: string };
      if (attempt < 2 && e.code === "23505" && e.constraint_name === "license_keys_key_hash_key") continue;
      throw err;
    }
  }
}

/**
 * Redeem a key once: issued → redeemed under the key's row lock, then the user's Business
 * entitlement is extended by the key's period and their usage type becomes business.
 * Only a SHA-256 of the key ever reaches the database, so lookups leak nothing about other keys.
 */
export async function redeem(deps: AppDeps, auth: AuthContext, input: { key: string }) {
  const canonical = normalizeLicenseKey(input.key);
  // Format and checksum fail fast without touching the database.
  // Same answer as an unknown key: a typo and a key that was never issued are indistinguishable to the user.
  if (!canonical) throw new ApiError(404, "invalid_license_key", "This license key is not valid. Check it for typos.");
  const keyHash = sha256Hex(canonical);
  const applied = await deps.sql.begin(async (tx) => {
    await lockUser(tx, auth.user.id);
    const now = deps.now();
    const claimed = await db.claimLicenseKey(tx, keyHash, auth.user.id, now);
    if (!claimed) {
      const existing = await db.findLicenseKeyByHash(tx, keyHash);
      if (!existing) throw new ApiError(404, "invalid_license_key", "This license key does not exist. Check it for typos.");
      if (existing.status === "revoked") throw new ApiError(410, "license_key_revoked", "This license key has been revoked.");
      throw new ApiError(409, "license_key_used", "This license key has already been used.");
    }
    const validUntil = clampValidUntil(extendEntitlement((await db.getEntitlement(tx, auth.user.id, PLAN))?.validUntil, now, claimed.period));
    await db.upsertEntitlement(tx, auth.user.id, PLAN, validUntil);
    await db.setLicenseKeyValidUntil(tx, claimed.id, validUntil);
    if (auth.user.usageType !== "business") await updateUsageType(tx, auth.user.id, "business");
    return { id: claimed.id, period: claimed.period, validUntil };
  });
  deps.logger.info("billing.license_redeemed", { userId: auth.user.id, keyId: applied.id, period: applied.period, validUntil: applied.validUntil.toISOString() });
  const fresh: AuthContext = { ...auth, user: { ...auth.user, usageType: "business" } };
  return { redeemed: { id: applied.id, period: applied.period, validUntil: applied.validUntil.toISOString() }, billing: await status(deps, fresh) };
}

/** Operator-issued keys for other accounts; the plaintext is in this response only. */
export async function adminIssueKeys(deps: AppDeps, actor: AuthContext, input: { period: BillingPeriod; count: number; note?: string }) {
  return deps.sql.begin(async (tx) => {
    const out: { key: string; license: ReturnType<typeof adminLicenseDto> }[] = [];
    for (let i = 0; i < input.count; i++) {
      const { key, row } = await issueKey(tx, { period: input.period, issuedBy: actor.user.id, note: input.note ?? null });
      out.push({ key, license: adminLicenseDto(row) });
    }
    return out;
  });
}

/** issued → revoked. A redeemed key stays as history (revoke the entitlement instead). */
export async function adminRevokeKey(deps: AppDeps, id: string) {
  const revoked = await db.revokeLicenseKey(deps.sql, id, deps.now());
  if (revoked) return adminLicenseDto(revoked);
  const existing = await db.getLicenseKey(deps.sql, id);
  if (!existing) throw errors.notFound("License key");
  throw errors.conflict(existing.status === "revoked" ? "This key is already revoked" : "A redeemed key cannot be revoked; revoke the entitlement instead");
}

/* ----------------------------------------------------------------- the gate */

/**
 * Called before every Sync write. Refuses with 402 `business_plan_required` only for business use,
 * after the free period, without a valid entitlement — and only while checkout is actually
 * available, so nobody is blocked from a plan they could not buy. Reads, export and deletion
 * never call this.
 */
export async function assertSyncWriteAllowed(deps: AppDeps, auth: AuthContext): Promise<void> {
  const now = deps.now();
  if (auth.user.usageType !== "business" || !isBusinessGraceOver(now)) return;
  const ent = await db.getEntitlement(deps.sql, auth.user.id, PLAN);
  if (!requiresBusinessPlan({ usageType: "business", validUntil: ent?.validUntil }, now)) return;
  if (!checkoutReady(await loadBillingSettings(deps))) return;
  throw new ApiError(402, "business_plan_required", "Business use of Sync needs a Business plan. Your synced data stays readable, exportable and deletable.", {
    plan: PLAN,
    businessFreeUntil: BUSINESS_FREE_UNTIL,
    expiredAt: ent?.validUntil.toISOString() ?? null,
  });
}

/* ----------------------------------------------------------------- checkout */

/** PayPal returns the buyer to a URL we pass along, so it must be one of our own app origins. */
export function validateReturnUrl(deps: AppDeps, raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw errors.badRequest("returnUrl is not a URL");
  }
  const local = u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
  if ((u.protocol !== "https:" && !local) || u.username || u.password || !deps.config.appOrigins.includes(u.origin) || !/\/billing\/return\/?$/.test(u.pathname))
    throw errors.badRequest("returnUrl must be the app's /billing/return page");
  u.search = "";
  u.hash = "";
  return u;
}

function billingDisabled(provider: PaymentProvider): ApiError {
  return new ApiError(503, "billing_disabled", `Checkout with ${provider} is not available right now`, { provider });
}

const orderName = (period: BillingPeriod) => `AutoFlow Business (${period === "month" ? "1 month" : "12 months"})`;

export async function checkout(deps: AppDeps, auth: AuthContext, input: { provider: PaymentProvider; period: BillingPeriod; returnUrl?: string }) {
  // A personal account may start a checkout: it becomes "business" only once the payment settles (see `settle`),
  // so a buyer who closes the payment window keeps the plan they had instead of a Business account with no license.
  const s = await loadBillingSettings(deps);
  // Keeps one account from piling up checkouts that never finish (they expire after 72 h, or cancel them). Counted
  // and inserted under the account's lock: ten clicks at once all counted zero.
  const open = (o: Parameters<typeof db.insertOrder>[1]) =>
    deps.sql.begin(async (tx) => {
      await lockUser(tx, auth.user.id);
      if ((await db.countPendingOrders(tx, auth.user.id)) >= MAX_PENDING_ORDERS)
        throw new ApiError(409, "too_many_pending_orders", "Finish or cancel your pending orders before starting another checkout", { max: MAX_PENDING_ORDERS });
      return db.insertOrder(tx, o);
    });
  const currency = PROVIDER_CURRENCY[input.provider];
  const amount = priceFor(input.period, currency, s.prices);
  const base = { userId: auth.user.id, buyerEmail: auth.user.email, provider: input.provider, plan: PLAN, period: input.period, amount, currency };

  if (input.provider === "portone") {
    if (!s.portone.ready) throw billingDisabled("portone");
    // The paymentId is ours: confirmation only accepts payments that match a pending order we created.
    const paymentId = `af-${base62Id(24)}`;
    const order = await open({ ...base, providerPaymentId: paymentId });
    deps.logger.info("billing.checkout", { userId: auth.user.id, orderId: order.id, provider: "portone", period: input.period });
    return {
      order: orderDto(order),
      portone: {
        storeId: s.portone.storeId,
        channelKey: s.portone.channelKey,
        paymentId,
        orderName: orderName(input.period),
        totalAmount: amount,
        currency: "CURRENCY_KRW",
        payMethod: "CARD",
        customer: { email: auth.user.email },
      },
    };
  }

  if (!s.paypal.ready) throw billingDisabled("paypal");
  if (!input.returnUrl) throw errors.badRequest("returnUrl is required for PayPal");
  const ret = validateReturnUrl(deps, input.returnUrl);
  const order = await open({ ...base, providerPaymentId: null });
  const creds = { env: s.paypal.env, clientId: s.paypal.clientId, clientSecret: s.paypal.clientSecret! };
  let created: { id: string; approveUrl: string };
  try {
    created = await pay.paypalCreateOrder(deps, creds, {
      orderId: order.id,
      value: toDecimalAmount(amount, currency),
      currency,
      description: orderName(input.period),
      returnUrl: `${ret.href}?provider=paypal`,
      cancelUrl: `${ret.href}?provider=paypal&cancelled=1`,
    });
  } catch (err) {
    await db.markOrderFailed(deps.sql, order.id, "failed", "paypal_create_failed", undefined);
    throw err;
  }
  await db.setProviderPaymentId(deps.sql, order.id, created.id);
  deps.logger.info("billing.checkout", { userId: auth.user.id, orderId: order.id, provider: "paypal", period: input.period });
  return { order: orderDto({ ...order, providerPaymentId: created.id }), paypal: { orderId: created.id, approveUrl: created.approveUrl } };
}

/** The buyer abandons a pending order. Someone else's order looks exactly like a missing one. */
export async function cancelOrder(deps: AppDeps, auth: AuthContext, orderId: string) {
  const cancelled = await db.cancelPendingOrder(deps.sql, orderId, auth.user.id);
  if (cancelled) {
    deps.logger.info("billing.cancelled", { orderId, userId: auth.user.id, provider: cancelled.provider });
    return orderDto(cancelled);
  }
  const existing = await db.getOrder(deps.sql, orderId);
  if (!existing || existing.userId !== auth.user.id) throw errors.notFound("Order");
  throw errors.conflict(`This order can no longer be cancelled (it is ${existing.status})`, { status: existing.status });
}

/* -------------------------------------------------------------- confirmation */

export interface Settled {
  order: Order;
  applied: boolean;
  /** Plaintext license key — only in the one call that settled the order. */
  licenseKey: string | null;
}

/** pending → paid, extend the entitlement and issue the order's license key, exactly once (see file comment). */
async function settle(deps: AppDeps, order: Order & { userId: string }, raw: unknown): Promise<Settled> {
  return deps.sql.begin(async (tx) => {
    // Deleted since the order was read: do not keep the money. The next look at the order finds no account and refunds it.
    if (!(await lockUser(tx, order.userId))) throw errors.notFound("Account");
    const now = deps.now();
    const validUntil = clampValidUntil(extendEntitlement((await db.getEntitlement(tx, order.userId, order.plan))?.validUntil, now, order.period));
    const paid = await db.markOrderPaid(tx, order.id, now, validUntil, raw);
    if (!paid) return { order: (await db.getOrder(tx, order.id))!, applied: false, licenseKey: null };
    await db.upsertEntitlement(tx, order.userId, order.plan, validUntil);
    // Paying for Business means the account is used for work (checkout no longer flips it beforehand).
    await updateUsageType(tx, order.userId, "business");
    // The buyer's license number for this order — already applied to their own account.
    const licenseKey = (await issueKey(tx, { period: order.period, orderId: order.id, redeemedBy: order.userId, redeemedAt: now, validUntil })).key;
    deps.logger.info("billing.paid", { orderId: order.id, userId: order.userId, provider: order.provider, validUntil: validUntil.toISOString() });
    return { order: paid, applied: true, licenseKey };
  });
}

/** The provider has the money and we could not apply it. To the buyer it is a payment still being processed, which is true. */
class SettleFailedError extends ApiError {
  constructor() {
    super(409, "payment_not_completed", "The payment arrived but could not be applied yet. It is tried again automatically.", { providerStatus: "PAID", contact: BILLING_CONTACT_EMAIL });
  }
}

/**
 * `settle` for a payment the provider reports as completed. Whatever goes wrong, the order is never written off: it is
 * marked `settle_failed`, which keeps it open and retried without an age limit, and shows it to operators in the order list.
 */
async function settlePaid(deps: AppDeps, order: Order & { userId: string }, raw: unknown): Promise<Settled> {
  let settled: Settled;
  try {
    settled = await settle(deps, order, raw);
  } catch (err) {
    deps.logger.error("billing.settle_failed", { orderId: order.id, provider: order.provider, error: err instanceof Error ? err.message : String(err) });
    // With the database gone this fails too; the order is then still as it was, and the next sweep starts over.
    await db.markSettleFailed(deps.sql, order.id).catch((e: unknown) => deps.logger.error("billing.settle_failed_unmarked", { orderId: order.id, error: e instanceof Error ? e.message : String(e) }));
    throw new SettleFailedError();
  }
  await mailPurchase(deps, settled);
  return settled;
}

/**
 * The buyer's record of the purchase, with the license number they may never have seen (the tab was closed and the
 * hourly sweep settled the order). Sent only by the call that settled the order, so never twice; the money and the
 * license are committed by then, and nothing that goes wrong here may look like a failed payment.
 */
async function mailPurchase(deps: AppDeps, { order, applied, licenseKey }: Settled): Promise<void> {
  if (!applied || !licenseKey || !order.userId || !order.validUntil) return;
  try {
    const user = await findUserById(deps.sql, order.userId);
    if (user) await deps.mailer.send(purchaseMessage(user.email, { orderId: order.id, period: order.period, amount: order.amount, currency: order.currency, validUntil: order.validUntil, licenseKey }, user.locale));
  } catch (err) {
    deps.logger.error("billing.purchase_mail_failed", { orderId: order.id, error: err instanceof Error ? err.message : String(err) });
  }
}

const hasAccount = (order: Order): order is Order & { userId: string } => order.userId !== null;

function notCompleted(status: string | undefined): ApiError {
  return new ApiError(409, "payment_not_completed", "The payment has not been completed yet", { providerStatus: status ?? null });
}

async function reject(deps: AppDeps, order: Order, kind: "failed" | "cancelled", reason: string, raw: unknown, code: "payment_failed" | "payment_mismatch"): Promise<never> {
  await db.markOrderFailed(deps.sql, order.id, kind, reason, raw);
  deps.logger[reason === "provider_expired" ? "info" : "warn"]("billing.rejected", { orderId: order.id, provider: order.provider, reason });
  // A mismatch means money may have moved: tell the buyer whom to write to.
  const details = code === "payment_mismatch" ? { reason, contact: BILLING_CONTACT_EMAIL } : { reason };
  throw new ApiError(code === "payment_mismatch" ? 409 : 402, code, code === "payment_mismatch" ? "The payment does not match the order" : "The payment failed or was cancelled", details);
}

async function confirmPortone(deps: AppDeps, s: BillingSettings, order: Order): Promise<Settled> {
  // A provider switched off after checkout must still be verifiable, so only the secret matters here.
  if (!s.portone.apiSecret) throw billingDisabled("portone");
  const paymentId = order.providerPaymentId!;
  const p = await pay.portoneGetPayment(deps, s.portone.apiSecret, paymentId);
  if (!p) throw notCompleted(undefined);
  switch (p.status) {
    case "PAID": {
      const currencyOk = p.currency === "KRW" || p.currency === "CURRENCY_KRW";
      const matches = currencyOk && p.amount?.total === order.amount && (p.id === undefined || p.id === paymentId) && (!p.storeId || !s.portone.storeId || p.storeId === s.portone.storeId) &&
        // Paid through the channel we configured — a test channel on the same store must not grant a license.
        (!p.channel?.key || !s.portone.channelKey || p.channel.key === s.portone.channelKey);
      if (!matches) {
        // Money moved but not for what we sold: refund it rather than keep it.
        const refunded = await pay.portoneCancel(deps, s.portone.apiSecret, paymentId, "Amount or currency did not match the order");
        return reject(deps, order, "failed", refunded ? "amount_mismatch_refunded" : "amount_mismatch", p, "payment_mismatch");
      }
      if (!hasAccount(order)) {
        // The account was deleted before the payment went through: there is nobody to give the license to.
        const refunded = await pay.portoneCancel(deps, s.portone.apiSecret, paymentId, "The account was deleted before the payment completed");
        return reject(deps, order, "failed", refunded ? "account_deleted_refunded" : "account_deleted", p, "payment_failed");
      }
      return settlePaid(deps, order, p);
    }
    case "FAILED":
      return reject(deps, order, "failed", "provider_failed", p, "payment_failed");
    case "CANCELLED":
    case "PARTIAL_CANCELLED":
      return reject(deps, order, "cancelled", "provider_cancelled", p, "payment_failed");
    default:
      throw notCompleted(p.status);
  }
}

/** Capture issues the buyer can still recover from on the same PayPal approval. */
const PAYPAL_RETRYABLE_ISSUES = new Set(["INSTRUMENT_DECLINED", "PAYER_ACTION_REQUIRED", "TRANSACTION_REFUSED"]);

/** The completed capture id inside a stored PayPal order payload (for a retried refund). */
function paypalCaptureIdFrom(raw: unknown): string | null {
  const ord = raw as pay.PaypalOrder | null;
  const cap = ord?.purchase_units?.[0]?.payments?.captures?.find((c) => c.status === "COMPLETED") ?? ord?.purchase_units?.[0]?.payments?.captures?.[0];
  return cap?.id ?? null;
}

function paypalAmountOk(order: Order, amount: pay.PaypalAmount | undefined): boolean {
  return amount?.currency_code === order.currency && typeof amount.value === "string" && fromDecimalAmount(amount.value, order.currency) === order.amount;
}

async function confirmPaypal(deps: AppDeps, s: BillingSettings, order: Order): Promise<Settled> {
  if (!s.paypal.clientId || !s.paypal.clientSecret) throw billingDisabled("paypal");
  const creds = { env: s.paypal.env, clientId: s.paypal.clientId, clientSecret: s.paypal.clientSecret };
  const id = order.providerPaymentId!;
  let ord = await pay.paypalGetOrder(deps, creds, id);
  // PayPal deletes an order the buyer never approved after a few hours. No money moved: it is an
  // abandoned checkout, not a failed payment. One we know was paid stays open for an operator to look at.
  if (!ord && order.failureReason === db.SETTLE_FAILED) throw notCompleted(undefined);
  if (!ord) return reject(deps, order, "cancelled", "provider_expired", null, "payment_failed");
  const unit = ord.purchase_units?.[0];
  // Check what the buyer approved before taking any money.
  if (!unit || unit.custom_id !== order.id || !paypalAmountOk(order, unit.amount)) return reject(deps, order, "failed", "amount_mismatch", ord, "payment_mismatch");
  if (ord.status === "VOIDED") return reject(deps, order, "cancelled", "provider_voided", ord, "payment_failed");
  if (ord.status === "APPROVED") {
    // Money only moves on our capture: an order we already closed (buyer cancelled, expired) is never captured.
    if (order.status !== "pending") throw notCompleted(ord.status);
    // Nobody left to give the license to: do not take the money in the first place.
    if (!order.userId) return reject(deps, order, "cancelled", "account_deleted_before_capture", ord, "payment_failed");
    const cap = await pay.paypalCaptureOrder(deps, creds, id, `capture-${order.id}`);
    if (cap.order) ord = cap.order;
    else if (cap.issue === "ORDER_ALREADY_CAPTURED") ord = (await pay.paypalGetOrder(deps, creds, id)) ?? ord;
    // The buyer may still pick another funding source on the same approval (INSTRUMENT_DECLINED, PAYER_ACTION_REQUIRED):
    // the order stays pending, the client is told, and reconciliation does not count it as rejected.
    else if (cap.issue && PAYPAL_RETRYABLE_ISSUES.has(cap.issue)) throw new ApiError(402, "payment_declined", "PayPal declined the payment", { reason: cap.issue });
    else return reject(deps, order, "failed", cap.issue ? `paypal_${cap.issue.toLowerCase()}` : `paypal_status_${cap.status}`, ord, "payment_failed");
  }
  if (ord.status !== "COMPLETED") throw notCompleted(ord.status);
  const capture = ord.purchase_units?.[0]?.payments?.captures?.find((c) => c.status === "COMPLETED");
  if (!capture) {
    const waiting = ord.purchase_units?.[0]?.payments?.captures?.[0]?.status;
    // Given back by hand at PayPal (an operator who saw `settle_failed`): there is nothing left to apply.
    if (waiting === "REFUNDED") return reject(deps, order, "cancelled", "provider_cancelled", ord, "payment_failed");
    if (waiting === "PENDING") await db.markCapturePending(deps.sql, order.id);
    if (waiting === "DECLINED" || waiting === "FAILED") return reject(deps, order, "failed", `paypal_capture_${waiting.toLowerCase()}`, ord, "payment_failed");
    throw notCompleted(waiting ?? ord.status);
  }
  if (!paypalAmountOk(order, capture.amount)) {
    deps.logger.error("billing.paypal_capture_mismatch", { orderId: order.id, captureId: capture.id });
    // Money moved but not for what we sold: refund it rather than keep it (same as PortOne).
    const refunded = capture.id ? await pay.paypalRefundCapture(deps, creds, capture.id, `refund-${order.id}`) : false;
    return reject(deps, order, "failed", refunded ? "capture_amount_mismatch_refunded" : "capture_amount_mismatch", ord, "payment_mismatch");
  }
  if (!hasAccount(order)) {
    const refunded = capture.id ? await pay.paypalRefundCapture(deps, creds, capture.id, `refund-${order.id}`) : false;
    return reject(deps, order, "failed", refunded ? "account_deleted_refunded" : "account_deleted", ord, "payment_failed");
  }
  return settlePaid(deps, order, ord);
}

export async function confirm(deps: AppDeps, auth: AuthContext, input: { provider: PaymentProvider; paymentId: string }) {
  const order = await db.findOrderByPayment(deps.sql, input.provider, input.paymentId);
  // Someone else's (or an unknown) payment looks exactly like a missing one.
  if (!order || order.userId !== auth.user.id) throw errors.notFound("Order");
  let result = order;
  let licenseKey: string | null = null;
  if (db.isReopenable(order)) {
    // Also for an order the buyer cancelled in the app or that expired: the PG window may have completed
    // after the click, and money that moved is honoured (or refunded on a mismatch), never kept silently.
    const s = await loadBillingSettings(deps);
    try {
      const settled = input.provider === "portone" ? await confirmPortone(deps, s, order) : await confirmPaypal(deps, s, order);
      result = settled.order;
      licenseKey = settled.licenseKey;
    } catch (err) {
      // A cancelled order the provider has not settled keeps answering as before.
      if (order.status === "cancelled" && err instanceof ApiError && err.code === "payment_not_completed" && !(err instanceof SettleFailedError)) {
        throw new ApiError(402, "payment_failed", "The payment failed or was cancelled", { reason: order.failureReason });
      }
      throw err;
    }
  } else if (order.status !== "paid") {
    throw new ApiError(402, "payment_failed", "The payment failed or was cancelled", { reason: order.failureReason });
  }
  // Shown once: a repeated confirmation of an already-paid order returns licenseKey: null.
  // The payment made the account a business one: read again, or the page still says "Personal, free" after paying.
  const user = (await findUserById(deps.sql, auth.user.id)) ?? auth.user;
  return { order: orderDto(result), licenseKey, billing: await status(deps, { ...auth, user }) };
}

/* ------------------------------------------------------------- housekeeping */

/**
 * Settles pending orders the buyer paid for but never confirmed (closed the tab, lost the
 * connection before POST /confirm). Re-runs the exact confirm path, so every check — amount,
 * currency, store, channel — and the once-only settle under the row lock apply unchanged; a
 * browser confirming the same order at the same time simply finds it paid. The license key
 * issued here is never shown (the buyer sees it masked in their status, as after any purchase).
 * One order's failure never stops the sweep; "not completed yet" is the normal outcome.
 */
export interface ReconcileResult {
  checked: number;
  settled: number;
  rejected: number;
  failed: number;
  /** Refunds that had failed earlier (mismatch) and went through on this sweep / are still outstanding. */
  refunded: number;
  refundPending: number;
}

let reconcileInFlight: Promise<ReconcileResult> | null = null;

export async function reconcilePendingOrders(deps: AppDeps): Promise<ReconcileResult> {
  // A sweep can outlast the hourly interval (200 orders × 20 s provider timeout): never run two at once,
  // or a refund/cancel could be sent to the provider twice.
  if (reconcileInFlight) return reconcileInFlight;
  reconcileInFlight = reconcileOnce(deps).finally(() => {
    reconcileInFlight = null;
  });
  return reconcileInFlight;
}

async function reconcileOnce(deps: AppDeps): Promise<ReconcileResult> {
  const now = deps.now();
  const since = new Date(now.getTime() - RECONCILE_WINDOW_MS);
  const clearingSince = new Date(now.getTime() - CLEARING_WINDOW_MS);
  const orders = await db.listPendingOrdersToReconcile(deps.sql, since, clearingSince, RECONCILE_BATCH);
  const refunds = await db.listOrdersAwaitingRefund(deps.sql, RECONCILE_BATCH);
  const out: ReconcileResult = { checked: 0, settled: 0, rejected: 0, failed: 0, refunded: 0, refundPending: 0 };
  if (!orders.length && !refunds.length) return out;
  const s = await loadBillingSettings(deps);
  for (const order of refunds) {
    // The mismatch was detected but the refund call failed (provider outage): try again until it goes through.
    out.refundPending++;
    try {
      let ok = false;
      if (order.provider === "portone" && s.portone.apiSecret) ok = await pay.portoneCancel(deps, s.portone.apiSecret, order.providerPaymentId!, order.failureReason === "account_deleted" ? "The account was deleted before the payment completed" : "Amount or currency did not match the order");
      else if (order.provider === "paypal" && s.paypal.clientId && s.paypal.clientSecret) {
        const captureId = paypalCaptureIdFrom(await db.getOrderRaw(deps.sql, order.id));
        if (captureId) ok = await pay.paypalRefundCapture(deps, { env: s.paypal.env, clientId: s.paypal.clientId, clientSecret: s.paypal.clientSecret }, captureId, `refund-${order.id}`);
      }
      if (ok && (await db.markOrderRefunded(deps.sql, order.id, order.failureReason!))) {
        out.refunded++;
        out.refundPending--;
        deps.logger.info("billing.refund_retried", { orderId: order.id, provider: order.provider });
      } else deps.logger.warn("billing.refund_pending", { orderId: order.id, provider: order.provider, contact: BILLING_CONTACT_EMAIL });
    } catch (err) {
      deps.logger.warn("billing.refund_retry_failed", { orderId: order.id, provider: order.provider, error: err instanceof Error ? err.message : String(err) });
    }
  }
  for (const order of orders) {
    out.checked++;
    try {
      const settled = order.provider === "portone" ? await confirmPortone(deps, s, order) : await confirmPaypal(deps, s, order);
      if (settled.applied) out.settled++;
      deps.logger.info("billing.reconciled", { orderId: order.id, provider: order.provider, applied: settled.applied });
    } catch (err) {
      if (err instanceof SettleFailedError) {
        out.failed++; // logged where it happened
        continue;
      }
      if (err instanceof ApiError && err.code === "payment_not_completed") continue;
      if (err instanceof ApiError && err.code === "billing_disabled") {
        // The provider's secret was removed after checkout; nothing to verify against until it is back.
        deps.logger.debug("billing.reconcile_skipped", { orderId: order.id, provider: order.provider });
        continue;
      }
      if (err instanceof ApiError && err.code === "payment_declined") continue; // still open: the buyer can retry
      if (err instanceof ApiError && (err.code === "payment_failed" || err.code === "payment_mismatch")) {
        // `reject` already marked the order and logged why.
        out.rejected++;
        continue;
      }
      out.failed++;
      deps.logger.warn("billing.reconcile_failed", { orderId: order.id, provider: order.provider, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

/**
 * Pending orders older than 72 h (never paid, or paid outside the reconcile window and never confirmed) → cancelled.
 * Not those the provider reported as paid and we failed to settle.
 */
export async function expirePendingOrders(deps: AppDeps): Promise<number> {
  const expired = await db.expirePendingOrders(deps.sql, new Date(deps.now().getTime() - PENDING_ORDER_TTL_MS), new Date(deps.now().getTime() - CLEARING_WINDOW_MS));
  if (expired) deps.logger.info("billing.orders_expired", { expired });
  return expired;
}

/* -------------------------------------------------------------------- admin */

export async function findUserForAdmin(deps: AppDeps, email: string): Promise<User> {
  const user = await findUserByEmail(deps.sql, normalizeEmail(email));
  if (!user) throw errors.notFound("Account");
  return user;
}

export async function adminLookup(deps: AppDeps, email: string) {
  const user = await findUserForAdmin(deps, email);
  const [ent, orders] = await Promise.all([db.getEntitlement(deps.sql, user.id, PLAN), db.listUserOrders(deps.sql, user.id, 20)]);
  return {
    user: { id: user.id, email: user.email, usageType: user.usageType, emailVerified: user.emailVerifiedAt !== null },
    status: planStatus({ usageType: user.usageType, validUntil: ent?.validUntil }, deps.now()),
    entitlement: ent ? { plan: ent.plan, validUntil: ent.validUntil.toISOString() } : null,
    orders: orders.map(adminOrderDto),
  };
}

/** The deployment in numbers. `paid` is what was charged, by currency; refunds are made at the provider and are not known here. */
export async function adminOverview(deps: AppDeps) {
  const now = deps.now();
  const [accounts, paid] = await Promise.all([db.accountTotals(deps.sql, now), db.paidTotals(deps.sql, new Date(now.getTime() - 30 * 86_400_000))]);
  return { accounts, paid };
}

/** Grant (extend by months, or set an end date) or revoke a user's Business entitlement; the audit entry commits with it. */
export async function adminSetEntitlement(deps: AppDeps, actor: AuditActor, input: { email: string; action: "grant" | "revoke"; months?: number; until?: string; note?: string }) {
  const user = await findUserForAdmin(deps, input.email);
  return deps.sql.begin(async (tx) => {
    // Also keeps the entry written below from naming an account that is being deleted (see `forgetAddress`).
    // The weaker lock: the entry refers to the operator, and two operators changing each other would wait for ever.
    if (!(await lockUserForChange(tx, user.id))) throw errors.notFound("Account");
    const now = deps.now();
    const cur = await db.getEntitlement(tx, user.id, PLAN);
    let validUntil: Date;
    if (input.action === "revoke") validUntil = now;
    else if (input.until) validUntil = clampValidUntil(new Date(input.until));
    else validUntil = clampValidUntil(addMonths(cur && cur.validUntil > now ? cur.validUntil : now, input.months ?? 1));
    const saved = await db.upsertEntitlement(tx, user.id, PLAN, validUntil);
    const result = { userId: user.id, email: user.email, previous: cur?.validUntil.toISOString() ?? null, validUntil: saved.validUntil.toISOString() };
    await db.insertAudit(tx, {
      ...actor,
      action: `billing.entitlement.${input.action}`,
      target: user.email,
      details: { userId: user.id, previous: result.previous, validUntil: result.validUntil, months: input.months ?? null, until: input.until ?? null, note: input.note ?? null },
    });
    return result;
  });
}
