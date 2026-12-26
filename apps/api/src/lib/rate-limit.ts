/**
 * Rate limiting behind a small interface so the in-memory token bucket can be swapped for a
 * shared store (Redis, Postgres) when the API runs on more than one instance.
 */
import type { RateRule } from "../config.js";

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  /** Milliseconds until one more token is available (0 when allowed). */
  retryAfterMs: number;
}

export interface RateLimiter {
  consume(key: string, cost?: number): Promise<RateLimitResult> | RateLimitResult;
  /** Like `consume`, but takes nothing: `allowed` says whether a `consume(key, cost)` would pass right now. */
  peek(key: string, cost?: number): Promise<RateLimitResult> | RateLimitResult;
  /** Give back tokens taken by an earlier `consume` (never above capacity). */
  refund(key: string, cost?: number): Promise<void> | void;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export class MemoryTokenBucket implements RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly perMs: number;

  constructor(
    private readonly rule: RateRule,
    private readonly now: () => number = Date.now,
    /** Hard cap on tracked keys so a flood of distinct IPs cannot exhaust memory. */
    private readonly maxKeys = 100_000,
  ) {
    this.perMs = rule.refillPerMinute / 60_000;
  }

  consume(key: string, cost = 1): RateLimitResult {
    const b = this.refill(key);
    if (b.tokens >= cost) {
      b.tokens -= cost;
      return { allowed: true, remaining: Math.floor(b.tokens), retryAfterMs: 0 };
    }
    return this.denied(b, cost);
  }

  peek(key: string, cost = 1): RateLimitResult {
    const t = this.now();
    const b = this.buckets.get(key);
    // An untracked key is a full bucket; do not allocate one just to look.
    const tokens = b ? Math.min(this.rule.capacity, b.tokens + (t - b.updatedAt) * this.perMs) : this.rule.capacity;
    if (tokens >= cost) return { allowed: true, remaining: Math.floor(tokens), retryAfterMs: 0 };
    return this.denied({ tokens, updatedAt: t }, cost);
  }

  refund(key: string, cost = 1): void {
    // An untracked key is already full.
    const b = this.buckets.get(key);
    if (b) b.tokens = Math.min(this.rule.capacity, b.tokens + cost);
  }

  /** The bucket for `key`, topped up for the time passed, created full when unseen. */
  private refill(key: string): Bucket {
    const t = this.now();
    let b = this.buckets.get(key);
    if (b) {
      b.tokens = Math.min(this.rule.capacity, b.tokens + (t - b.updatedAt) * this.perMs);
      b.updatedAt = t;
      // Refresh insertion order so eviction drops the least recently used key.
      this.buckets.delete(key);
      this.buckets.set(key, b);
    } else {
      b = { tokens: this.rule.capacity, updatedAt: t };
      this.buckets.set(key, b);
      if (this.buckets.size > this.maxKeys) this.evict();
    }
    return b;
  }

  private denied(b: Bucket, cost: number): RateLimitResult {
    const missing = cost - b.tokens;
    return { allowed: false, remaining: 0, retryAfterMs: this.perMs > 0 ? Math.ceil(missing / this.perMs) : 60_000 };
  }

  private evict(): void {
    const t = this.now();
    for (const [k, b] of this.buckets) {
      // Full buckets carry no state worth keeping.
      if (b.tokens + (t - b.updatedAt) * this.perMs >= this.rule.capacity) this.buckets.delete(k);
    }
    // Down to 90 %, not just below the cap: under a flood of new keys the full scan above would otherwise run on
    // every single request.
    const target = Math.floor(this.maxKeys * 0.9);
    while (this.buckets.size > target) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
  }

  get size(): number {
    return this.buckets.size;
  }
}

export interface Limiters {
  global: RateLimiter;
  authIp: RateLimiter;
  authAccount: RateLimiter;
  loginIp: RateLimiter;
  loginAccount: RateLimiter;
  /** Which addresses have signed in to an account (see routes/auth). */
  loginKnown: RateLimiter;
  signup: RateLimiter;
  mailAddress: RateLimiter;
  mailIp: RateLimiter;
  mailTotal: RateLimiter;
  publish: RateLimiter;
  shareIp: RateLimiter;
  relay: RateLimiter;
  install: RateLimiter;
  /** Which installs without an account count (see routes/atlas). */
  installOnce: RateLimiter;
  stats: RateLimiter;
  /** Which downloads count (see routes/stats). */
  download: RateLimiter;
  billing: RateLimiter;
  admin: RateLimiter;
}

export function createMemoryLimiters(rules: Record<keyof Limiters, RateRule>): Limiters {
  return {
    global: new MemoryTokenBucket(rules.global),
    authIp: new MemoryTokenBucket(rules.authIp),
    authAccount: new MemoryTokenBucket(rules.authAccount),
    loginIp: new MemoryTokenBucket(rules.loginIp),
    loginAccount: new MemoryTokenBucket(rules.loginAccount),
    loginKnown: new MemoryTokenBucket(rules.loginKnown, Date.now, 20_000),
    signup: new MemoryTokenBucket(rules.signup),
    mailAddress: new MemoryTokenBucket(rules.mailAddress),
    mailIp: new MemoryTokenBucket(rules.mailIp),
    mailTotal: new MemoryTokenBucket(rules.mailTotal),
    publish: new MemoryTokenBucket(rules.publish),
    shareIp: new MemoryTokenBucket(rules.shareIp),
    relay: new MemoryTokenBucket(rules.relay),
    install: new MemoryTokenBucket(rules.install),
    installOnce: new MemoryTokenBucket(rules.installOnce, Date.now, 20_000),
    stats: new MemoryTokenBucket(rules.stats),
    download: new MemoryTokenBucket(rules.download, Date.now, 20_000),
    billing: new MemoryTokenBucket(rules.billing),
    admin: new MemoryTokenBucket(rules.admin),
  };
}
