/**
 * Outgoing email behind an interface: console (dev), memory (tests) and Resend (production).
 */
import { randomUUID } from "node:crypto";
import type { Logger } from "../logger.js";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  /** Message category, for logs and tests. */
  tag: "verify_email" | "password_reset" | "password_changed" | "account_deleted" | "purchase";
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

/** Development mailer: logs the message (including links) to stdout. Never use in production. */
export class ConsoleMailer implements Mailer {
  constructor(private readonly logger: Logger) {}
  async send(m: MailMessage): Promise<void> {
    // Plain console output on purpose: the structured logger would redact the token-bearing link.
    process.stdout.write(`\n[dev mail] to=${m.to} subject=${JSON.stringify(m.subject)}\n${m.text}\n\n`);
    this.logger.info("mail.dev_sent", { tag: m.tag });
  }
}

/**
 * Production fallback when no provider is configured: drops the message and logs only its
 * category — never the body, which carries single-use tokens.
 */
export class DisabledMailer implements Mailer {
  constructor(private readonly logger: Logger) {}
  async send(m: MailMessage): Promise<void> {
    this.logger.warn("mail.not_configured", { tag: m.tag });
  }
}

/** Captures messages in memory (tests). */
export class MemoryMailer implements Mailer {
  readonly sent: MailMessage[] = [];
  async send(m: MailMessage): Promise<void> {
    this.sent.push(m);
  }
  last(to: string, tag?: MailMessage["tag"]): MailMessage | undefined {
    return [...this.sent].reverse().find((m) => m.to === to && (!tag || m.tag === tag));
  }
}

export class ResendMailer implements Mailer {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly logger: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly retryMs = 1_000,
  ) {}

  /** Tries three times: a rate limit, a provider hiccup or a lost connection must not cost someone their reset link. */
  async send(m: MailMessage): Promise<void> {
    // The same key on every try, so an attempt whose answer got lost is not delivered twice.
    const idempotencyKey = randomUUID();
    const attempt = () =>
      this.fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({ from: this.from, to: [m.to], subject: m.subject, text: m.text, tags: [{ name: "category", value: m.tag }] }),
        signal: AbortSignal.timeout(10_000),
      });
    let res: Response;
    for (let left = 2; ; left--) {
      const r = await attempt().catch((err: unknown) => {
        if (left === 0) throw err;
        return null;
      });
      if (r && (left === 0 || (r.status !== 429 && r.status < 500))) {
        res = r;
        break;
      }
      await r?.body?.cancel().catch(() => undefined);
      await new Promise((done) => setTimeout(done, this.retryMs * (3 - left)));
    }
    if (!res.ok) {
      this.logger.error("mail.send_failed", { tag: m.tag, status: res.status });
      throw new Error(`Resend responded ${res.status}`);
    }
    this.logger.info("mail.sent", { tag: m.tag });
  }
}

export interface BackgroundMailer extends Mailer {
  /** Resolves once every message handed over so far was delivered or given up on. */
  drain(): Promise<void>;
}

/**
 * Wraps a mailer so the request that triggered a message neither fails with it (a signup succeeds even if the
 * verification email bounces) nor waits for it (a slow provider held signups for up to 10 s).
 * `drain` lets a shutdown wait for what is still going out.
 */
export function fireAndForget(mailer: Mailer, logger: Logger): BackgroundMailer {
  const pending = new Set<Promise<void>>();
  return {
    async send(m) {
      const p = (async () => mailer.send(m))()
        .catch((err: unknown) => logger.error("mail.error", { tag: m.tag, err }))
        .finally(() => pending.delete(p));
      pending.add(p);
    },
    async drain() {
      while (pending.size) await Promise.all(pending);
    },
  };
}
