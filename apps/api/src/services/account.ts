/** GDPR: full data export and account deletion (cascades to every user-owned row). */
import type { AppDeps, AuthContext } from "../deps.js";
import { deleteUser, listSessions, updateProfile, revokeUserSessions, updateUsageType, type UsageType } from "../db/users.js";
import { listUserOrders, getEntitlement, listUserLicenseKeys } from "../db/billing.js";
import { userLicenseDto } from "./billing.js";
import { listDevices } from "../db/devices.js";
import { listAllItems } from "../db/items.js";
import { listAuthorTemplatesWithFlow, listUserInstalls, listUserRatings, listUserReports } from "../db/atlas.js";
import { listOwnerShares } from "../db/shares.js";
import { confirmPassword, toPublicUser } from "./auth.js";
import { toDeviceDto } from "./devices.js";
import { toItemDto } from "./sync.js";
import { toDetailDto } from "./atlas.js";
import { accountDeletedMessage } from "../mail/templates.js";
import { errors } from "../errors.js";

export async function exportData(deps: AppDeps, auth: AuthContext) {
  const uid = auth.user.id;
  const [sessions, devices, items, templates, ratings, reports, installs, shares, orders, entitlement, licenseKeys] = await Promise.all([
    listSessions(deps.sql, uid, deps.now()),
    listDevices(deps.sql, uid),
    listAllItems(deps.sql, uid),
    listAuthorTemplatesWithFlow(deps.sql, uid),
    listUserRatings(deps.sql, uid),
    listUserReports(deps.sql, uid),
    listUserInstalls(deps.sql, uid),
    listOwnerShares(deps.sql, uid),
    listUserOrders(deps.sql, uid, 1000),
    getEntitlement(deps.sql, uid, "business"),
    listUserLicenseKeys(deps.sql, uid, 1000),
  ]);
  return {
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
    syncItems: items.map((i) => toItemDto(i, true)),
    atlas: {
      templates: templates.map(toDetailDto),
      ratings: ratings.map((r) => ({ ...r, updatedAt: r.updatedAt.toISOString() })),
      reports: reports.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
      installs: installs.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
    },
    shares: shares.map((s) => ({
      id: s.id,
      flow: s.flow,
      contentHash: s.contentHash,
      views: s.views,
      createdAt: s.createdAt.toISOString(),
      expiresAt: s.expiresAt?.toISOString() ?? null,
    })),
    billing: {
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
    },
  };
}

export async function deleteAccount(deps: AppDeps, auth: AuthContext, password: string): Promise<void> {
  await confirmPassword(auth, password);
  await deps.sql.begin(async (tx) => {
    await revokeUserSessions(tx, auth.user.id);
    if (!(await deleteUser(tx, auth.user.id))) throw errors.notFound("Account");
  });
  deps.logger.info("account.deleted", { userId: auth.user.id });
  await deps.mailer.send(accountDeletedMessage(auth.user.email, auth.user.locale));
}

export async function updateMe(deps: AppDeps, auth: AuthContext, patch: { displayName?: string | null; locale?: string; usageType?: UsageType }) {
  const { usageType, ...profile } = patch;
  let u = auth.user;
  if (profile.displayName !== undefined || profile.locale !== undefined) {
    const updated = await updateProfile(deps.sql, auth.user.id, profile);
    if (!updated) throw errors.notFound("Account");
    u = updated;
  }
  if (usageType !== undefined && usageType !== u.usageType) {
    const updated = await updateUsageType(deps.sql, auth.user.id, usageType);
    if (!updated) throw errors.notFound("Account");
    deps.logger.info("account.usage_type", { userId: u.id, usageType });
    u = updated;
  }
  return u;
}
