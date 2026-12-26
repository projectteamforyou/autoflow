/**
 * One place that turns any thrown value into a sentence for the user, in their language.
 * API errors are mapped by their stable `code` (the server's `message` is English and meant for developers);
 * anything else falls back to its own message.
 */
import { ApiError } from "./api";
import { t } from "../i18n";

type Detail = { path?: string | (string | number)[]; message?: string };

function firstDetail(body: unknown): Detail | undefined {
  const d = (body as { error?: { details?: unknown } })?.error?.details;
  return Array.isArray(d) ? (d[0] as Detail) : undefined;
}

function validationText(body: unknown): string {
  const d = firstDetail(body);
  const path = Array.isArray(d?.path) ? d!.path.join(".") : d?.path ?? "";
  const msg = d?.message ?? "";
  if (path === "password") {
    if (/email/i.test(msg)) return t("err.passwordEmail");
    if (/simple/i.test(msg)) return t("err.passwordSimple");
    return t("err.passwordLength");
  }
  if (path === "email") return t("err.emailInvalid");
  if (path === "displayName" && /reserved/i.test(msg)) return t("err.nameReserved");
  return t("err.invalidInput");
}

export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    switch (e.code) {
      case "network":
        return e.message === "request timed out" ? t("err.timeout") : t("err.network");
      case "invalid_credentials":
        return t("err.invalidCredentials");
      case "email_taken":
        return t("err.emailTaken");
      case "unauthorized":
        return t("err.sessionExpired");
      case "rate_limited": {
        const s = (e.body as { error?: { details?: { retryAfterSeconds?: number } } })?.error?.details?.retryAfterSeconds;
        if (typeof s !== "number") return t("err.rateLimitedSoon");
        return s > 120 ? t("err.rateLimitedMinutes", { minutes: Math.ceil(s / 60) }) : t("err.rateLimited", { seconds: s });
      }
      case "validation_failed":
        return validationText(e.body);
      case "invalid_token":
        return t("err.invalidLink");
      case "email_not_verified":
        return t("err.emailNotVerified");
      case "too_many_pending_orders":
        return t("err.tooManyPending");
      case "quota_exceeded":
        return t("err.quota");
      case "payload_too_large":
        return t("err.tooLarge");
      case "forbidden":
        return t("err.forbidden");
      case "not_found":
        return t("err.notFound");
      case "upstream_error":
      case "upstream_timeout":
        return t("err.paymentProvider");
      case "business_plan_required":
        return t("billing.requiredBody");
      case "payment_not_completed":
        return t("billing.pendingCheck");
      case "payment_failed":
      case "payment_declined":
        return t("billing.failedPg");
      default:
        if (e.status >= 500 || e.code === "service_unavailable") return t("err.server");
        return e.message || t("err.generic");
    }
  }
  if ((e as { name?: string } | null)?.name === "QuotaExceededError") return t("err.storageFull");
  if (e instanceof Error) return e.message || t("err.generic");
  if (typeof e === "string" && e) return e;
  return t("err.generic");
}
