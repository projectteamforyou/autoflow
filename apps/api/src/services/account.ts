/** Profile changes and account deletion (cascades to every user-owned row). The data export is in export.ts. */
import type { AppDeps, AuthContext } from "../deps.js";
import { deleteUser, lockUser, updateProfile, revokeUserSessions, updateUsageType, type UsageType } from "../db/users.js";
import { anonymiseUnpaidOrders, forgetAddress } from "../db/billing.js";
import { confirmPassword } from "./auth.js";
import { accountDeletedMessage } from "../mail/templates.js";
import { errors } from "../errors.js";

/**
 * What outlives the account is the payment records (kept five years by law) and the operators' log. The address goes
 * from everything else in the same transaction, as the privacy policy says: immediately.
 */
export async function deleteAccount(deps: AppDeps, auth: AuthContext, password: string): Promise<void> {
  await confirmPassword(auth, password);
  await deps.sql.begin(async (tx) => {
    // First, so that an operator's change to this account is either already in the log or finds no account.
    await lockUser(tx, auth.user.id);
    await revokeUserSessions(tx, auth.user.id);
    await anonymiseUnpaidOrders(tx, auth.user.id);
    await forgetAddress(tx, auth.user);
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
