/** Process entry point: config → DB → migrations → HTTP server, with graceful shutdown. */
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb } from "./db/client.js";
import { migrate } from "./db/migrate.js";
import { purgeExpiredShares } from "./db/shares.js";
import { purgeDeadSessions, purgeExpiredEmailTokens } from "./db/users.js";
import { createMemoryLimiters } from "./lib/rate-limit.js";
import { purgeOldReports } from "./db/atlas.js";
import { forgetAuditIps } from "./db/billing.js";
import { purgeStalePresence } from "./db/stats.js";
import { createLogger } from "./logger.js";
import { expirePendingOrders, reconcilePendingOrders } from "./services/billing.js";
import { ConsoleMailer, DisabledMailer, ResendMailer, fireAndForget, type Mailer } from "./mail/mailer.js";

const config = loadConfig();
const logger = createLogger(config.logLevel, { service: "autoflow-api", version: config.version });

process.on("unhandledRejection", (reason) => logger.error("process.unhandled_rejection", { error: reason instanceof Error ? { name: reason.name, message: reason.message } : String(reason) }));

if (config.env === "production" && !config.settingsEncryptionKey)
  logger.warn("billing.disabled", { hint: "set SETTINGS_ENCRYPTION_KEY so operators can store payment keys in the Admin page" });

const sql = createDb(config.databaseUrl);
const applied = await migrate(sql, logger);
logger.info("db.ready", { appliedMigrations: applied });

let mailer: Mailer;
if (config.resendApiKey) mailer = new ResendMailer(config.resendApiKey, config.mailFrom, logger);
else if (config.env === "production") {
  // Never print token-bearing emails into production logs.
  logger.warn("mail.disabled", { hint: "set RESEND_API_KEY to deliver verification and reset emails" });
  mailer = new DisabledMailer(logger);
} else mailer = new ConsoleMailer(logger);

const background = fireAndForget(mailer, logger);
const deps = {
  config,
  sql,
  logger,
  mailer: background,
  limiters: createMemoryLimiters(config.limits.rate),
  fetch: globalThis.fetch,
  now: () => new Date(),
};
const app = createApp(deps);

const server = serve({ fetch: app.fetch, port: config.port, hostname: "0.0.0.0" }, (info) => {
  logger.info("http.listening", { port: info.port, env: config.env, origins: config.appOrigins });
});

// Longer than the proxy keeps an idle upstream connection (Railway: 60 s). With Node's 5 s default the server could
// close a connection just as the proxy reused it, and that request failed with a 502 without ever reaching us.
const http = server as Server;
http.keepAliveTimeout = 65_000;
http.headersTimeout = 66_000;

const housekeeping = setInterval(async () => {
  try {
    const now = new Date();
    const sessions = await purgeDeadSessions(sql, now);
    const shares = await purgeExpiredShares(sql, now);
    const mailLinks = await purgeExpiredEmailTokens(sql, now);
    await purgeStalePresence(sql);
    await purgeOldReports(sql, now);
    await forgetAuditIps(sql, now);
    if (sessions || shares || mailLinks) logger.info("housekeeping.purged", { sessions, shares, mailLinks });
  } catch (err) {
    logger.warn("housekeeping.failed", { error: (err as Error).message });
  }
  // Orders paid but never confirmed by the browser are settled here; stale ones are closed.
  try {
    const reconciled = await reconcilePendingOrders(deps);
    const expired = await expirePendingOrders(deps);
    if (reconciled.checked || expired) logger.info("housekeeping.orders", { ...reconciled, expired });
  } catch (err) {
    logger.warn("housekeeping.orders_failed", { error: (err as Error).message });
  }
}, 60 * 60_000);
housekeeping.unref();

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("process.shutdown", { signal });
  clearInterval(housekeeping);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  http.close(async () => {
    clearInterval(idle);
    await background.drain();
    await sql.end({ timeout: 5 });
    process.exit(0);
  });
  // close() drops connections that are idle now; one that finishes its request later goes back to keep-alive and would
  // hold the process until the timeout above.
  const idle = setInterval(() => http.closeIdleConnections(), 100);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
